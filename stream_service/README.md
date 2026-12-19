# StreamChat `stream_service` — Cloudflare R2 + HLS Upload CLI

Local FFmpeg → HLS → Cloudflare R2 ingestion toolchain designed for Cloudflare R2's **10 GB free tier** (zero egress fees).

---

## 1. Prerequisites

1. **FFmpeg** installed locally:
   ```bash
   brew install ffmpeg
   ```
2. Install Node dependencies:
   ```bash
   cd StreamChat_v2_Backend/stream_service
   npm install
   ```

---

## 2. Cloudflare R2 Bucket Setup

1. Create an R2 bucket in the Cloudflare Dashboard (e.g. `streamchat-media`).
2. Enable a **Public Development URL (`r2.dev`)** for dev/MVP, or connect a custom domain (`media.yourdomain.com`) for production CDN caching.
3. Add this **CORS policy** in your bucket settings so `hls.js` can fetch playlists and `.ts` chunks from StreamChat:
   ```json
   [
     {
       "AllowedOrigins": ["http://localhost:5173"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
   *(Add your production frontend origin to `AllowedOrigins` before deploying.)*
4. Create an **R2 API Token** with **Object Read & Write** scoped to `streamchat-media`.
5. Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```

---

## 3. Usage

### Transcode & Upload a Full Movie to R2
```bash
npm run upload -- --input /path/to/movie.mp4 --slug sintel-2010
```

* Default profile (`720p`, `1000k` video + `128k` audio, 6s keyframe-aligned segments) keeps a 2-hour movie around **~900–950 MB**, fitting ~10 full movies within R2's 10 GB free tier.
* Automatically checks your bucket usage and aborts if uploading would exceed **9.5 GB** (override with `--force`).
* Optional: pass `--media-id <mongoId>` (or `--episode-id <mongoId>`) with `MONGO_URI` set in `.env` to write `media_assets.stream` straight into MongoDB.

### Dry Run (Transcode Only, No Upload)
```bash
npm run upload -- --input /path/to/movie.mp4 --slug test-clip --dry-run
```

### Check Storage Usage (out of 10 GB)
```bash
npm run list
```

### Delete an Old Stream to Free Space
```bash
npm run delete -- --slug sintel-2010 --yes
```
