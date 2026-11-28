# Deploying ÖZÜ Sonic Chamber (Coolify + RustFS + Google OAuth)

This archive runs as a single Node.js 24 container serving the Vite frontend, REST/streaming API, SQLite database, and `ffmpeg` audio processor, backed by your S3-compatible **RustFS** instance.

---

## 1. Create Google Cloud OAuth 2.0 Credentials

1. Open [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials).
2. If you haven't already, configure the **OAuth consent screen**:
   - Choose **External** (or **Internal** if creating under the OZU Workspace org).
   - App name: `ÖZÜ Sonic Chamber`
   - Scopes: `openid`, `email`, `profile`
   - Note: Even with External, the backend enforces `hd` + email domain matching `ozu.edu.tr` / `ozyegin.edu.tr` (plus `ADMIN_EMAILS`).
3. Create **Credentials → OAuth client ID → Web application**:
   - **Authorized JavaScript origins:** `https://sonic.alptugan.com` (replace with your chosen subdomain)
   - **Authorized redirect URIs:** `https://sonic.alptugan.com/api/auth/google/callback`
4. Save the **Client ID** and **Client Secret**.

---

## 2. Configure Coolify

1. In Coolify, create a **New Resource → Application → Public/Private Repository** pointing to your GitHub repo (`main` branch).
2. **Build Pack:** Select **Dockerfile** (uses `/Dockerfile` at the repo root).
3. **Domain:** Set your subdomain (e.g., `https://sonic.alptugan.com`). Coolify manages TLS automatically.
4. **Port:** Set **Ports Exposes** to `3000`.
5. **Persistent Storage:** Add a volume mount:
   - Destination path inside container: `/data`
   - (This persists `/data/archive.db` SQLite database across container rebuilds.)
6. **Environment Variables:** Copy from [.env.example](.env.example):
   - `APP_URL=https://sonic.alptugan.com`
   - `SESSION_SECRET=` generate with `openssl rand -hex 32`
   - `GOOGLE_CLIENT_ID=...`
   - `GOOGLE_CLIENT_SECRET=...`
   - `ALLOWED_DOMAINS=ozu.edu.tr,ozyegin.edu.tr`
   - `ADMIN_EMAILS=your.email@ozyegin.edu.tr`
   - `STORAGE_DRIVER=s3`
   - `S3_ENDPOINT=` your RustFS S3 API endpoint (use the internal Docker/Coolify service URL if on the same network, e.g. `http://rustfs:9000`, or its HTTPS URL)
   - `S3_BUCKET=ozu-sonic-chamber` (created automatically on startup if missing)
   - `S3_ACCESS_KEY_ID=` / `S3_SECRET_ACCESS_KEY=`
   - `S3_FORCE_PATH_STYLE=true`
7. Deploy!

---

## 3. Migrate Existing Tracks from `songs.json` into RustFS

Once the container is running, open the **Terminal** in Coolify for this application and run the one-time migration script:

```sh
node src/migrate-songs.js
```

This downloads each Google Drive track in `frontend/public/songs.json` once, archives the untouched original under `originals/` in RustFS, transcodes a fast `192 kbps` MP3 under `stream/`, computes waveform peaks into SQLite, and marks `feed === 1` tracks as `approved` (`feed === 0` tracks stay `pending` in your Review Queue).

The script is idempotent—re-running it skips already-imported tracks.

---

## 4. Backups

Code lives on GitHub. Back up your **data** with two lightweight jobs on the host:

1. **SQLite database:** Use SQLite's online backup or Coolify's volume backup on `/data/archive.db`:
   ```sh
   sqlite3 /path/to/volume/archive.db ".backup '/backups/archive-$(date +%F).db'"
   ```
2. **RustFS bucket:** Sync the RustFS data directory or S3 bucket periodically with `rclone sync`:
   ```sh
   rclone sync rustfs:ozu-sonic-chamber /backups/ozu-sonic-chamber
   ```
