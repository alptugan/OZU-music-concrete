import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildGoogleAuthUrl, createSessionToken, isAllowedOzuAccount, SESSION_COOKIE } from "../src/auth.js";
import { createDb } from "../src/db.js";
import { createApp } from "../src/index.js";

function createTestWav(filePath) {
    const res = spawnSync(
        "ffmpeg",
        ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "44100", "-ac", "1", filePath],
        { encoding: "utf8" },
    );
    if (res.status !== 0) {
        throw new Error(`ffmpeg failed to generate test WAV: ${res.stderr}`);
    }
}

class CookieClient {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.cookies = new Map();
    }

    #cookieHeader() {
        return Array.from(this.cookies.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");
    }

    #storeCookies(res) {
        const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
        for (const raw of setCookies) {
            const pair = raw.split(";")[0];
            const idx = pair.indexOf("=");
            if (idx === -1) continue;
            const name = pair.slice(0, idx).trim();
            const val = pair.slice(idx + 1).trim();
            if (val === "") {
                this.cookies.delete(name);
            } else {
                this.cookies.set(name, val);
            }
        }
    }

    async fetch(urlPath, opts = {}) {
        const headers = new Headers(opts.headers || {});
        const cookie = this.#cookieHeader();
        if (cookie) headers.set("Cookie", cookie);
        const res = await fetch(`${this.baseUrl}${urlPath}`, { ...opts, headers });
        this.#storeCookies(res);
        return res;
    }

    async json(urlPath, opts = {}) {
        const res = await this.fetch(urlPath, opts);
        const data = await res.json().catch(() => null);
        return { res, data };
    }
}

async function pollUntil(fn, timeoutMs = 15000, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const result = await fn();
        if (result) return result;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error("Timed out waiting for condition");
}

test("end-to-end archive workflow: auth, profile, upload, ffmpeg peaks, range stream, admin moderation, delete", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-test-"));
    const wavPath = path.join(tmpDir, "test-tone.wav");
    createTestWav(wavPath);
    const wavBuffer = await fsp.readFile(wavPath);

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret: "test-session-secret-0123456789abcdef",
        devAuthBypass: true,
        allowedDomains: ["ozu.edu.tr", "ozyegin.edu.tr"],
        adminEmails: new Set(["instructor@ozyegin.edu.tr"]),
        frontendDistDir: path.join(tmpDir, "nonexistent-dist"),
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        db.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const anon = new CookieClient(baseUrl);
    const student = new CookieClient(baseUrl);
    const admin = new CookieClient(baseUrl);

    // 1. Health & initial empty public tracks
    const health = await anon.json("/api/health");
    assert.equal(health.res.status, 200);
    assert.equal(health.data.ok, true);

    const initialTracks = await anon.json("/api/tracks");
    assert.equal(initialTracks.res.status, 200);
    assert.deepEqual(initialTracks.data.tracks, []);

    // 2. Reject non-OZU email in dev-login
    const badLogin = await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "outsider@gmail.com", name: "Outsider" }),
    });
    assert.equal(badLogin.res.status, 403);

    // 3. Student logs in & updates profile; public profile must hide email
    const stuLogin = await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "ayse.yilmaz@ozu.edu.tr", name: "Ayşe Yılmaz", role: "student" }),
    });
    assert.equal(stuLogin.res.status, 200);
    assert.equal(stuLogin.data.user.role, "student");

    const profUpdate = await student.json("/api/users/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Ayşe Yılmaz", bio: "Field recording & musique concrète" }),
    });
    assert.equal(profUpdate.res.status, 200);
    assert.equal(profUpdate.data.user.bio, "Field recording & musique concrète");

    const publicProf = await anon.json(`/api/users/${stuLogin.data.user.id}`);
    assert.equal(publicProf.res.status, 200);
    assert.equal(publicProf.data.user.name, "Ayşe Yılmaz");
    assert.equal(publicProf.data.user.email, undefined);

    // 4. SSRF check on invalid gdriveUrl
    const ssrfAttempt = await student.json("/api/tracks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "SSRF", gdriveUrl: "http://127.0.0.1:3000/api/health" }),
    });
    assert.equal(ssrfAttempt.res.status, 400);

    // 5. Student uploads WAV (trying publishImmediately=true must still stay pending!)
    const form = new FormData();
    form.append("title", "Bosphorus Ferry Drone");
    form.append("year", "2026");
    form.append("tags", "Music Concrete, Soundscape");
    form.append("description", "Hydrophone + contact mic recording");
    form.append("publishImmediately", "true");
    form.append("audio", new Blob([wavBuffer], { type: "audio/wav" }), "ferry.wav");

    const uploadRes = await student.json("/api/tracks", { method: "POST", body: form });
    assert.equal(uploadRes.res.status, 202);
    const trackId = uploadRes.data.track.id;

    // 6. Poll until ffmpeg finishes transcoding and peak computation
    const processedTrack = await pollUntil(async () => {
        const mine = await student.json("/api/tracks/mine");
        const found = mine.data.tracks.find((x) => x.id === trackId);
        if (found && found.status !== "processing") return found;
        return null;
    });

    assert.equal(processedTrack.status, "pending");
    assert.ok(processedTrack.duration >= 1.8 && processedTrack.duration <= 2.3);
    assert.ok(Array.isArray(processedTrack.peaks) && processedTrack.peaks.length > 50);
    assert.ok(processedTrack.peaks.every((p) => p >= 0 && p <= 1));
    assert.equal(typeof processedTrack.lufs, "number");
    assert.ok(processedTrack.lufs < 0 && processedTrack.lufs > -60);
    assert.equal(typeof processedTrack.truePeak, "number");
    assert.equal(typeof processedTrack.lufsRange, "number");

    // 7. Public cannot list or stream pending track
    const publicBeforeApprove = await anon.json("/api/tracks");
    assert.equal(publicBeforeApprove.data.tracks.length, 0);

    const anonStreamPending = await anon.fetch(`/api/tracks/${trackId}/stream`);
    assert.equal(anonStreamPending.status, 403);

    // 8. Owner can range-stream their own pending track
    const ownerRange = await student.fetch(`/api/tracks/${trackId}/stream`, {
        headers: { Range: "bytes=0-1023" },
    });
    assert.equal(ownerRange.status, 206);
    assert.equal(ownerRange.headers.get("content-type"), "audio/mpeg");
    assert.equal(ownerRange.headers.get("accept-ranges"), "bytes");
    assert.match(ownerRange.headers.get("content-range") || "", /^bytes 0-1023\/\d+$/);
    const rangeBytes = Buffer.from(await ownerRange.arrayBuffer());
    assert.equal(rangeBytes.length, 1024);

    // 9. Student cannot approve own track
    const studentApprove = await student.json(`/api/admin/tracks/${trackId}/approve`, { method: "POST" });
    assert.equal(studentApprove.res.status, 403);

    // 10. Admin logs in, lists pending, approves track
    const adminLogin = await admin.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "instructor@ozyegin.edu.tr", name: "Alp Tuğan", role: "admin" }),
    });
    assert.equal(adminLogin.res.status, 200);
    assert.equal(adminLogin.data.user.role, "admin");

    const adminPending = await admin.json("/api/admin/tracks?status=pending");
    assert.equal(adminPending.res.status, 200);
    assert.equal(adminPending.data.counts.pending, 1);
    assert.equal(adminPending.data.tracks[0].id, trackId);

    const approveRes = await admin.json(`/api/admin/tracks/${trackId}/approve`, { method: "POST" });
    assert.equal(approveRes.res.status, 200);
    assert.equal(approveRes.data.track.status, "approved");

    // 11. Public can now see and range-stream approved track without leaking original_key
    const publicAfterApprove = await anon.json("/api/tracks");
    assert.equal(publicAfterApprove.data.tracks.length, 1);
    const pubTrack = publicAfterApprove.data.tracks[0];
    assert.equal(pubTrack.title, "Bosphorus Ferry Drone");
    assert.equal(pubTrack.original_key, undefined);
    assert.equal(pubTrack.sourceGdriveUrl, undefined);
    assert.equal(typeof pubTrack.lufs, "number");

    // Admin users list includes track stats & isImported flag
    const adminUsersRes = await admin.json("/api/admin/users");
    assert.equal(adminUsersRes.res.status, 200);
    assert.equal(adminUsersRes.data.users.length, 2);
    const stuRow = adminUsersRes.data.users.find((u) => u.email === "ayse.yilmaz@ozu.edu.tr");
    assert.equal(stuRow.approvedTracks, 1);
    assert.equal(stuRow.totalTracks, 1);
    assert.equal(stuRow.isImported, false);

    // Backfill LUFS measures tracks with NULL lufs_integrated
    db.updateTrackLoudness(trackId, { lufsIntegrated: null, lufsRange: null, truePeakDb: null });
    assert.equal(db.getTrackById(trackId).lufs_integrated, null);
    const backfillRes = await admin.json("/api/admin/tracks/backfill-lufs", { method: "POST" });
    assert.equal(backfillRes.res.status, 200);
    assert.equal(backfillRes.data.queued, 1);
    await pollUntil(async () => {
        const row = db.getTrackById(trackId);
        return typeof row.lufs_integrated === "number" ? row : null;
    });

    const anonStreamApproved = await anon.fetch(`/api/tracks/${trackId}/stream`, {
        headers: { Range: "bytes=0-511" },
    });
    assert.equal(anonStreamApproved.status, 206);
    assert.equal(anonStreamApproved.headers.get("content-disposition"), "inline");

    // 12. Reject flow on a second track
    const form2 = new FormData();
    form2.append("title", "Needs Trim");
    form2.append("audio", new Blob([wavBuffer], { type: "audio/wav" }), "trim.wav");
    const up2 = await student.json("/api/tracks", { method: "POST", body: form2 });
    const track2Id = up2.data.track.id;

    await pollUntil(async () => {
        const mine = await student.json("/api/tracks/mine");
        const found = mine.data.tracks.find((x) => x.id === track2Id);
        return found && found.status === "pending" ? found : null;
    });

    const rejectRes = await admin.json(`/api/admin/tracks/${track2Id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "Trim leading silence" }),
    });
    assert.equal(rejectRes.res.status, 200);
    assert.equal(rejectRes.data.track.status, "rejected");

    const mineAfterReject = await student.json("/api/tracks/mine");
    const rejectedItem = mineAfterReject.data.tracks.find((x) => x.id === track2Id);
    assert.equal(rejectedItem.reviewNote, "Trim leading silence");

    // 13. Delete flow cleans up DB and storage
    const del1 = await student.json(`/api/tracks/${trackId}`, { method: "DELETE" });
    assert.equal(del1.res.status, 200);

    const streamAfterDelete = await anon.fetch(`/api/tracks/${trackId}/stream`);
    assert.equal(streamAfterDelete.status, 404);
    assert.equal(fs.existsSync(path.join(tmpDir, "data", "storage", "stream", `${trackId}.mp3`)), false);
});

test("Google OAuth URL omits hd param and server-side domain check enforces OZU / admin rules", () => {
    const cfg = {
        googleClientId: "test-client-id",
        baseUrl: "https://codsonic.alptugan.com",
        allowedDomains: ["ozu.edu.tr", "ozyegin.edu.tr"],
        adminEmails: new Set(["alp.tugan@ozyegin.edu.tr"]),
    };

    const authUrl = new URL(buildGoogleAuthUrl(cfg, "state-123"));
    assert.equal(authUrl.searchParams.has("hd"), false);
    assert.equal(authUrl.searchParams.get("prompt"), "select_account");
    assert.equal(authUrl.searchParams.get("redirect_uri"), "https://codsonic.alptugan.com/api/auth/google/callback");

    assert.equal(
        isAllowedOzuAccount({ email: "student@ozu.edu.tr", hd: "ozu.edu.tr", emailVerified: true }, cfg),
        true,
    );
    assert.equal(
        isAllowedOzuAccount({ email: "student@ozu.edu.tr", hd: "ozyegin.edu.tr", emailVerified: true }, cfg),
        true,
    );
    assert.equal(
        isAllowedOzuAccount({ email: "alp.tugan@ozyegin.edu.tr", hd: "", emailVerified: true }, cfg),
        true,
    );
    assert.equal(
        isAllowedOzuAccount({ email: "outsider@gmail.com", hd: "gmail.com", emailVerified: true }, cfg),
        false,
    );
    assert.equal(
        isAllowedOzuAccount({ email: "student@ozu.edu.tr", hd: "ozu.edu.tr", emailVerified: false }, cfg),
        false,
    );
});

test("API responses include strict no-store CDN headers and session cookies reject email mismatch", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-auth-test-"));
    const sessionSecret = "test-session-secret-0123456789abcdef";
    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret,
        devAuthBypass: true,
        allowedDomains: ["ozu.edu.tr", "ozyegin.edu.tr"],
        adminEmails: new Set(["alp.tugan@ozyegin.edu.tr"]),
        frontendDistDir: path.join(tmpDir, "nonexistent-dist"),
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        db.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const studentUser = db.ensureImportedUser({
        email: "student1@ozu.edu.tr",
        name: "Student One",
    });

    // 1. /api/auth/me sets strict anti-CDN caching headers
    const meAnon = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(meAnon.status, 200);
    assert.equal(meAnon.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate");
    assert.equal(meAnon.headers.get("cloudflare-cdn-cache-control"), "no-store");
    assert.equal(meAnon.headers.get("vary"), "Cookie");

    // 2. Forged/stale session cookie with matching uid but wrong email must be rejected & cleared
    const mismatchedToken = createSessionToken(
        { id: studentUser.id, email: "alp.tugan@ozyegin.edu.tr" },
        sessionSecret,
    );
    const mismatchRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: `${SESSION_COOKIE}=${mismatchedToken}` },
    });
    const mismatchData = await mismatchRes.json();
    assert.equal(mismatchData.user, null);
    const setCookies = mismatchRes.headers.getSetCookie?.() || [];
    assert.ok(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE}=;`) || c.includes("Expires=Thu, 01 Jan 1970")));

    // 3. Matching uid + email succeeds
    const validToken = createSessionToken(studentUser, sessionSecret);
    const validRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: `${SESSION_COOKIE}=${validToken}` },
    });
    const validData = await validRes.json();
    assert.equal(validData.user?.email, "student1@ozu.edu.tr");
});

test("createDb idempotently migrates legacy tracks table missing LUFS columns", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-migrate-test-"));
    const dbPath = path.join(tmpDir, "legacy.db");
    t.after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            google_sub TEXT UNIQUE,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            bio TEXT DEFAULT '',
            avatar_key TEXT,
            avatar_url TEXT,
            role TEXT NOT NULL DEFAULT 'student',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE tracks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            artist_name TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            year INTEGER,
            tags_json TEXT NOT NULL DEFAULT '[]',
            original_key TEXT,
            original_filename TEXT,
            stream_key TEXT,
            cover_key TEXT,
            source_gdrive_url TEXT,
            duration REAL,
            peaks_json TEXT,
            status TEXT NOT NULL DEFAULT 'processing',
            target_status TEXT NOT NULL DEFAULT 'pending',
            review_note TEXT DEFAULT '',
            error_message TEXT DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
    `);
    legacy.close();

    const migrated = createDb(dbPath);
    const cols = new Set(migrated.raw.prepare("PRAGMA table_info(tracks)").all().map((c) => c.name));
    assert.equal(cols.has("lufs_integrated"), true);
    assert.equal(cols.has("lufs_range"), true);
    assert.equal(cols.has("true_peak_db"), true);
    migrated.close();
});
