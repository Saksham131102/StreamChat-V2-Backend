import fs from "fs/promises";
import path from "path";
import { spawn } from "child_process";

export function assertFfmpegInstalled() {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-version"], { stdio: ["ignore", "pipe", "pipe"] });
    proc.on("error", () => {
      reject(
        new Error(
          "FFmpeg is not installed or not in PATH.\nInstall it on macOS with: brew install ffmpeg"
        )
      );
    });
    proc.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg -version exited with code ${code}`));
      }
    });
  });
}

export async function getDirectorySize(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySize(fullPath);
    } else if (entry.isFile()) {
      const stat = await fs.stat(fullPath);
      total += stat.size;
    }
  }
  return total;
}

/**
 * Transcodes a local video file (.mp4, .mkv, .mov, etc.) into watch-party-ready
 * keyframe-aligned VOD HLS (.m3u8 + 6s .ts segments).
 *
 * Default ~1000k video + 128k audio (~1.13 Mbps total) keeps a 2-hour movie around
 * ~950 MB so up to 10 full movies fit comfortably inside Cloudflare R2's 10 GB free tier.
 */
export async function transcodeToHls({
  inputPath,
  outputDir,
  height = 720,
  videoBitrate = "1000k",
  maxRate = "1300k",
  bufSize = "2000k",
  audioBitrate = "128k",
  segmentTime = 6,
}) {
  await assertFfmpegInstalled();
  await fs.mkdir(outputDir, { recursive: true });

  const playlistPath = path.join(outputDir, "index.m3u8");
  const segmentPattern = path.join(outputDir, "seg_%05d.ts");

  // Cap height without upscaling, and guarantee even width/height for yuv420p H.264
  const scaleFilter = `scale=-2:'min(${height},ih)',scale=trunc(iw/2)*2:trunc(ih/2)*2`;

  const args = [
    "-y",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    scaleFilter,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-profile:v",
    "main",
    "-level",
    "4.0",
    "-pix_fmt",
    "yuv420p",
    "-b:v",
    videoBitrate,
    "-maxrate",
    maxRate,
    "-bufsize",
    bufSize,
    "-g",
    "48",
    "-keyint_min",
    "48",
    "-sc_threshold",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    audioBitrate,
    "-ac",
    "2",
    "-ar",
    "48000",
    "-hls_time",
    String(segmentTime),
    "-hls_playlist_type",
    "vod",
    "-hls_flags",
    "independent_segments",
    "-hls_segment_filename",
    segmentPattern,
    playlistPath,
  ];

  await new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let lastProgressLine = "";
    let stderrTail = "";

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      const timeMatch = text.match(/time=(\d{2}:\d{2}:\d{2}\.\d{2})/);
      const speedMatch = text.match(/speed=\s*([\d.]+x)/);
      if (timeMatch) {
        const line = `  [FFmpeg] encoded ${timeMatch[1]}${speedMatch ? ` (${speedMatch[1]})` : ""}`;
        if (line !== lastProgressLine) {
          lastProgressLine = line;
          process.stdout.write(`\r${line}   `);
        }
      }
    });

    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (lastProgressLine) process.stdout.write("\n");
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg failed with exit code ${code}:\n${stderrTail}`));
      }
    });
  });

  const totalBytes = await getDirectorySize(outputDir);
  return { playlistPath, totalBytes };
}
