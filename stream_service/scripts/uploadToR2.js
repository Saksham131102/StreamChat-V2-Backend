#!/usr/bin/env node
import "dotenv/config";
import fs from "fs/promises";
import os from "os";
import path from "path";
import mongoose from "mongoose";
import {
  createR2Client,
  formatBytes,
  getBucketUsage,
  getR2Config,
  uploadDirectoryToR2,
} from "../lib/r2Client.js";
import { getDirectorySize, transcodeToHls } from "../lib/ffmpeg.js";

const TEN_GB = 10 * 1024 * 1024 * 1024;
const SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/;

function printHelp() {
  console.log(`
StreamChat R2 + HLS Upload CLI

Usage:
  npm run upload -- --input <videoPath> --slug <uniqueSlug> [options]

Required:
  --input <path>           Path to local video file (.mp4, .mkv, .mov, etc.)
                           (or HLS directory when used with --skip-transcode)
  --slug <id>              Unique folder name in R2 (e.g. sintel-2010)

Options:
  --bitrate <rate>         Target video bitrate (default: 1000k, ~950 MB / 2hr)
  --height <px>            Max video height in pixels (default: 720)
  --segment-time <sec>     HLS segment duration in seconds (default: 6)
  --media-id <mongoId>     Optional: update Media.media_assets.stream in MongoDB
  --episode-id <mongoId>   Optional: update Episode.media_assets.stream in MongoDB
  --skip-transcode         Treat --input as an already-transcoded HLS directory
  --keep-temp              Keep temporary transcoded HLS files after upload
  --dry-run                Transcode and check sizes without uploading to R2
  --force                  Bypass the 9.5 GB free-tier safety guard
  --help                   Show this help message
`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    if (
      key === "help" ||
      key === "skip-transcode" ||
      key === "keep-temp" ||
      key === "dry-run" ||
      key === "force"
    ) {
      args[key] = true;
    } else if (i + 1 < argv.length) {
      args[key] = argv[++i];
    }
  }
  return args;
}

function computeRateControl(videoBitrate) {
  const match = String(videoBitrate).match(/^(\d+)([kKmM]?)$/);
  if (!match) {
    return { videoBitrate, maxRate: "1300k", bufSize: "2000k" };
  }
  const num = Number(match[1]);
  const unit = match[2] || "k";
  return {
    videoBitrate: `${num}${unit}`,
    maxRate: `${Math.round(num * 1.3)}${unit}`,
    bufSize: `${Math.round(num * 2)}${unit}`,
  };
}

async function updateMongoStream({ mediaId, episodeId, publicId, hlsUrl }) {
  const mongoUri = (process.env.MONGO_URI || process.env.MONGODB_URI)?.trim();
  if (!mongoUri) {
    console.warn(
      "[MongoDB] Skipped auto-update because MONGO_URI / MONGODB_URI is not set in stream_service/.env"
    );
    return;
  }

  await mongoose.connect(mongoUri);
  try {
    const streamUpdate = {
      "media_assets.stream.public_id": publicId,
      "media_assets.stream.hls_url": hlsUrl,
    };

    if (mediaId) {
      const MediaModel =
        mongoose.models.Media ||
        mongoose.model("Media", new mongoose.Schema({}, { strict: false }));
      const updated = await MediaModel.findByIdAndUpdate(
        mediaId,
        { $set: streamUpdate },
        { new: true }
      );
      if (!updated) {
        console.warn(`[MongoDB] No Media document found with _id=${mediaId}`);
      } else {
        console.log(`[MongoDB] Updated Media (${mediaId}) stream.hls_url`);
      }
    }

    if (episodeId) {
      const EpisodeModel =
        mongoose.models.Episode ||
        mongoose.model("Episode", new mongoose.Schema({}, { strict: false }));
      const updated = await EpisodeModel.findByIdAndUpdate(
        episodeId,
        { $set: streamUpdate },
        { new: true }
      );
      if (!updated) {
        console.warn(`[MongoDB] No Episode document found with _id=${episodeId}`);
      } else {
        console.log(`[MongoDB] Updated Episode (${episodeId}) stream.hls_url`);
      }
    }
  } finally {
    await mongoose.disconnect();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const inputArg = args.input;
  const slug = args.slug;

  if (!inputArg || !slug) {
    printHelp();
    throw new Error("Both --input and --slug are required.");
  }
  if (!SLUG_REGEX.test(slug)) {
    throw new Error(
      `Invalid --slug "${slug}". Use 2–80 alphanumeric, hyphen, or underscore characters.`
    );
  }

  const inputPath = path.resolve(inputArg);
  const inputStat = await fs.stat(inputPath).catch(() => null);
  if (!inputStat) {
    throw new Error(`Input path does not exist: ${inputPath}`);
  }

  const height = Number(args.height) || 720;
  const segmentTime = Number(args["segment-time"]) || 6;
  const { videoBitrate, maxRate, bufSize } = computeRateControl(args.bitrate || "1000k");
  const isDryRun = Boolean(args["dry-run"]);
  const skipTranscode = Boolean(args["skip-transcode"]);
  const keepTemp = Boolean(args["keep-temp"]);
  const force = Boolean(args.force);

  const prefix = `streams/${slug}`;
  let hlsDir = inputPath;
  let createdTempDir = false;

  try {
    if (skipTranscode) {
      if (!inputStat.isDirectory()) {
        throw new Error("--skip-transcode requires --input to be an HLS directory.");
      }
      const playlistExists = await fs
        .stat(path.join(hlsDir, "index.m3u8"))
        .then(() => true)
        .catch(() => false);
      if (!playlistExists) {
        throw new Error(`Expected index.m3u8 inside ${hlsDir}`);
      }
    } else {
      if (!inputStat.isFile()) {
        throw new Error("--input must be a video file unless --skip-transcode is set.");
      }
      hlsDir = await fs.mkdtemp(path.join(os.tmpdir(), `streamchat-hls-${slug}-`));
      createdTempDir = true;

      console.log(
        `\n[1/3] Transcoding "${path.basename(inputPath)}" → ${height}p HLS (${videoBitrate}, ${segmentTime}s segments)...`
      );
      await transcodeToHls({
        inputPath,
        outputDir: hlsDir,
        height,
        videoBitrate,
        maxRate,
        bufSize,
        segmentTime,
      });
    }

    const hlsBytes = await getDirectorySize(hlsDir);
    console.log(`[HLS] Output size: ${formatBytes(hlsBytes)} (${hlsDir})`);

    if (isDryRun) {
      console.log("\n[Dry Run] Skipping R2 upload and MongoDB update.");
      console.log(`  Expected public_id: ${prefix}`);
      console.log(`  Expected key:       ${prefix}/index.m3u8`);
      return;
    }

    const config = getR2Config();
    const client = createR2Client(config);

    console.log(`\n[2/3] Checking current Cloudflare R2 bucket usage (${config.bucketName})...`);
    const usage = await getBucketUsage(client, config.bucketName);
    const existingSlugBytes = usage.streams.get(slug)?.bytes ?? 0;
    const projectedBytes = usage.totalBytes - existingSlugBytes + hlsBytes;

    console.log(
      `  Current:   ${formatBytes(usage.totalBytes)} / ${formatBytes(TEN_GB)} (${usage.objectCount} objects)`
    );
    console.log(
      `  Projected: ${formatBytes(projectedBytes)} / ${formatBytes(TEN_GB)} (guard: ${formatBytes(config.maxBytes)})`
    );

    if (projectedBytes > config.maxBytes && !force) {
      throw new Error(
        `Upload aborted: projected bucket size (${formatBytes(projectedBytes)}) exceeds the ${formatBytes(config.maxBytes)} free-tier safety guard.\nDelete an old stream with "npm run delete -- --slug <oldSlug> --yes", re-encode with lower --bitrate, or pass --force to override.`
      );
    }

    console.log(`\n[3/3] Uploading HLS stream to R2 prefix "${prefix}/"...`);
    const { uploadedCount, uploadedBytes } = await uploadDirectoryToR2(
      client,
      config.bucketName,
      hlsDir,
      prefix,
      {
        concurrency: 8,
        onProgress: ({ completed, total }) => {
          process.stdout.write(`\r  [R2] Uploaded ${completed}/${total} files   `);
        },
      }
    );
    process.stdout.write("\n");

    const hlsUrl = `${config.publicUrl}/${prefix}/index.m3u8`;

    console.log("\nUpload complete!");
    console.log(`  Files uploaded: ${uploadedCount} (${formatBytes(uploadedBytes)})`);
    console.log(`  Bucket usage:   ${formatBytes(projectedBytes)} / ${formatBytes(TEN_GB)}`);
    console.log("\nCopy into MongoDB media_assets.stream:");
    console.log(
      JSON.stringify(
        {
          public_id: prefix,
          hls_url: hlsUrl,
          dash_url: "",
        },
        null,
        2
      )
    );

    if (args["media-id"] || args["episode-id"]) {
      await updateMongoStream({
        mediaId: args["media-id"],
        episodeId: args["episode-id"],
        publicId: prefix,
        hlsUrl,
      });
    }
  } finally {
    if (createdTempDir && !keepTemp && !isDryRun) {
      await fs.rm(hlsDir, { recursive: true, force: true }).catch(() => {});
    } else if (createdTempDir && (keepTemp || isDryRun)) {
      console.log(`  [Temp] Kept HLS output at: ${hlsDir}`);
    }
  }
}

main().catch((err) => {
  console.error(`\n[Error] ${err.message}`);
  process.exit(1);
});
