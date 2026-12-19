#!/usr/bin/env node
import "dotenv/config";
import {
  createR2Client,
  deletePrefixFromR2,
  getR2Config,
} from "../lib/r2Client.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    if (key === "yes" || key === "help") {
      args[key] = true;
    } else if (i + 1 < argv.length) {
      args[key] = argv[++i];
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.slug) {
    console.log(`
Delete an uploaded HLS stream folder from Cloudflare R2

Usage:
  npm run delete -- --slug <slug> --yes
`);
    if (!args.help) process.exit(1);
    return;
  }

  if (!args.yes) {
    throw new Error(
      `Refusing to delete streams/${args.slug}/ without --yes confirmation flag.`
    );
  }

  const config = getR2Config();
  const client = createR2Client(config);
  const prefix = `streams/${args.slug}/`;

  console.log(`Deleting all objects under "${prefix}" in bucket "${config.bucketName}"...`);
  const deleted = await deletePrefixFromR2(client, config.bucketName, prefix);
  console.log(`Deleted ${deleted} objects.`);
}

main().catch((err) => {
  console.error(`\n[Error] ${err.message}`);
  process.exit(1);
});
