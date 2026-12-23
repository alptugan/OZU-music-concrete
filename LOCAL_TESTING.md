# Local Development & Testing Guide — COD SONIC CHAMBER

Guide for running **COD SONIC CHAMBER** locally (isolated from production RustFS and SQLite), running automated tests, and manually verifying audio and sound-for-picture video features before pushing to the live site.

---

## 1. Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite` and `node:test`)
- **pnpm**
- **`ffmpeg` and `ffprobe`** with `libx264` and `aac` encoders available in `PATH`

Verify tools locally:

```sh
node -v
pnpm -v
ffmpeg -version
ffmpeg -encoders | grep -E "libx264|aac"
```

---

## 2. Quick Start (Two Terminals — Hot Reload)

Running locally with `DEV_AUTH_BYPASS=true` and `STORAGE_DRIVER=local` stores everything inside `server/data/` (SQLite `archive.db` + local media folders) without touching production RustFS or requiring Google OAuth.

**Terminal 1 — Backend API (`http://localhost:3000`):**

```sh
DEV_AUTH_BYPASS=true STORAGE_DRIVER=local ADMIN_EMAILS=alp.tugan@ozyegin.edu.tr pnpm --dir server dev
```

**Terminal 2 — Frontend Vite Dev Server (`http://localhost:5173`, proxies `/api` to `:3000`):**

```sh
pnpm --dir frontend dev
```

Open **`http://localhost:5173`** in your browser.

### Alternative: Single-Server Production-Bundle Test

To test the exact compiled Vite bundle served by Express (as in Docker/Coolify):

```sh
pnpm --dir frontend build
DEV_AUTH_BYPASS=true STORAGE_DRIVER=local ADMIN_EMAILS=alp.tugan@ozyegin.edu.tr pnpm --dir server start
```

Then open **`http://localhost:3000`**.

### Resetting Local Test Data

Local uploads, transcoded streams, posters, spectrograms, and SQLite rows live in `server/data/`. To start from a clean database:

```sh
rm -rf server/data
```

---

## 3. Signing In Locally (Dev Login)

When `DEV_AUTH_BYPASS=true` is enabled (and `NODE_ENV` is not `production`):

1. Click **Sign In** in the top bar to open the **Dev Login** modal.
2. Sign in as **Instructor / Admin** using `alp.tugan@ozyegin.edu.tr` (must match `ADMIN_EMAILS`).
3. Or sign in as a **Student** using any `@ozu.edu.tr` address (e.g., `test.student@ozu.edu.tr`) to test student submission and `My Tracks` moderation flows.

---

## 4. Manual QA Checklist (Audio & Sound-for-Picture Video)

### A. Direct Video Upload (`<= 250 MB`)

1. Click **+ Submit Track** and switch to the **Video** tab.
2. Verify starter video tags appear first (`Cartoon`, `Sci-Fi`, `Documentary`, `Voice-Over`, `Foley`, `Animation`).
3. Upload an `.mp4`, `.mov`, `.m4v`, or `.mkv` file under `250 MB` (including quiet `-23` / `-24 LUFS` cinema mixes).
4. Confirm:
   - Video LUFS checks are **warning-only** (quiet mixes are not auto-rejected).
   - Processing transcodes to 1080p max H.264/AAC MP4 (`+faststart`), extracts waveform peaks + spectrogram, and auto-captures a JPEG poster frame if no custom cover is uploaded.

### B. Google Drive Single Link & Mixed Folder Import (`<= 250 MB`)

1. Test submitting a public Google Drive video link in the Upload modal (same `250 MB` cap as direct file uploads).
2. In **Admin -> Import Drive Folder**, scan a shared folder containing mixed `.mp4`/`.mov` and `.mp3`/`.wav` files and verify each preview row shows the **Audio** or **Video** badge alongside student name extraction.

### C. Admin Moderation & User Drawer

1. Open **Admin -> Review Queue (`#admin/queue/pending`)**.
2. Toggle the media filter tabs (**All | Audio | Video**).
3. On a pending video card, click **Watch** to inspect playback in the Studio Cinema Player, then test **Approve**, **Feature**, **Edit**, **Reject**, and **Delete**.
4. Open **Admin -> Users**, expand a user who owns a video, and click their video row (`movie` icon) to verify it opens `#video/<id>`.

### D. Public Views & Studio Cinema Player

- **`#videos` (Videos Tab):** Verify 2-column 16:9 poster grid, lazy loading, and Search / Year / Tag sidebar filters scoped to videos.
- **`#video/<id>` (Studio Cinema Player):** Click any video poster/title and verify `<video>` playback stays synced with the WaveSurfer waveform scrubber, **LUFS (`-14.0`)** toggle updates gain, **Spectrogram** expands with working **Log | Linear** toggle, **Copy Link** copies `#video/<id>`, and admins see the **Edit** button.
- **`#featured` & `#profile/<id>`:** Verify separate Videos (2-col grid) and Audio sections, and confirm whichever media type is empty hides cleanly.
- **`#feed` (Feed Tab):** Verify Feed remains audio-only (`mediaType=audio`).

---

## 5. Automated Tests & Build Verification

Run backend syntax checks, frontend production build, and the full end-to-end test suite before pushing:

```sh
node --check server/src/*.js server/src/routes/*.js
pnpm --dir frontend build
pnpm --dir server test
```

`pnpm --dir server test` runs `node --test test/*.test.js`, covering route parsing, Google Drive filename parsing/import, audio LUFS/peaks processing, synthetic MP4 video transcode + poster extraction + HTTP `206` `video/mp4` streaming, API filters, and the zero-emoji frontend check.

---

## 6. Pushing Changes to the Live Site (`codsonic.alptugan.com`)

Local edits are **not** deployed until committed and pushed to GitHub `main`, where Coolify automatically builds the `Dockerfile` and redeploys:

```sh
git status
git add .
git commit -m "Add sound-for-picture video pipeline and dedicated showcase"
git push origin main
```

Production defaults cap both direct file uploads and Google Drive imports at `250 MB` (`MAX_UPLOAD_MB=250`, `MAX_DIRECT_VIDEO_UPLOAD_MB=250`, `MAX_VIDEO_IMPORT_MB=250`). See [DEPLOYMENT.md](DEPLOYMENT.md) for Coolify, RustFS, Cloudflare Tunnel (100 MB Free Tunnel caveat), and `JOB_QUEUE_CONCURRENCY=1` details.
