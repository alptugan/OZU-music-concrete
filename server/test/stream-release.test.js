import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createSessionToken, SESSION_COOKIE } from "../src/auth.js";
import { createApp } from "../src/index.js";

// A visitor who skips or leaves mid-download must not keep the storage stream open:
// with S3 storage each one holds a connection, and 50 of them freeze the site.
test("storage streams are released when the visitor disconnects", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-stream-test-"));
    const sessionSecret = "test-session-secret-0123456789abcdef";
    const { app, config, db, storage } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret,
        frontendDistDir: path.join(tmpDir, "nonexistent-dist"),
    });

    assert.equal(config.maxUploadMb, 250);
    assert.equal(config.maxDirectVideoUploadMb, 250);
    assert.equal(config.maxVideoImportMb, 250);

    const admin = db.upsertOAuthUser({ email: "admin@ozyegin.edu.tr", name: "Admin", isAdmin: true });
    const adminCookie = `${SESSION_COOKIE}=${createSessionToken(admin, sessionSecret)}`;
    const user = db.upsertOAuthUser({ email: "student@ozu.edu.tr", name: "Student" });
    db.updateUserProfile(user.id, { name: "Student", bio: "", avatarKey: "avatars/a.jpg" });
    const track = db.createTrack({ userId: user.id, artistName: "Student", title: "Test" });
    db.setTrackCover(track.id, "covers/c.jpg");
    db.markTrackProcessed(track.id, {
        originalKey: "originals/o.wav",
        streamKey: "stream/s.mp3",
        duration: 1,
        peaks: [],
        status: "approved",
        lufsConfirmed: 1,
        mediaType: "audio",
    });

    // Storage stub: sends one chunk and then stalls, like a slow or large download
    let source;
    storage.getStream = async () => {
        source = new Readable({ read() {} });
        source.push(Buffer.alloc(1024));
        return { statusCode: 200, stream: source, contentType: "application/octet-stream", contentLength: 1 << 20 };
    };

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        db.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    const routes = [
        { path: `/api/tracks/${track.id}/stream` },
        { path: `/api/tracks/${track.id}/cover` },
        { path: `/api/tracks/${track.id}/spectrogram` },
        { path: `/api/users/${user.id}/avatar` },
        { path: `/api/admin/tracks/${track.id}/original`, headers: { Cookie: adminCookie } },
    ];

    for (const route of routes) {
        await t.test(route.path, async () => {
            source = undefined;
            await new Promise((resolve, reject) => {
                const req = http.get(`${base}${route.path}`, { headers: route.headers }, (res) => {
                    assert.equal(res.statusCode, 200);
                    res.once("data", () => {
                        req.destroy();
                        resolve();
                    });
                });
                req.on("error", reject);
            });
            await sleep(100);
            assert.equal(source.destroyed, true, "storage stream was left open");
        });
    }
});
