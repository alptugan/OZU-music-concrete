# Architecture Blueprint — RustFS + Coolify + Cloudflare + GitHub

This document serves both as the system reference for **COD SONIC CHAMBER** and as a reusable blueprint for self-hosting full-stack media web apps at **\$0/month** on a dynamic-IP home server using **RustFS + Coolify + Cloudflare Tunnel + GitHub**.

---

## 1. Reusable Stack Overview

| Component | Technology | Role & Why It's Used |
|---|---|---|
| **Source & CI** | **GitHub** (Private or Public repo) + GitHub App | Stores source code and triggers automatic webhook deploys to Coolify on push to `main`. |
| **App Hosting & TLS** | **Coolify** (Docker + Traefik) | Builds the multi-stage `Dockerfile`, manages persistent `/data` volumes, and routes hostnames internally on port `80`. |
| **Public Ingress (Dynamic IP)** | **Cloudflare Tunnel** (`cloudflared`) | Exposes `https://<subdomain>.yourdomain.com` without port forwarding or a static IP; forwards HTTP traffic to `<coolify-lan-ip>:80`. |
| **Object Storage** | **RustFS** (S3-compatible) | Stores large media files (`originals/`, `stream/`, `covers/`, `avatars/`) with zero storage/egress fees (`forcePathStyle: true`). |
| **Application Server** | **Node.js 24 + Express** (`server/`) | Serves both the static built frontend and `/api/*` from one origin (`HttpOnly` cookies, no CORS overhead). |
| **Embedded Database** | **SQLite** via built-in `node:sqlite` (`WAL` mode) | Zero-maintenance relational DB persisted on Coolify's `/data` volume (`archive.db`). |
| **Frontend** | **Vite + Tailwind CSS v4 + WaveSurfer 7** (`frontend/`) | Fast static bundle with instant waveform streaming and lazy spectrogram decoding. |
| **Media Processing** | **`ffmpeg` + `ffprobe`** inside container | Validates uploads, transcodes 192 kbps MP3 streams, extracts 400 waveform peaks, and measures EBU R128 loudness (`LUFS` / `LRA` / `True Peak`). |

---

## 2. Network & Topology (Dynamic-IP Home Server)

```text
Browser (HTTPS)
   │
   ▼
Cloudflare Edge (TLS termination + DNS)
   │  (Cloudflare Tunnel — outbound from home server, survives dynamic IP)
   ▼
Home LAN: Coolify Traefik Proxy (http://<server-lan-ip>:80)
   │  (Routes by Host header: codsonic.alptugan.com -> container:3000)
   ▼
Docker Container (Node 24 + Express + ffmpeg + Vite dist)
   ├──▶ Persistent Volume (/data/archive.db)   [SQLite metadata, users, peaks, LUFS]
   └──▶ Home LAN: RustFS S3 API (http://<rustfs-lan-ip>:9000)  [Direct LAN, no Cloudflare 100 MB cap]
```

### Placement & Speed Notes for Future Apps
- **Coolify + RustFS on the same machine (`<lan-ip>:9000`) or same LAN:** Ideal—uploads and streams move at full disk/LAN speed, use zero internet bandwidth, and avoid Cloudflare's 100 MB Free Tunnel upload limit.
- **Always use the local LAN URL (`http://192.168.x.x:9000`) for `S3_ENDPOINT`**, *never* a tunneled public `https://rustfs...` hostname—otherwise large server-side uploads/imports get capped at 100 MB by Cloudflare.
- **If Coolify is on a remote VPS and RustFS is at home:** S3 transfers remain byte-accurate over TCP, but proxying streams (`Home RustFS → VPS → Listener`) adds latency and depends on home upload speed. For remote-split deployments, use short-lived S3 presigned GET URLs for direct playback instead of proxying through Express.

---

## 3. Security & Reliability Patterns Built Into This Stack

1. **Session Cookies Bound to `uid` + `email` (`server/src/auth.js`)**
   - HMAC-SHA256 signed `HttpOnly; SameSite=Lax` cookie (`ozu_session`) stores `{ uid, email, exp }`.
   - `attachUser` verifies both `uid` and `email` match the SQLite `users` row (and clears the cookie if mismatched)—preventing stale-cookie impersonation if a database is ever recreated.
2. **Preventing Cloudflare / Browser Caching of Authenticated APIs (`server/src/index.js`)**
   - All `/api/*` routes send `Cache-Control: private, no-store, no-cache, must-revalidate`, `CDN-Cache-Control: no-store`, `Cloudflare-CDN-Cache-Control: no-store`, `Pragma: no-cache`, and `Vary: Cookie`.
   - Public `approved` `/api/tracks/:id/stream` and `/api/tracks/:id/cover` opt back into `public, max-age=86400` caching.
3. **Multi-Domain Google OAuth (`@ozu.edu.tr` / `@ozyegin.edu.tr`)**
   - Authorization URL omits `hd=` so Google Workspace never fails with cross-domain SSO errors when instructors and students use different org domains (`@ozyegin.edu.tr` vs `@ozu.edu.tr`).
   - Server-side `isAllowedOzuAccount()` strictly checks `email_verified`, domain allowlist (`ALLOWED_DOMAINS`), and `ADMIN_EMAILS`.
4. **Moderation & Stream-Only Media (`server/src/routes/tracks.js`)**
   - Student uploads always enter `status = 'pending'`; only admins can publish immediately or approve/reject via `/api/admin/tracks/*`.
   - Original files (`originals/<id>.<ext>`) are never exposed publicly; `/api/tracks/:id/stream` enforces visibility and streams MP3s with HTTP `Range` (`206 Partial Content`) and `Content-Disposition: inline`.

---

## 4. Audio Pipeline, Waveform & LUFS Measurement

### Backend Processing (`server/src/audioPipeline.js`)
1. Direct upload (`multer`, temp file) or Google Drive share link (strictly validated against `drive.google.com` / `drive.usercontent.google.com` to prevent SSRF).
2. `ffprobe` validates audio stream presence and exact `duration`.
3. `ffmpeg -af ebur128=peak=true -f null -` measures:
   - **Integrated Loudness** (`lufs_integrated`, LUFS)
   - **Loudness Range** (`lufs_range`, LU)
   - **True Peak** (`true_peak_db`, dBFS)
4. Original file archived in RustFS (`originals/<id>.<ext>`).
5. Transcoded to CBR 192 kbps MP3 (`stream/<id>.mp3`, `-write_xing 1`) for instant seeking.
6. 400 normalized peak bars extracted from mono 8 kHz PCM and saved in `tracks.peaks_json`.

### Frontend Playback & Client-Side Preview (`frontend/src/`)
- **Instant Waveform + Smooth 60fps Progress (`player.js`):** Initializes WaveSurfer v7 with precomputed `peaks` + `duration` and an HTML5 `<audio>` element (`controlsList="nodownload"`), driven by a `requestAnimationFrame` clock interpolator (preventing native `<audio>.currentTime` quantization jitter). Clicking **Spectrogram** lazily fetches & decodes audio into a Web Audio `AudioBuffer`.
- **Client Loudness Preview (`upload.js`):** When selecting a local file (<= 60 MB), an `OfflineAudioContext` K-weighting filter estimates LUFS immediately before upload; backend `ffmpeg ebur128` overwrites it with the authoritative measurement.

---

## 5. Project Structure & Key Commands

```text
OZU-music-concrete/
├── ARCHITECTURE.md          # Stack blueprint & system architecture
├── DEPLOYMENT.md            # Step-by-step Coolify v4.7+, Cloudflare Tunnel & RustFS guide
├── LOCAL_TESTING.md         # Local dev startup, Dev Login, QA checklist & test commands
├── Dockerfile               # Multi-stage Vite build + Node 24 / ffmpeg runtime
├── .env.example             # Environment variable template
├── frontend/
│   ├── index.html           # COD SONIC CHAMBER feed, My Tracks, Admin (Queue + Users) & modals
│   ├── about.html           # Course & rights overview
│   └── src/                 # main.js, api.js, auth.js, upload.js, admin.js, player.js, songRenderer.js
└── server/
    ├── src/
    │   ├── index.js         # Express app factory (`createApp`), API cache headers & static serving
    │   ├── config.js        # Env loader
    │   ├── db.js            # SQLite schema + idempotent column migrations
    │   ├── storage.js       # S3 (RustFS) & local drivers with Range support
    │   ├── audioPipeline.js # Drive import, ffprobe, ebur128 LUFS, MP3 transcode, peaks queue
    │   ├── auth.js          # Signed uid+email cookies & Google OAuth verification
    │   ├── migrate-songs.js # One-time songs.json -> RustFS/SQLite importer
    │   ├── backfill-lufs.js # CLI to measure LUFS on existing stored tracks
    │   └── routes/          # auth.js, users.js, tracks.js, admin.js
    └── test/server.test.js  # End-to-end tests (`node:test`)
```

See [LOCAL_TESTING.md](LOCAL_TESTING.md) for full local setup, Dev Login instructions, and manual QA steps.

```sh
# Local dev (uses local storage under server/data/ and Dev Login)
DEV_AUTH_BYPASS=true ADMIN_EMAILS=alp.tugan@ozyegin.edu.tr pnpm --dir server dev
pnpm --dir frontend dev

# Verify tests & build
pnpm --dir server test
pnpm --dir frontend build

# Maintenance CLIs (run inside Coolify Terminal)
node src/migrate-songs.js     # Import songs.json tracks (idempotent)
node src/backfill-lufs.js     # Measure LUFS for any existing tracks missing it
```
