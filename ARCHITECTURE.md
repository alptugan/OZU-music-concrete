# Architecture — ÖZÜ Sonic Chamber

ÖZÜ Sonic Chamber is a self-hosted curated sound archive for Özyeğin University's Communication Design sound courses (COD 312 / COD 323 / COD 412). It runs as a single Docker container deployed via **Coolify**, backed by **SQLite** for metadata/waveform peaks and **RustFS** (S3-compatible object storage) for audio and image files.

---

## 1. Stack Overview

| Layer | Technology | Role |
|---|---|---|
| **Frontend** | Vite + Tailwind CSS v4 + WaveSurfer.js 7 (`frontend/`) | Public archive feed, student profiles, upload/Drive import modal, My Tracks studio, and Instructor Review Queue. |
| **Backend** | Node.js 24 + Express (`server/`) | Serves the built frontend and `/api/*` endpoints from one origin (simple `HttpOnly` cookies, no CORS setup needed). |
| **Database** | SQLite via built-in `node:sqlite` (`WAL` mode) | Stores `users`, `tracks`, tags, review notes, and precomputed waveform `peaks_json` on a persistent volume (`/data/archive.db`). |
| **Object Storage** | Self-hosted **RustFS** (`@aws-sdk/client-s3`, `forcePathStyle: true`) | Stores archival originals, 192 kbps streaming MP3s, cover images, and user avatars (`local` filesystem driver available for dev/tests). |
| **Audio Processing** | `ffmpeg` + `ffprobe` inside the container | Validates uploaded/imported audio, extracts duration, transcodes CBR 192 kbps MP3 streams, and computes 400 waveform peak bars. |
| **Authentication** | Google OAuth 2.0 (`@ozu.edu.tr` / `@ozyegin.edu.tr`) | Auto-creates student profiles on first sign-in; instructor email(s) configured via `ADMIN_EMAILS` get `admin` role. |
| **Hosting & TLS** | Coolify + GitHub (`Dockerfile`) | Auto-builds on push to `main` and manages HTTPS for your custom subdomain on `alptugan.com`. |

---

## 2. Project Structure

```text
OZU-music-concrete/
├── ARCHITECTURE.md          # This system architecture reference
├── DEPLOYMENT.md            # Coolify, Google OAuth, migration & backup guide
├── Dockerfile               # Multi-stage build: Vite frontend + Node 24/ffmpeg runtime
├── .env.example             # Environment variable template
├── frontend/
│   ├── index.html           # Archive feed, My Tracks, Review Queue & native <dialog> modals
│   ├── about.html           # Course & rights overview page
│   ├── vite.config.js       # Proxies /api -> localhost:3000 in dev
│   └── src/
│       ├── main.js          # View switching (Feed / Student Profile / My Tracks / Admin)
│       ├── api.js           # Same-origin fetch & XHR upload-progress helpers
│       ├── auth.js          # Sign-in controls, Profile Settings modal, Dev Login
│       ├── upload.js        # Submit / Edit track modal (File upload or Google Drive link)
│       ├── admin.js         # Instructor moderation queue (Approve/Reject/Retry/Delete)
│       ├── player.js        # WaveSurfer v7 streaming player + lazy Spectrogram decode
│       └── songRenderer.js  # Track cards, status badges, tag filters
└── server/
    ├── package.json
    ├── src/
    │   ├── index.js         # Express app factory (`createApp`) & static frontend server
    │   ├── config.js        # Environment configuration loader
    │   ├── db.js            # SQLite schema & prepared queries
    │   ├── storage.js       # S3 (RustFS) and local filesystem storage drivers
    │   ├── audioPipeline.js # Google Drive downloader, ffprobe, MP3 transcode, peaks queue
    │   ├── auth.js          # HMAC-SHA256 session cookies & Google OAuth verification
    │   ├── migrate-songs.js # One-time CLI importer for legacy `frontend/public/songs.json`
    │   └── routes/
    │       ├── auth.js      # /api/auth/*
    │       ├── users.js     # /api/users/*
    │       ├── tracks.js    # /api/tracks/*
    │       └── admin.js     # /api/admin/*
    └── test/
        └── server.test.js   # End-to-end integration tests (`node:test`)
```

---

## 3. Audio Hosting, Processing & Stream-Only Playback

### Submission & Archival Pipeline (`server/src/audioPipeline.js`)
Students can submit tracks in two ways:
1. **Direct file upload** (`WAV`, `MP3`, `FLAC`, `OGG`, `M4A`, `AAC`, `AIFF`, `WebM`, up to `MAX_UPLOAD_MB`, default 200 MB).
2. **Google Drive share link** (must be shared as *"Anyone with the link"*; validated strictly against `drive.google.com` / `drive.usercontent.google.com` to prevent SSRF).

Each submission enters an in-process background queue (max 2 concurrent `ffmpeg` jobs):
1. If submitted via Google Drive, the server downloads the file **once** to a temp directory—so future playback never depends on Google Drive or a Google subscription.
2. `ffprobe` verifies a valid audio stream exists and reads `duration`.
3. The untouched source file is stored in RustFS under `originals/<trackId>.<ext>`.
4. `ffmpeg` transcodes a seekable CBR 192 kbps MP3 (`-b:a 192k -write_xing 1`) and stores it in RustFS under `stream/<trackId>.mp3`.
5. `ffmpeg` extracts mono 8 kHz PCM to compute 400 normalized peak values (`[0, 1]`) saved in `tracks.peaks_json`.

### RustFS Bucket Layout
```text
<S3_BUCKET>/
├── originals/<trackId>.<ext>   # Untouched archival copy (never exposed publicly)
├── stream/<trackId>.mp3        # Publicly streamable 192 kbps MP3
├── covers/<trackId>.<ext>      # Optional track artwork
└── avatars/<userId>.<ext>      # Optional user profile photo
```

### Instant Streaming & Lazy Spectrogram (`frontend/src/player.js`)
- Track cards initialize WaveSurfer with precomputed `peaks` + `duration` from SQLite and an HTML5 `<audio>` element (`controlsList="nodownload"`), so waveforms render and playback starts immediately without downloading the full audio file.
- `/api/tracks/:id/stream` forwards HTTP `Range` headers to RustFS (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Disposition: inline`) for instant seeking.
- Clicking **Spectrogram** lazily fetches and decodes the stream into a Web Audio `AudioBuffer` once, then renders WaveSurfer's FFT Spectrogram plugin.
- Original archival files remain private (`originals/` is only reachable by admins via `/api/admin/tracks/:id/original`).

---

## 4. Authentication, Profiles & Moderation Flow

### Sign-In (`@ozu.edu.tr`)
- Clicking **Sign in with ÖZÜ** redirects to Google OAuth with `hd=ozu.edu.tr`.
- On callback (`/api/auth/google/callback`), the server verifies the CSRF `state` cookie, validates the ID token via Google `tokeninfo` (`aud` check), and checks `email_verified` plus email domain / `hd` against `ALLOWED_DOMAINS` (or `ADMIN_EMAILS`).
- First sign-in creates a row in `users` (`role = 'admin'` if in `ADMIN_EMAILS`, otherwise `'student'`).
- Sessions use HMAC-SHA256 signed `HttpOnly; SameSite=Lax` cookies (`ozu_session`, 30-day TTL).
- Public profile endpoints (`GET /api/users/:id`) expose `name`, `bio`, `avatarUrl`, `role`, and approved track count, and never expose `email`.

### Track Lifecycle & Moderation
```text
Submit (Student) ──▶ processing ──▶ pending ──┬── (Admin Approve) ──▶ approved (Public Feed)
                                              └── (Admin Reject)  ──▶ rejected (Note shown to student)
Submit (Admin)   ──▶ processing ──▶ pending or approved (if "Publish immediately" checked)
Processing Error ──▶ failed (Admin can retry Drive imports)
```

- Students cannot bypass moderation (the server ignores `publishImmediately` unless `req.user.role === 'admin'`).
- Unapproved tracks (`processing`, `pending`, `rejected`, `failed`) return `403` on `/api/tracks/:id/stream` and `/api/tracks/:id/cover` for anonymous visitors or other students; only the track owner and admins can preview them.

---

## 5. SQLite Schema & API Summary

### Database Tables (`server/src/db.js`)
- **`users`**: `id`, `google_sub`, `email`, `name`, `bio`, `avatar_key`, `avatar_url`, `role` (`student` | `admin`), `created_at`, `updated_at`.
- **`tracks`**: `id`, `user_id`, `artist_name`, `title`, `description`, `year`, `tags_json`, `original_key`, `original_filename`, `stream_key`, `cover_key`, `source_gdrive_url`, `duration`, `peaks_json`, `status` (`processing` | `pending` | `approved` | `rejected` | `failed`), `target_status` (`pending` | `approved`), `review_note`, `error_message`, `created_at`, `updated_at`.

### API Endpoints
- **Auth**: `GET /api/auth/me`, `GET /api/auth/google`, `GET /api/auth/google/callback`, `POST /api/auth/logout`, `POST /api/auth/dev-login` (only when `DEV_AUTH_BYPASS=true` in non-production)
- **Users**: `GET /api/users/:id`, `GET /api/users/:id/avatar`, `PATCH /api/users/me`
- **Tracks**: `GET /api/tracks` (approved only), `GET /api/tracks/mine`, `POST /api/tracks`, `PATCH /api/tracks/:id`, `DELETE /api/tracks/:id`, `GET /api/tracks/:id/stream`, `GET /api/tracks/:id/cover`
- **Admin**: `GET /api/admin/tracks`, `POST /api/admin/tracks/:id/approve`, `POST /api/admin/tracks/:id/reject`, `POST /api/admin/tracks/:id/retry`, `GET /api/admin/tracks/:id/original`, `GET /api/admin/users`
- **Health**: `GET /api/health`

---

## 6. Local Development, Testing & Migration

```sh
# 1. Start the backend locally (uses local storage under server/data/ and dev login)
DEV_AUTH_BYPASS=true ADMIN_EMAILS=instructor@ozyegin.edu.tr pnpm --dir server dev

# 2. In another terminal, start the Vite dev server (proxies /api -> localhost:3000)
pnpm --dir frontend dev

# 3. Run automated end-to-end tests
pnpm --dir server test

# 4. Build production frontend bundle
pnpm --dir frontend build

# 5. Migrate legacy frontend/public/songs.json tracks (idempotent)
node server/src/migrate-songs.js
```

For Coolify deployment, Google Cloud OAuth setup, and backup instructions, see [DEPLOYMENT.md](DEPLOYMENT.md).
