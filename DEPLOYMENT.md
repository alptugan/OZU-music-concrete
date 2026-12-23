# Deployment Guide — RustFS + Coolify (v4.7.9+) + Cloudflare Tunnel + GitHub

Reusable step-by-step setup guide for deploying **COD SONIC CHAMBER** (or any similar app using this stack) on a home server with a **dynamic IP**.

For running and testing changes locally before pushing to `main`, see [LOCAL_TESTING.md](LOCAL_TESTING.md).

---

## 1. Google Cloud OAuth 2.0 Setup

1. Open [Google Cloud Console → Google Auth Platform](https://console.cloud.google.com/auth).
2. **Branding / OAuth Consent Screen:**
   - App name: `COD SONIC CHAMBER`
   - User type: **External** (works across `@ozu.edu.tr` and `@ozyegin.edu.tr` domains; domain restriction is enforced on our backend).
3. **Audience:**
   - Click **Publish App** so all students can sign in without adding each email to Test Users. *(Only basic `openid email profile` scopes are used, so publishing is instant.)*
4. **Clients → Create OAuth Client ID → Web application:**
   - **Authorized JavaScript origins:** `https://codsonic.alptugan.com`
   - **Authorized redirect URIs:** `https://codsonic.alptugan.com/api/auth/google/callback`
   - Save the **Client ID** and **Client Secret**.

---

## 2. RustFS Access Keys

1. Open your RustFS web console → **Identity → Access Keys → + Add Access Key**.
2. Give it a name (e.g., `cod-sonic-chamber`), leave Expiration blank, and create it.
3. Copy **Access Key** (`S3_ACCESS_KEY_ID`) and **Secret Key** (`S3_SECRET_ACCESS_KEY`).
4. Note your **S3 API port** (default **`9000`**, *not* the web console port) and your server's LAN IP (e.g., `http://192.168.1.6:9000`).
   > **Tip:** Reserve static LAN IPs in your router's DHCP settings for your Coolify/RustFS server(s). Always use the local `http://192.168.x.x:9000` URL for `S3_ENDPOINT`—not a Cloudflare-tunneled HTTPS URL—to avoid Cloudflare's 100 MB upload cap.

---

## 3. Coolify v4.7+ One-Time Server & GitHub App Setup

Skip this section if you already connected your GitHub App to Coolify.

1. **Set Coolify's public URL** (critical on dynamic IPs so GitHub webhooks don't point to an old IP):
   - Coolify sidebar → **Settings → General → URL**: set `https://coolify.damp-server.org` and save.
2. **Connect GitHub App** (for private repos & auto-deploy on push):
   - Coolify sidebar → **Integrations → + Add GitHub App** (or inside a project → Private Repository with GitHub App).
   - Pick **`https://coolify.damp-server.org`** as the **Instance endpoint**.
   - Click **Register With GitHub**, then **Install** on your repository (`alptugan/OZU-music-concrete`).

---

## 4. Create & Configure the Coolify Application

1. **Projects → + New Project** → **+ New Resource → Private Repository (with GitHub App)** → select `alptugan/OZU-music-concrete` (`main`).
2. **General:**
   - **Build strategy:** **`Dockerfile`**
   - **Base directory:** `/`
   - **Dockerfile location:** `/Dockerfile`
   - **Public access → Domains:** **`http://codsonic.alptugan.com`**
     > **Important:** Use **`http://`**, *not* `https://`. Cloudflare Tunnel terminates HTTPS at the edge and sends plain HTTP to Coolify's Traefik proxy on port `80`.
   - **Internal access → Exposed ports:** **`3000`**
3. **Persistent Storage** (left sidebar under Environment Variables):
   - **+ Add Mount → Volume Mount**
   - **Destination Path:** **`/data`** *(persists SQLite `/data/archive.db` across redeploys!)*
4. **Environment Variables** (top **Production** section—Coolify lists **Preview deployments** separately below):
   ```env
   PORT=3000
   DATA_DIR=/data
   APP_URL=https://codsonic.alptugan.com
   SESSION_SECRET=<generate with: openssl rand -hex 32>
   GOOGLE_CLIENT_ID=<your Google OAuth Client ID>
   GOOGLE_CLIENT_SECRET=<your Google OAuth Client Secret>
   ALLOWED_DOMAINS=ozu.edu.tr,ozyegin.edu.tr
   ADMIN_EMAILS=alp.tugan@ozyegin.edu.tr
   STORAGE_DRIVER=s3
   S3_ENDPOINT=http://192.168.1.6:9000
   S3_REGION=us-east-1
   S3_BUCKET=ozu-sonic-chamber
   S3_ACCESS_KEY_ID=<your RustFS access key>
   S3_SECRET_ACCESS_KEY=<your RustFS secret key>
   S3_FORCE_PATH_STYLE=true
   MAX_UPLOAD_MB=250
   MAX_DIRECT_VIDEO_UPLOAD_MB=250
   MAX_VIDEO_IMPORT_MB=250
   MAX_COVER_MB=10
   JOB_QUEUE_CONCURRENCY=1
   ```
   > **Gotchas to avoid:**
   > - Do **not** set `NODE_ENV=production` as a **Build time** variable in Coolify (our [Dockerfile](Dockerfile) already sets `NODE_ENV=production` in the final runtime stage after `vite` builds the frontend; having it active at build time causes `pnpm` to skip `devDependencies`).
   > - Use `https://` for `APP_URL` even though Coolify's **Domains** field uses `http://`.
   > - Both direct file uploads and Google Drive links are capped at `250 MB` (`MAX_UPLOAD_MB=250`). Note that Cloudflare Free Tunnel enforces a 100 MB request body limit on direct browser uploads; files between 100 MB and 250 MB require submitting via the **Google Drive Link** tab (downloaded server-side) unless your ingress plan allows larger bodies.
   > - If any secret contains `$`, disable `$VARIABLES` interpolation on that variable in Coolify.

---

## 5. Cloudflare Tunnel Routing

1. Open [Cloudflare Zero Trust](https://one.dash.cloudflare.com) → **Networks → Tunnels** → select your server's active tunnel.
2. **Public Hostname → Add a public hostname:**
   - **Subdomain:** `codsonic`
   - **Domain:** `alptugan.com`
   - **Service Type:** `HTTP`
   - **URL:** `192.168.1.6:80` *(Coolify's Traefik reverse proxy port, not `:8000`)*
3. Click **Save**.

---

## 6. Deploy, Migrate & Backfill LUFS

1. Click **Deploy** in Coolify and wait for `Healthcheck status: "healthy"`.
2. Verify `https://codsonic.alptugan.com/api/health` returns `{"ok":true,"storageDriver":"s3"}`.
3. Open your app's **Terminal** tab in Coolify:
   - Import initial tracks from `songs.json` (idempotent):
     ```sh
     node src/migrate-songs.js
     ```
   - Measure LUFS loudness for any existing tracks imported before LUFS support (or click **Measure Missing LUFS** in the Admin UI):
     ```sh
     node src/backfill-lufs.js
     ```

---

## 7. Backups

Code lives on GitHub. Back up your **data** with two periodic host jobs:

```sh
# 1. SQLite online backup (safe while running)
sqlite3 /path/to/docker/volume/archive.db ".backup '/backups/archive-$(date +%F).db'"

# 2. RustFS bucket mirror
rclone sync rustfs:ozu-sonic-chamber /backups/ozu-sonic-chamber
```
