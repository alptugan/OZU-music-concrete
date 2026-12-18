import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { inspectFrameStats } from "../src/audioPipeline.js";
import { buildGoogleAuthUrl, createSessionToken, isAllowedOzuAccount, SESSION_COOKIE } from "../src/auth.js";
import { createDb } from "../src/db.js";
import { createApp } from "../src/index.js";

function createTestWav(filePath, volumeGain = "+8dB") {
    const res = spawnSync(
        "ffmpeg",
        [
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-af",
            `volume=${volumeGain}`,
            "-ar",
            "44100",
            "-ac",
            "1",
            filePath,
        ],
        { encoding: "utf8" },
    );
    if (res.status !== 0) {
        throw new Error(`ffmpeg failed to generate test WAV: ${res.stderr}`);
    }
}

function createTestMp4(filePath, volumeGain = "-21dB") {
    const res = spawnSync(
        "ffmpeg",
        [
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=1:size=320x180:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1:sample_rate=48000",
            "-af",
            `volume=${volumeGain}`,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            filePath,
        ],
        { encoding: "utf8" },
    );
    if (res.status !== 0) {
        throw new Error(`ffmpeg failed to generate test MP4: ${res.stderr}`);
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

    const anonSpecPending = await anon.fetch(`/api/tracks/${trackId}/spectrogram?scale=log`);
    assert.equal(anonSpecPending.status, 403);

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

    // Precomputed log & linear spectrograms return valid JPEGs; missing cache is lazily regenerated
    for (const sc of ["log", "lin"]) {
        const specRes = await anon.fetch(`/api/tracks/${trackId}/spectrogram?scale=${sc}`);
        assert.equal(specRes.status, 200);
        assert.equal(specRes.headers.get("content-type"), "image/jpeg");
        const specBuf = Buffer.from(await specRes.arrayBuffer());
        assert.deepEqual(specBuf.subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
    }
    const logSpecFile = path.join(tmpDir, "data", "storage", "spectrograms", `${trackId}-log.jpg`);
    await fsp.rm(logSpecFile, { force: true });
    assert.equal(fs.existsSync(logSpecFile), false);
    const regenSpecRes = await anon.fetch(`/api/tracks/${trackId}/spectrogram?scale=log`);
    assert.equal(regenSpecRes.status, 200);
    assert.equal(fs.existsSync(logSpecFile), true);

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
    assert.equal(cols.has("lufs_confirmed"), true);
    migrated.close();
});

test("LUFS gating (< -18 reject, -18..-14 confirm/cancel), admin tags CRUD, admin user CRUD, and zero emojis", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-lufs-test-"));
    const quietWavPath = path.join(tmpDir, "quiet.wav");
    const midWavPath = path.join(tmpDir, "mid.wav");
    createTestWav(quietWavPath, "0dB"); // ~ -21.8 LUFS
    createTestWav(midWavPath, "+6.3dB"); // ~ -15.5 LUFS
    const quietBuf = await fsp.readFile(quietWavPath);
    const midBuf = await fsp.readFile(midWavPath);

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret: "test-session-secret-0123456789abcdef",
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

    const student = new CookieClient(baseUrl);
    const admin = new CookieClient(baseUrl);

    await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "student2@ozu.edu.tr", name: "Deniz Kaya", role: "student" }),
    });
    await admin.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alp.tugan@ozyegin.edu.tr", name: "Alp Tuğan", role: "admin" }),
    });

    // 1. Quiet track (< -18 LUFS) is auto-rejected and deleted from DB & storage
    const quietForm = new FormData();
    quietForm.append("title", "Too Quiet");
    quietForm.append("audio", new Blob([quietBuf], { type: "audio/wav" }), "quiet.wav");
    const quietUp = await student.json("/api/tracks", { method: "POST", body: quietForm });
    assert.equal(quietUp.res.status, 202);
    const quietId = quietUp.data.track.id;

    const quietStatus = await pollUntil(async () => {
        const s = await student.json(`/api/tracks/${quietId}/status`);
        return s.data?.status !== "processing" ? s.data : null;
    });
    assert.equal(quietStatus.status, "rejected_too_quiet");
    assert.ok(quietStatus.lufs < -18.0);
    assert.equal(db.getTrackById(quietId), undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, "data", "storage", "stream", `${quietId}.mp3`)), false);

    // 2. Mid-quiet track (-18 <= LUFS < -14) awaits user confirmation, hidden from admin queue
    const midForm = new FormData();
    midForm.append("title", "Mid Quiet Cancel");
    midForm.append("tags", "CustomTag");
    midForm.append("audio", new Blob([midBuf], { type: "audio/wav" }), "mid.wav");
    const midUp = await student.json("/api/tracks", { method: "POST", body: midForm });
    const midId = midUp.data.track.id;

    const midStatus = await pollUntil(async () => {
        const s = await student.json(`/api/tracks/${midId}/status`);
        return s.data?.status !== "processing" ? s.data : null;
    });
    assert.equal(midStatus.status, "awaiting_lufs_confirm");
    assert.ok(midStatus.track.lufs >= -18.0 && midStatus.track.lufs < -14.0);

    const queueWhileUnconfirmed = await admin.json("/api/admin/tracks?status=pending");
    assert.equal(queueWhileUnconfirmed.data.tracks.length, 0);

    // User cancels -> deletes from DB and storage
    const cancelDel = await student.json(`/api/tracks/${midId}`, { method: "DELETE" });
    assert.equal(cancelDel.res.status, 200);
    assert.equal(db.getTrackById(midId), undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, "data", "storage", "stream", `${midId}.mp3`)), false);

    // Second mid-quiet upload -> user clicks "Upload As Is"
    const midForm2 = new FormData();
    midForm2.append("title", "Mid Quiet Confirmed");
    midForm2.append("tags", "Granular");
    midForm2.append("audio", new Blob([midBuf], { type: "audio/wav" }), "mid2.wav");
    const midUp2 = await student.json("/api/tracks", { method: "POST", body: midForm2 });
    const midId2 = midUp2.data.track.id;

    await pollUntil(async () => {
        const s = await student.json(`/api/tracks/${midId2}/status`);
        return s.data?.status === "awaiting_lufs_confirm" ? s.data : null;
    });

    const confirmRes = await student.json(`/api/tracks/${midId2}/confirm-lufs`, { method: "POST" });
    assert.equal(confirmRes.res.status, 200);
    assert.equal(confirmRes.data.track.status, "pending");

    const queueAfterConfirm = await admin.json("/api/admin/tracks?status=pending");
    assert.equal(queueAfterConfirm.data.tracks.length, 1);

    // 3. Admin Tag CRUD + cascading rename
    const tagsRes = await admin.json("/api/admin/tags");
    assert.equal(tagsRes.res.status, 200);
    const granularTag = tagsRes.data.tags.find((x) => x.name === "Granular");
    assert.ok(granularTag);

    const createTagRes = await admin.json("/api/admin/tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Electroacoustic" }),
    });
    assert.equal(createTagRes.res.status, 201);

    const renameTagRes = await admin.json(`/api/admin/tags/${granularTag.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Granular Synthesis" }),
    });
    assert.equal(renameTagRes.res.status, 200);
    assert.deepEqual(JSON.parse(db.getTrackById(midId2).tags_json), ["Granular Synthesis"]);

    const publicTagsRes = await student.json("/api/tags");
    assert.ok(publicTagsRes.data.tags.includes("Electroacoustic"));
    assert.ok(publicTagsRes.data.tags.includes("Granular Synthesis"));

    const delTagRes = await admin.json(`/api/admin/tags/${granularTag.id}`, { method: "DELETE" });
    assert.equal(delTagRes.res.status, 200);
    assert.deepEqual(JSON.parse(db.getTrackById(midId2).tags_json), []);

    // 4. Admin manual user CRUD & expandable tracks endpoint
    const addUserRes = await admin.json("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Selin Aksoy", email: "selin.aksoy@ozu.edu.tr", role: "student", bio: "Max/MSP" }),
    });
    assert.equal(addUserRes.res.status, 201);
    const manualUserId = addUserRes.data.user.id;

    const editUserRes = await admin.json(`/api/admin/users/${manualUserId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Selin Aksoy-Demir", email: "selin.aksoy@ozu.edu.tr", role: "student", bio: "Max/MSP & Sound" }),
    });
    assert.equal(editUserRes.res.status, 200);
    assert.equal(editUserRes.data.user.name, "Selin Aksoy-Demir");

    const studentUserRow = db.getUserByEmail("student2@ozu.edu.tr");
    const userTracksRes = await admin.json(`/api/admin/users/${studentUserRow.id}/tracks`);
    assert.equal(userTracksRes.res.status, 200);
    assert.equal(userTracksRes.data.tracks.length, 1);
    assert.equal(userTracksRes.data.tracks[0].title, "Mid Quiet Confirmed");

    const delUserRes = await admin.json(`/api/admin/users/${manualUserId}`, { method: "DELETE" });
    assert.equal(delUserRes.res.status, 200);
    assert.equal(db.getUserById(manualUserId), undefined);

    // 5. Verify zero emojis in frontend HTML/JS source files
    const frontendDir = path.resolve(import.meta.dirname, "../../frontend");
    const filesToCheck = [
        path.join(frontendDir, "index.html"),
        path.join(frontendDir, "about.html"),
        ...fs
            .readdirSync(path.join(frontendDir, "src"))
            .filter((f) => f.endsWith(".js") || f.endsWith(".css"))
            .map((f) => path.join(frontendDir, "src", f)),
    ];
    for (const file of filesToCheck) {
        const text = fs.readFileSync(file, "utf8").replace(/\u00a9/g, "");
        assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `Emoji found in ${file}`);
    }
});

test("static asset fallback returns 404 no-store for missing assets and no-store for HTML", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-static-test-"));
    const distDir = path.join(tmpDir, "dist");
    await fsp.mkdir(path.join(distDir, "assets"), { recursive: true });
    await fsp.writeFile(path.join(distDir, "index.html"), "<!doctype html><html><body>OK</body></html>");
    await fsp.writeFile(path.join(distDir, "assets", "style-test.css"), "body { color: #fff; }");

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret: "test-session-secret-0123456789abcdef",
        allowedDomains: ["ozu.edu.tr", "ozyegin.edu.tr"],
        adminEmails: new Set(["instructor@ozyegin.edu.tr"]),
        frontendDistDir: distDir,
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

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") || "", /text\/html/i);
    assert.match(htmlRes.headers.get("cache-control") || "", /no-store/);
    assert.equal(htmlRes.headers.get("cloudflare-cdn-cache-control"), "no-store");

    const cssRes = await fetch(`${baseUrl}/assets/style-test.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/i);
    assert.match(cssRes.headers.get("cache-control") || "", /immutable/);

    const missingCssRes = await fetch(`${baseUrl}/assets/style-missing.css`);
    assert.equal(missingCssRes.status, 404);
    assert.doesNotMatch(missingCssRes.headers.get("content-type") || "", /text\/html/i);
    assert.match(missingCssRes.headers.get("cache-control") || "", /no-store/);
    assert.equal(missingCssRes.headers.get("cloudflare-cdn-cache-control"), "no-store");

    const missingLogoRes = await fetch(`${baseUrl}/missing-logo.png`);
    assert.equal(missingLogoRes.status, 404);
    assert.doesNotMatch(missingLogoRes.headers.get("content-type") || "", /text\/html/i);
});

test("feed pagination, year facets filtering, and admin featured track curation", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-featured-test-"));
    const sessionSecret = "test-session-secret-0123456789abcdef";

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret,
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

    const student = db.upsertOAuthUser({
        googleSub: "sub-stud-f",
        email: "student@ozu.edu.tr",
        name: "Archive Student",
        isAdmin: false,
    });
    const studentCookie = `${SESSION_COOKIE}=${createSessionToken(student, sessionSecret)}`;
    const admin = db.upsertOAuthUser({
        googleSub: "sub-admin-f",
        email: "instructor@ozyegin.edu.tr",
        name: "Instructor",
        isAdmin: true,
    });
    const adminCookie = `${SESSION_COOKIE}=${createSessionToken(admin, sessionSecret)}`;

    const t1 = db.createTrack({
        userId: student.id,
        artistName: "Archive Student",
        title: "Old Field Piece",
        year: 2020,
        tags: ["Soundscape"],
        createdAt: "2020-10-19 12:00:00",
    });
    db.markTrackProcessed(t1.id, {
        originalKey: "originals/1.wav",
        streamKey: "stream/1.mp3",
        duration: 10,
        peaks: [0.1, 0.5],
        status: "approved",
        lufsConfirmed: 1,
    });

    const t2 = db.createTrack({
        userId: student.id,
        artistName: "Archive Student",
        title: "Recent Drone Piece",
        year: 2026,
        tags: ["Pure Tone"],
        createdAt: "2026-05-01 12:00:00",
    });
    db.markTrackProcessed(t2.id, {
        originalKey: "originals/2.wav",
        streamKey: "stream/2.mp3",
        duration: 12,
        peaks: [0.2, 0.8],
        status: "approved",
        lufsConfirmed: 1,
    });

    const tPending = db.createTrack({
        userId: student.id,
        artistName: "Archive Student",
        title: "Pending Track",
        year: 2026,
        tags: ["Acousmatic"],
    });
    db.markTrackProcessed(tPending.id, {
        originalKey: "originals/3.wav",
        streamKey: "stream/3.mp3",
        duration: 8,
        peaks: [0.1, 0.3],
        status: "pending",
        lufsConfirmed: 1,
    });

    const tProcessing = db.createTrack({
        userId: student.id,
        artistName: "Archive Student",
        title: "Still Processing",
        year: 2026,
        tags: ["Synthesis"],
    });

    // Pagination + facets
    const page1 = await fetch(`${baseUrl}/api/tracks?limit=1&offset=0`).then((r) => r.json());
    assert.equal(page1.tracks.length, 1);
    assert.equal(page1.tracks[0].id, t2.id);
    assert.equal(page1.total, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffset, 1);
    assert.deepEqual(page1.facets.years, [2026, 2020]);
    assert.deepEqual(page1.facets.tags, ["Pure Tone", "Soundscape"]);
    assert.deepEqual(page1.facets.tagCounts, { "Pure Tone": 1, Soundscape: 1 });
    assert.deepEqual(page1.facets.archiveTagCounts, { "Pure Tone": 1, Soundscape: 1 });

    const page2 = await fetch(`${baseUrl}/api/tracks?limit=1&offset=1`).then((r) => r.json());
    assert.equal(page2.tracks.length, 1);
    assert.equal(page2.tracks[0].id, t1.id);
    assert.equal(page2.hasMore, false);

    // Year filter
    const year2020 = await fetch(`${baseUrl}/api/tracks?years=2020`).then((r) => r.json());
    assert.equal(year2020.tracks.length, 1);
    assert.equal(year2020.tracks[0].id, t1.id);

    // Featuring an unprocessed track without stream_key is rejected
    const badFeatureRes = await fetch(`${baseUrl}/api/admin/tracks/${tProcessing.id}/featured`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ featured: true }),
    });
    assert.equal(badFeatureRes.status, 400);

    // Featuring a processed pending track automatically approves AND features it
    const autoApproveFeatureRes = await fetch(`${baseUrl}/api/admin/tracks/${tPending.id}/featured`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ featured: true }),
    });
    assert.equal(autoApproveFeatureRes.status, 200);
    const autoApproveData = await autoApproveFeatureRes.json();
    assert.equal(autoApproveData.autoApproved, true);
    assert.equal(autoApproveData.track.status, "approved");
    assert.equal(autoApproveData.track.featured, true);

    // Featuring an approved track succeeds and appears in featured feed with scoped facets
    const okFeatureRes = await fetch(`${baseUrl}/api/admin/tracks/${t1.id}/featured`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ featured: true }),
    });
    assert.equal(okFeatureRes.status, 200);
    const okFeatureData = await okFeatureRes.json();
    assert.equal(okFeatureData.autoApproved, false);
    assert.equal(okFeatureData.track.featured, true);

    const publicFeatured = await fetch(`${baseUrl}/api/tracks?featured=1`).then((r) => r.json());
    assert.equal(publicFeatured.tracks.length, 2);
    assert.equal(publicFeatured.facets.totalFeatured, 2);
    assert.equal(publicFeatured.facets.totalApproved, 3);
    assert.deepEqual(publicFeatured.facets.years, [2026, 2020]);
    assert.deepEqual(publicFeatured.facets.tags, ["Acousmatic", "Soundscape"]);
    assert.deepEqual(publicFeatured.facets.tagCounts, { Acousmatic: 1, Soundscape: 1 });
    assert.deepEqual(publicFeatured.facets.archiveTagCounts, { Acousmatic: 1, "Pure Tone": 1, Soundscape: 1 });

    const featuredFiltered = await fetch(`${baseUrl}/api/tracks?featured=1&years=2020`).then((r) => r.json());
    assert.equal(featuredFiltered.tracks.length, 1);
    assert.equal(featuredFiltered.tracks[0].id, t1.id);

    const adminFeatured = await fetch(`${baseUrl}/api/admin/tracks?status=featured`, {
        headers: { Cookie: adminCookie },
    }).then((r) => r.json());
    assert.equal(adminFeatured.counts.featured, 2);
    assert.equal(adminFeatured.tracks.length, 2);

    // Rejecting featured tracks clears featured flag
    await fetch(`${baseUrl}/api/admin/tracks/${tPending.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ note: "Needs revision" }),
    });
    const rejectRes = await fetch(`${baseUrl}/api/admin/tracks/${t1.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ note: "Needs revision" }),
    });
    assert.equal(rejectRes.status, 200);
    const afterReject = await fetch(`${baseUrl}/api/tracks?featured=1`).then((r) => r.json());
    assert.equal(afterReject.tracks.length, 0);

    // Admin PATCH /api/tracks/:id can toggle featured on (auto-approving ready track) and off
    const editFeatureOn = await fetch(`${baseUrl}/api/tracks/${tPending.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ title: "Edited & Featured", featured: true }),
    });
    assert.equal(editFeatureOn.status, 200);
    const editFeatureOnData = await editFeatureOn.json();
    assert.equal(editFeatureOnData.track.title, "Edited & Featured");
    assert.equal(editFeatureOnData.track.status, "approved");
    assert.equal(editFeatureOnData.track.featured, true);

    const editFeatureOff = await fetch(`${baseUrl}/api/tracks/${tPending.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ featured: false }),
    });
    assert.equal(editFeatureOff.status, 200);
    const editFeatureOffData = await editFeatureOff.json();
    assert.equal(editFeatureOffData.track.featured, false);

    // Non-admin PATCH /api/tracks/:id cannot toggle featured status
    const studentFeatureTry = await fetch(`${baseUrl}/api/tracks/${tPending.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: studentCookie },
        body: JSON.stringify({ featured: true }),
    });
    assert.equal(studentFeatureTry.status, 200);
    const studentFeatureTryData = await studentFeatureTry.json();
    assert.equal(studentFeatureTryData.track.featured, false);
});

test("bidirectional auto-matching between imported and OZU accounts and admin user merge", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-merge-test-"));
    const sessionSecret = "test-session-secret-0123456789abcdef";

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret,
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

    // 1. Auto-claim on OAuth login by email local-part
    const imported1 = db.ensureImportedUser({
        email: "ayse.yilmaz@imported.ozu.local",
        name: "Ayse Yilmaz",
    });
    const importedTrack1 = db.createTrack({
        userId: imported1.id,
        artistName: imported1.name,
        title: "Imported Study 1",
        year: 2025,
        tags: ["Soundscape"],
    });
    const claimed1 = db.upsertOAuthUser({
        googleSub: "sub-ayse-1",
        email: "ayse.yilmaz@ozu.edu.tr",
        name: "Ayşe Yılmaz",
        avatarUrl: "https://example.com/ayse.jpg",
        isAdmin: false,
    });
    assert.equal(claimed1.id, imported1.id);
    assert.equal(claimed1.email, "ayse.yilmaz@ozu.edu.tr");
    assert.equal(claimed1.google_sub, "sub-ayse-1");
    assert.equal(db.getTrackById(importedTrack1.id).user_id, imported1.id);
    assert.equal(db.listUsersWithStats().length, 1);

    // 2. Auto-claim on OAuth login by Turkish-folded full name when email differs slightly
    const imported2 = db.ensureImportedUser({
        email: "asli.yankaya@imported.ozu.local",
        name: "Asli Yankaya",
    });
    const claimed2 = db.upsertOAuthUser({
        googleSub: "sub-asli-2",
        email: "asli.yankaya1@ozu.edu.tr",
        name: "Aslı Yankaya",
        isAdmin: false,
    });
    assert.equal(claimed2.id, imported2.id);
    assert.equal(claimed2.email, "asli.yankaya1@ozu.edu.tr");
    assert.equal(claimed2.google_sub, "sub-asli-2");

    // 3. Ambiguous name does NOT auto-claim
    const ali1 = db.ensureImportedUser({ email: "ali.kaya.1@imported.ozu.local", name: "Ali Kaya" });
    const ali2 = db.ensureImportedUser({ email: "ali.kaya.2@imported.ozu.local", name: "Ali Kaya" });
    const newAli = db.upsertOAuthUser({
        googleSub: "sub-ali-3",
        email: "ali.kaya3@ozu.edu.tr",
        name: "Ali Kaya",
        isAdmin: false,
    });
    assert.notEqual(newAli.id, ali1.id);
    assert.notEqual(newAli.id, ali2.id);

    // 4. Reverse order: student logs in first, then ensureImportedUser reuses existing user
    const existingOzu = db.upsertOAuthUser({
        googleSub: "sub-deniz-4",
        email: "deniz.demir@ozu.edu.tr",
        name: "Deniz Demir",
        isAdmin: false,
    });
    const matchedOnImport = db.ensureImportedUser({
        email: "deniz.demir@imported.ozu.local",
        name: "Deniz Demir",
    });
    assert.equal(matchedOnImport.id, existingOzu.id);

    // 5. Admin merge endpoint & hasSignedIn flag
    const adminUser = db.upsertOAuthUser({
        googleSub: "sub-admin-merge",
        email: "instructor@ozyegin.edu.tr",
        name: "Instructor",
        isAdmin: true,
    });
    const adminCookie = `${SESSION_COOKIE}=${createSessionToken(adminUser, sessionSecret)}`;
    const studentCookie = `${SESSION_COOKIE}=${createSessionToken(claimed1, sessionSecret)}`;

    const manualPre = db.createManualUser({
        email: "manual.pre@ozu.edu.tr",
        name: "Manual Student",
        bio: "Bio from manual user",
        role: "student",
    });
    const manualTrack = db.createTrack({
        userId: manualPre.id,
        artistName: manualPre.name,
        title: "Manual Track",
        year: 2026,
        tags: ["Acousmatic"],
    });
    const targetGoogle = db.upsertOAuthUser({
        googleSub: "sub-target-5",
        email: "real.student@ozu.edu.tr",
        name: "Real Student",
        isAdmin: false,
    });

    // GET /api/admin/users exposes hasSignedIn accurately
    const usersListRes = await fetch(`${baseUrl}/api/admin/users`, {
        headers: { Cookie: adminCookie },
    });
    assert.equal(usersListRes.status, 200);
    const usersListData = await usersListRes.json();
    const rowManual = usersListData.users.find((u) => u.id === manualPre.id);
    const rowAliImported = usersListData.users.find((u) => u.id === ali1.id);
    const rowGoogle = usersListData.users.find((u) => u.id === targetGoogle.id);
    assert.equal(rowManual.isImported, false);
    assert.equal(rowManual.hasSignedIn, false);
    assert.equal(rowAliImported.isImported, true);
    assert.equal(rowAliImported.hasSignedIn, false);
    assert.equal(rowGoogle.isImported, false);
    assert.equal(rowGoogle.hasSignedIn, true);

    // Non-admin caller gets 403
    const nonAdminMerge = await fetch(`${baseUrl}/api/admin/users/${manualPre.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: studentCookie },
        body: JSON.stringify({ targetUserId: targetGoogle.id }),
    });
    assert.equal(nonAdminMerge.status, 403);

    // Self-merge rejected (400)
    const selfMerge = await fetch(`${baseUrl}/api/admin/users/${manualPre.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ targetUserId: manualPre.id }),
    });
    assert.equal(selfMerge.status, 400);

    // Merging active admin away rejected (400)
    const adminSelfSourceMerge = await fetch(`${baseUrl}/api/admin/users/${adminUser.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ targetUserId: targetGoogle.id }),
    });
    assert.equal(adminSelfSourceMerge.status, 400);

    // Merging a google_sub user into an unlinked/imported user rejected (400)
    const reverseMerge = await fetch(`${baseUrl}/api/admin/users/${targetGoogle.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ targetUserId: manualPre.id }),
    });
    assert.equal(reverseMerge.status, 400);

    // Successful merge moves tracks, syncs artist_name, copies missing bio, and deletes source
    const okMerge = await fetch(`${baseUrl}/api/admin/users/${manualPre.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ targetUserId: targetGoogle.id }),
    });
    assert.equal(okMerge.status, 200);
    const mergeData = await okMerge.json();
    assert.equal(mergeData.movedTracks, 1);
    assert.equal(mergeData.deletedUserId, manualPre.id);
    assert.equal(mergeData.user.id, targetGoogle.id);
    assert.equal(mergeData.user.bio, "Bio from manual user");
    assert.equal(db.getUserById(manualPre.id), undefined);
    const movedTrackRow = db.getTrackById(manualTrack.id);
    assert.equal(movedTrackRow.user_id, targetGoogle.id);
    assert.equal(movedTrackRow.artist_name, "Real Student");
});

test("video workflow: upload quiet MP4, transcode 1080p stream + poster, warn-only LUFS, stream 206, filter APIs", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-video-test-"));
    const mp4Path = path.join(tmpDir, "sci-fi-sound-design.mp4");
    createTestMp4(mp4Path, "-21dB");
    const mp4Buffer = await fsp.readFile(mp4Path);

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

    const stuLogin = await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "video.student@ozu.edu.tr", name: "Video Designer", role: "student" }),
    });
    assert.equal(stuLogin.res.status, 200);

    const admLogin = await admin.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "instructor@ozyegin.edu.tr", name: "Alp Tuğan", role: "admin" }),
    });
    assert.equal(admLogin.res.status, 200);

    const form = new FormData();
    form.set("title", "Sci-Fi Airlock Foley");
    form.set("year", "2026");
    form.set("mediaType", "video");
    form.set("tags", JSON.stringify(["Sci-Fi", "Foley"]));
    form.set("description", "Picture lock foley mix.");
    form.set("media", new File([mp4Buffer], "sci-fi-sound-design.mp4", { type: "video/mp4" }));

    const uploadRes = await student.json("/api/tracks", {
        method: "POST",
        body: form,
    });
    assert.equal(uploadRes.res.status, 202);
    const createdTrack = uploadRes.data.track;
    assert.equal(createdTrack.mediaType, "video");

    // Wait for FFmpeg transcode, poster extraction, LUFS, and spectrogram generation
    const processed = await pollUntil(async () => {
        const mine = await student.json("/api/tracks/mine");
        const found = mine.data?.tracks?.find((tr) => tr.id === createdTrack.id);
        if (found && found.status !== "processing") return found;
        return null;
    });

    assert.equal(processed.status, "pending");
    assert.equal(processed.mediaType, "video");
    assert.ok(processed.lufs < -18, `Expected quiet video audio (< -18 LUFS), got ${processed.lufs}`);
    assert.equal(processed.lufsConfirmed, true);
    assert.ok(processed.coverUrl, "Expected extracted poster coverUrl");

    // Unapproved video blocked from anon on GET /api/tracks/:id
    const pendingAnon = await anon.json(`/api/tracks/${createdTrack.id}`);
    assert.equal(pendingAnon.res.status, 403);

    // Owner and admin can inspect pending video via GET /api/tracks/:id
    const pendingOwner = await student.json(`/api/tracks/${createdTrack.id}`);
    assert.equal(pendingOwner.res.status, 200);
    assert.equal(pendingOwner.data.track.id, createdTrack.id);

    // Admin filters queue by mediaType=video vs audio
    const adminVideoQueue = await admin.json("/api/admin/tracks?status=pending&mediaType=video");
    assert.equal(adminVideoQueue.res.status, 200);
    const adminTrack = adminVideoQueue.data.tracks.find((tr) => tr.id === createdTrack.id);
    assert.ok(adminTrack, "Expected video track in admin video queue");
    assert.equal(adminTrack.hasOriginal, false);

    const adminAudioQueue = await admin.json("/api/admin/tracks?status=pending&mediaType=audio");
    assert.equal(adminAudioQueue.res.status, 200);
    assert.equal(adminAudioQueue.data.tracks.some((tr) => tr.id === createdTrack.id), false);

    // Approve and verify public APIs, Range MP4 streaming, poster image, and spectrogram PNG
    const approveRes = await admin.json(`/api/admin/tracks/${createdTrack.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
    });
    assert.equal(approveRes.res.status, 200);

    const publicDetail = await anon.json(`/api/tracks/${createdTrack.id}`);
    assert.equal(publicDetail.res.status, 200);
    assert.equal(publicDetail.data.track.mediaType, "video");

    const publicVideos = await anon.json("/api/tracks?mediaType=video");
    assert.equal(publicVideos.res.status, 200);
    assert.ok(publicVideos.data.tracks.some((tr) => tr.id === createdTrack.id));

    const publicAudio = await anon.json("/api/tracks?mediaType=audio");
    assert.equal(publicAudio.res.status, 200);
    assert.equal(publicAudio.data.tracks.some((tr) => tr.id === createdTrack.id), false);

    const streamRes = await anon.fetch(processed.streamUrl, {
        headers: { Range: "bytes=0-1023" },
    });
    assert.equal(streamRes.status, 206);
    assert.match(streamRes.headers.get("content-type") || "", /video\/mp4/);
    const chunk = await streamRes.arrayBuffer();
    assert.ok(chunk.byteLength > 0);

    const posterRes = await anon.fetch(processed.coverUrl);
    assert.equal(posterRes.status, 200);
    assert.match(posterRes.headers.get("content-type") || "", /image\/jpeg/);

    const specRes = await anon.fetch(`/api/tracks/${createdTrack.id}/spectrogram`);
    assert.equal(specRes.status, 200);
    assert.match(specRes.headers.get("content-type") || "", /image\/jpeg/);
});

test("admin can attribute uploaded videos to existing or new students and reassign via PATCH; students cannot spoof author", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-author-test-"));
    const mp4Path = path.join(tmpDir, "student-scene.mp4");
    createTestMp4(mp4Path, "-16dB");
    const mp4Buffer = await fsp.readFile(mp4Path);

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

    const student = new CookieClient(baseUrl);
    const admin = new CookieClient(baseUrl);

    const stuLogin = await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "deniz.demir@ozu.edu.tr", name: "Deniz Demir", role: "student" }),
    });
    assert.equal(stuLogin.res.status, 200);
    const studentUser = stuLogin.data.user;

    const admLogin = await admin.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "instructor@ozyegin.edu.tr", name: "Alp Tuğan", role: "admin" }),
    });
    assert.equal(admLogin.res.status, 200);
    const adminUser = admLogin.data.user;

    // 1. Admin uploads a video typing a new student name ("Ege Kaya")
    const formNewStudent = new FormData();
    formNewStudent.set("mediaType", "video");
    formNewStudent.set("title", "Documentary Cut 01");
    formNewStudent.set("year", "2026");
    formNewStudent.set("tags", JSON.stringify(["Documentary", "Voice-Over"]));
    formNewStudent.set("artist", "Ege Kaya");
    formNewStudent.set("publishImmediately", "true");
    formNewStudent.set("media", new File([mp4Buffer], "ege.mp4", { type: "video/mp4" }));

    const uploadNewRes = await admin.json("/api/tracks", { method: "POST", body: formNewStudent });
    assert.equal(uploadNewRes.res.status, 202);
    const trackNew = uploadNewRes.data.track;
    assert.equal(trackNew.artist, "Ege Kaya");
    assert.notEqual(trackNew.userId, adminUser.id);

    await pollUntil(async () => {
        const res = await admin.json(`/api/tracks/${trackNew.id}`);
        return res.data?.track?.status !== "processing" ? res.data.track : null;
    });

    // 2. Admin uploads a video selecting an existing student by artistUserId
    const formExistingStudent = new FormData();
    formExistingStudent.set("mediaType", "video");
    formExistingStudent.set("title", "Cartoon Foley Pass");
    formExistingStudent.set("year", "2026");
    formExistingStudent.set("tags", JSON.stringify(["Cartoon", "Foley"]));
    formExistingStudent.set("artist", studentUser.name);
    formExistingStudent.set("artistUserId", String(studentUser.id));
    formExistingStudent.set("media", new File([mp4Buffer], "deniz.mp4", { type: "video/mp4" }));

    const uploadExistingRes = await admin.json("/api/tracks", { method: "POST", body: formExistingStudent });
    assert.equal(uploadExistingRes.res.status, 202);
    const trackExisting = uploadExistingRes.data.track;
    assert.equal(trackExisting.userId, studentUser.id);
    assert.equal(trackExisting.artist, "Deniz Demir");

    await pollUntil(async () => {
        const res = await admin.json(`/api/tracks/${trackExisting.id}`);
        return res.data?.track?.status !== "processing" ? res.data.track : null;
    });

    // 3. Admin reassigns an existing track to a different student via PATCH
    const patchRes = await admin.json(`/api/tracks/${trackNew.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            title: "Documentary Cut 01",
            artist: studentUser.name,
            artistUserId: studentUser.id,
        }),
    });
    assert.equal(patchRes.res.status, 200);
    assert.equal(patchRes.data.track.userId, studentUser.id);
    assert.equal(patchRes.data.track.artist, "Deniz Demir");

    // 4. Non-admin student passing artist/artistUserId is ignored and stays bound to studentUser
    const spoofForm = new FormData();
    spoofForm.set("mediaType", "video");
    spoofForm.set("title", "Student Genuine Upload");
    spoofForm.set("year", "2026");
    spoofForm.set("tags", JSON.stringify(["Animation"]));
    spoofForm.set("artist", "Alp Tuğan");
    spoofForm.set("artistUserId", String(adminUser.id));
    spoofForm.set("media", new File([mp4Buffer], "spoof.mp4", { type: "video/mp4" }));

    const spoofRes = await student.json("/api/tracks", { method: "POST", body: spoofForm });
    assert.equal(spoofRes.res.status, 202);
    assert.equal(spoofRes.data.track.userId, studentUser.id);
    assert.equal(spoofRes.data.track.artist, "Deniz Demir");

    await pollUntil(async () => {
        const res = await student.json(`/api/tracks/${spoofRes.data.track.id}`);
        return res.data?.track?.status !== "processing" ? res.data.track : null;
    });
});

test("PNG covers and avatars are resized & converted to JPEG, and black-intro videos grab middle poster frame", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-sonic-img-poster-test-"));

    // Create oversized RGBA PNG cover (1600x900) and avatar (1000x1000)
    const coverPngPath = path.join(tmpDir, "cover-large.png");
    const avatarPngPath = path.join(tmpDir, "avatar-large.png");
    for (const [outPath, dims] of [
        [coverPngPath, "1600x900"],
        [avatarPngPath, "1000x1000"],
    ]) {
        const r = spawnSync(
            "ffmpeg",
            ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=crimson@0.6:s=${dims}:d=1,format=rgba`, "-frames:v", "1", outPath],
            { encoding: "utf8" },
        );
        assert.equal(r.status, 0, r.stderr);
    }

    // Create a 6s MP4 with a 2.5s pure-black intro followed by a colorful middle section
    const blackIntroMp4 = path.join(tmpDir, "black-intro.mp4");
    const vidGen = spawnSync(
        "ffmpeg",
        [
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=320x180:d=2.5",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=3.5:size=320x180:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=6:sample_rate=48000",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=-16dB[a]",
            "-map",
            "[v]",
            "-map",
            "[a]",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            blackIntroMp4,
        ],
        { encoding: "utf8" },
    );
    assert.equal(vidGen.status, 0, vidGen.stderr);

    const wavPath = path.join(tmpDir, "tone.wav");
    createTestWav(wavPath);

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

    const student = new CookieClient(baseUrl);
    const stuLogin = await student.json("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "poster.student@ozu.edu.tr", name: "Poster Tester", role: "student" }),
    });
    assert.equal(stuLogin.res.status, 200);
    const userId = stuLogin.data.user.id;

    // 1. PNG avatar upload -> resized <= 512x512 JPEG
    const avatarForm = new FormData();
    avatarForm.set("name", "Poster Tester");
    avatarForm.set("avatar", new File([await fsp.readFile(avatarPngPath)], "avatar.png", { type: "image/png" }));
    const avatarPatch = await student.json("/api/users/me", { method: "PATCH", body: avatarForm });
    assert.equal(avatarPatch.res.status, 200);

    const avatarGet = await student.fetch(`/api/users/${userId}/avatar`);
    assert.equal(avatarGet.status, 200);
    assert.equal(avatarGet.headers.get("content-type"), "image/jpeg");
    const avatarBuf = Buffer.from(await avatarGet.arrayBuffer());
    assert.deepEqual(avatarBuf.subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
    const avatarCheckFile = path.join(tmpDir, "downloaded-avatar.jpg");
    await fsp.writeFile(avatarCheckFile, avatarBuf);
    const avatarProbe = JSON.parse(
        spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", avatarCheckFile], {
            encoding: "utf8",
        }).stdout,
    );
    assert.equal(avatarProbe.streams[0].width, 512);
    assert.equal(avatarProbe.streams[0].height, 512);

    // 2. PNG cover upload -> resized <= 1200 JPEG
    const audioForm = new FormData();
    audioForm.set("title", "Compressed Cover Track");
    audioForm.set("year", "2026");
    audioForm.set("tags", JSON.stringify(["Soundscape"]));
    audioForm.set("media", new File([await fsp.readFile(wavPath)], "tone.wav", { type: "audio/wav" }));
    audioForm.set("cover", new File([await fsp.readFile(coverPngPath)], "cover.png", { type: "image/png" }));
    const audioUp = await student.json("/api/tracks", { method: "POST", body: audioForm });
    assert.equal(audioUp.res.status, 202);
    const audioProcessed = await pollUntil(async () => {
        const res = await student.json(`/api/tracks/${audioUp.data.track.id}`);
        return res.data?.track?.status !== "processing" ? res.data.track : null;
    });

    const coverGet = await student.fetch(audioProcessed.coverUrl);
    assert.equal(coverGet.status, 200);
    assert.equal(coverGet.headers.get("content-type"), "image/jpeg");
    const coverBuf = Buffer.from(await coverGet.arrayBuffer());
    assert.deepEqual(coverBuf.subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
    const coverCheckFile = path.join(tmpDir, "downloaded-cover.jpg");
    await fsp.writeFile(coverCheckFile, coverBuf);
    const coverProbe = JSON.parse(
        spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", coverCheckFile], {
            encoding: "utf8",
        }).stdout,
    );
    assert.equal(coverProbe.streams[0].width, 1200);
    assert.equal(coverProbe.streams[0].height, 675);

    // 3. Video with black intro -> poster fallback grabs non-black middle frame
    const vidForm = new FormData();
    vidForm.set("mediaType", "video");
    vidForm.set("title", "Fade-in Sound Film");
    vidForm.set("year", "2026");
    vidForm.set("tags", JSON.stringify(["Sci-Fi"]));
    vidForm.set("media", new File([await fsp.readFile(blackIntroMp4)], "fade-in.mp4", { type: "video/mp4" }));
    const vidUp = await student.json("/api/tracks", { method: "POST", body: vidForm });
    assert.equal(vidUp.res.status, 202);
    const vidProcessed = await pollUntil(async () => {
        const res = await student.json(`/api/tracks/${vidUp.data.track.id}`);
        return res.data?.track?.status !== "processing" ? res.data.track : null;
    });

    const posterGet = await student.fetch(vidProcessed.coverUrl);
    assert.equal(posterGet.status, 200);
    assert.equal(posterGet.headers.get("content-type"), "image/jpeg");
    const posterCheckFile = path.join(tmpDir, "downloaded-poster.jpg");
    await fsp.writeFile(posterCheckFile, Buffer.from(await posterGet.arrayBuffer()));
    const posterStats = await inspectFrameStats(posterCheckFile);
    assert.equal(posterStats.isBlankOrBlack, false, `Expected non-black middle frame, got ${JSON.stringify(posterStats)}`);
});
