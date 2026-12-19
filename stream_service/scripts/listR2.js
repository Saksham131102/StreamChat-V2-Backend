#!/usr/bin/env node
import "dotenv/config";
import {
  createR2Client,
  formatBytes,
  getBucketUsage,
  getR2Config,
} from "../lib/r2Client.js";

const TEN_GB = 10 * 1024 * 1024 * 1024;

async function main() {
  const config = getR2Config();
  const client = createR2Client(config);

  const usage = await getBucketUsage(client, config.bucketName);
  const pct = ((usage.totalBytes / TEN_GB) * 100).toFixed(1);

  console.log(`\nCloudflare R2 Bucket: ${config.bucketName}`);
  console.log(
    `Total Usage: ${formatBytes(usage.totalBytes)} / ${formatBytes(TEN_GB)} (${pct}% of 10 GB free tier)`
  );
  console.log(`Total Objects: ${usage.objectCount}\n`);

  if (usage.streams.size === 0) {
    console.log("No streams uploaded yet under streams/<slug>/.");
    return;
  }

  console.log("Streams:");
  const sorted = [...usage.streams.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
  for (const [slug, info] of sorted) {
    console.log(
      `  - ${slug.padEnd(28)} ${formatBytes(info.bytes).padStart(10)}  (${info.files} files)  ${config.publicUrl}/streams/${slug}/index.m3u8`
    );
  }
}

main().catch((err) => {
  console.error(`\n[Error] ${err.message}`);
  process.exit(1);
});
