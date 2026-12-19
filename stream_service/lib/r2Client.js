import fs from "fs/promises";
import path from "path";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

export const DEFAULT_MAX_BYTES = Math.floor(9.5 * 1024 * 1024 * 1024); // 9.5 GB safety guard

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** idx;
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

export function getR2Config() {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucketName = process.env.R2_BUCKET_NAME?.trim();
  const publicUrl = process.env.R2_PUBLIC_URL?.trim()?.replace(/\/+$/, "");
  const maxBytesEnv = Number(process.env.R2_MAX_BYTES);
  const maxBytes = Number.isFinite(maxBytesEnv) && maxBytesEnv > 0 ? maxBytesEnv : DEFAULT_MAX_BYTES;

  const missing = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucketName) missing.push("R2_BUCKET_NAME");
  if (!publicUrl) missing.push("R2_PUBLIC_URL");

  if (missing.length > 0) {
    throw new Error(
      `Missing required R2 environment variables in .env: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`
    );
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl,
    maxBytes,
  };
}

export function createR2Client(config) {
  return new S3Client({
    region: "auto",
    endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

export async function getBucketUsage(client, bucketName) {
  let continuationToken;
  let totalBytes = 0;
  let objectCount = 0;
  const streams = new Map();

  do {
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        ContinuationToken: continuationToken,
      })
    );

    for (const obj of res.Contents ?? []) {
      const size = obj.Size ?? 0;
      totalBytes += size;
      objectCount += 1;

      const key = obj.Key ?? "";
      const match = key.match(/^streams\/([^/]+)\//);
      if (match) {
        const slug = match[1];
        const prev = streams.get(slug) ?? { bytes: 0, files: 0 };
        prev.bytes += size;
        prev.files += 1;
        streams.set(slug, prev);
      }
    }

    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  return { totalBytes, objectCount, streams };
}

function getObjectHeaders(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".m3u8":
      return {
        ContentType: "application/vnd.apple.mpegurl",
        CacheControl: "public, max-age=300",
      };
    case ".ts":
      return {
        ContentType: "video/mp2t",
        CacheControl: "public, max-age=31536000, immutable",
      };
    case ".m4s":
      return {
        ContentType: "video/iso.segment",
        CacheControl: "public, max-age=31536000, immutable",
      };
    case ".mp4":
      return {
        ContentType: "video/mp4",
        CacheControl: "public, max-age=31536000, immutable",
      };
    case ".vtt":
      return {
        ContentType: "text/vtt; charset=utf-8",
        CacheControl: "public, max-age=86400",
      };
    default:
      return {
        ContentType: "application/octet-stream",
        CacheControl: "public, max-age=3600",
      };
  }
}

async function listFilesRecursive(dir, baseDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(fullPath, baseDir)));
    } else if (entry.isFile()) {
      const relPath = path.relative(baseDir, fullPath).split(path.sep).join("/");
      files.push({ fullPath, relPath });
    }
  }
  return files;
}

export async function uploadDirectoryToR2(
  client,
  bucketName,
  localDir,
  prefix,
  { concurrency = 8, onProgress } = {}
) {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  const files = await listFilesRecursive(localDir);

  // Upload segments first, then .m3u8 playlists last so viewers never see an incomplete playlist
  files.sort((a, b) => {
    const aIsPlaylist = a.relPath.endsWith(".m3u8") ? 1 : 0;
    const bIsPlaylist = b.relPath.endsWith(".m3u8") ? 1 : 0;
    return aIsPlaylist - bIsPlaylist || a.relPath.localeCompare(b.relPath);
  });

  let completed = 0;
  let uploadedBytes = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < files.length) {
      const index = cursor++;
      const file = files[index];
      const body = await fs.readFile(file.fullPath);
      const key = `${cleanPrefix}/${file.relPath}`;
      const headers = getObjectHeaders(file.relPath);

      await client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: body,
          ContentType: headers.ContentType,
          CacheControl: headers.CacheControl,
        })
      );

      completed += 1;
      uploadedBytes += body.length;
      if (onProgress) {
        onProgress({ completed, total: files.length, uploadedBytes, key });
      }
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, files.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return { uploadedCount: completed, uploadedBytes };
}

export async function deletePrefixFromR2(client, bucketName, prefix) {
  const cleanPrefix = prefix.replace(/^\/+/, "");
  const normalizedPrefix = cleanPrefix.endsWith("/") ? cleanPrefix : `${cleanPrefix}/`;

  let continuationToken;
  let deletedCount = 0;

  do {
    const listed = await client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: normalizedPrefix,
        ContinuationToken: continuationToken,
      })
    );

    const keys = (listed.Contents ?? []).map((obj) => ({ Key: obj.Key }));
    if (keys.length > 0) {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: { Objects: keys, Quiet: true },
        })
      );
      deletedCount += keys.length;
    }

    continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (continuationToken);

  return deletedCount;
}
