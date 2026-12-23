import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionToken, SESSION_COOKIE } from "../src/auth.js";
import { createApp } from "../src/index.js";

test("kiosk playlists: CRUD, mixed audio+video ordering, editor permissions, draft visibility, auto-skip unapproved", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-playlists-test-"));
    const sessionSecret = "test-session-secret-0123456789abcdef";

    const { app, db } = await createApp({
        nodeEnv: "test",
        dataDir: path.join(tmpDir, "data"),
        dbPath: path.join(tmpDir, "data", "archive.db"),
        storageDriver: "local",
        sessionSecret,
        frontendDistDir: path.join(tmpDir, "nonexistent-dist"),
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        db.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const admin = db.upsertOAuthUser({ email: "admin@ozyegin.edu.tr", name: "Admin", isAdmin: true });
    const editor = db.upsertOAuthUser({ email: "editor@ozu.edu.tr", name: "Assigned Editor" });
    const outsider = db.upsertOAuthUser({ email: "outsider@ozu.edu.tr", name: "Outsider Student" });

    const cookieFor = (u) => `${SESSION_COOKIE}=${createSessionToken(u, sessionSecret)}`;
    const reqJson = async (urlPath, { method = "GET", user = null, body = null } = {}) => {
        const headers = { Accept: "application/json" };
        if (user) headers.Cookie = cookieFor(user);
        if (body !== null) headers["Content-Type"] = "application/json";
        const res = await fetch(`${baseUrl}${urlPath}`, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => null);
        return { res, data };
    };

    const audioTrack = db.createTrack({ userId: editor.id, artistName: editor.name, title: "Rain Study", year: 2026 });
    db.setTrackCover(audioTrack.id, "covers/1.jpg");
    db.markTrackProcessed(audioTrack.id, {
        originalKey: "originals/1.wav",
        streamKey: "stream/1.mp3",
        duration: 60,
        peaks: [0.5],
        status: "approved",
        lufsConfirmed: 1,
        mediaType: "audio",
    });

    const videoTrack = db.createTrack({ userId: outsider.id, artistName: outsider.name, title: "Foley Reel", year: 2026, mediaType: "video" });
    db.setTrackCover(videoTrack.id, "covers/2.jpg");
    db.markTrackProcessed(videoTrack.id, {
        originalKey: null,
        streamKey: "stream/2.mp4",
        duration: 45,
        peaks: [0.4],
        status: "approved",
        lufsConfirmed: 1,
        mediaType: "video",
    });

    const pendingTrack = db.createTrack({ userId: outsider.id, artistName: outsider.name, title: "Draft Piece" });
    db.markTrackProcessed(pendingTrack.id, {
        originalKey: "originals/3.wav",
        streamKey: "stream/3.mp3",
        duration: 30,
        peaks: [0.3],
        status: "pending",
        lufsConfirmed: 1,
        mediaType: "audio",
    });

    // Non-admin cannot create playlists
    const forbiddenCreate = await reqJson("/api/playlists", {
        method: "POST",
        user: editor,
        body: { title: "Unauthorized" },
    });
    assert.equal(forbiddenCreate.res.status, 403);

    // Reject adding pending tracks
    const rejectPending = await reqJson("/api/playlists", {
        method: "POST",
        user: admin,
        body: { title: "Bad List", trackIds: [audioTrack.id, pendingTrack.id] },
    });
    assert.equal(rejectPending.res.status, 400);

    // Admin creates a published mixed playlist and assigns `editor`
    const created = await reqJson("/api/playlists", {
        method: "POST",
        user: admin,
        body: {
            title: "Exhibition Loop",
            description: "Mixed audio and video showcase",
            isPublic: true,
            preloadGapSec: 5,
            trackIds: [videoTrack.id, audioTrack.id],
            editorIds: [editor.id],
        },
    });
    assert.equal(created.res.status, 201);
    const playlistId = created.data.playlist.id;
    assert.equal(created.data.playlist.audioCount, 1);
    assert.equal(created.data.playlist.videoCount, 1);
    assert.equal(created.data.playlist.totalDuration, 105);
    assert.deepEqual(
        created.data.playlist.tracks.map((tr) => tr.id),
        [videoTrack.id, audioTrack.id],
    );

    // Public list exposes summary without editors list
    const publicList = await reqJson("/api/playlists");
    assert.equal(publicList.res.status, 200);
    assert.equal(publicList.data.playlists.length, 1);
    assert.equal(publicList.data.playlists[0].editors, undefined);

    // Public detail hides editors & preserves exact order
    const publicDetail = await reqJson(`/api/playlists/${playlistId}`);
    assert.equal(publicDetail.res.status, 200);
    assert.equal(publicDetail.data.playlist.canEdit, false);
    assert.equal(publicDetail.data.playlist.editors, undefined);
    assert.deepEqual(
        publicDetail.data.playlist.tracks.map((tr) => tr.id),
        [videoTrack.id, audioTrack.id],
    );

    // Outsider cannot manage or edit
    const outsiderManage = await reqJson("/api/playlists/manage", { user: outsider });
    assert.equal(outsiderManage.data.playlists.length, 0);
    const outsiderPatch = await reqJson(`/api/playlists/${playlistId}`, {
        method: "PATCH",
        user: outsider,
        body: { title: "Hijacked" },
    });
    assert.equal(outsiderPatch.res.status, 403);

    // Assigned editor can see and reorder tracks, update title/gap, and toggle draft
    const editorManage = await reqJson("/api/playlists/manage", { user: editor });
    assert.equal(editorManage.data.playlists.length, 1);
    assert.equal(editorManage.data.playlists[0].id, playlistId);

    const editorCannotChangeEditors = await reqJson(`/api/playlists/${playlistId}`, {
        method: "PATCH",
        user: editor,
        body: { editorIds: [outsider.id] },
    });
    assert.equal(editorCannotChangeEditors.res.status, 403);

    const editorUpdate = await reqJson(`/api/playlists/${playlistId}`, {
        method: "PATCH",
        user: editor,
        body: {
            title: "Updated Loop",
            preloadGapSec: 3,
            isPublic: false,
            trackIds: [audioTrack.id, videoTrack.id],
        },
    });
    assert.equal(editorUpdate.res.status, 200);
    assert.equal(editorUpdate.data.playlist.title, "Updated Loop");
    assert.equal(editorUpdate.data.playlist.preloadGapSec, 3);
    assert.deepEqual(
        editorUpdate.data.playlist.tracks.map((tr) => tr.id),
        [audioTrack.id, videoTrack.id],
    );

    // Draft playlist hidden publicly, visible to editor & admin
    assert.equal((await reqJson("/api/playlists")).data.playlists.length, 0);
    assert.equal((await reqJson(`/api/playlists/${playlistId}`)).res.status, 404);
    assert.equal((await reqJson(`/api/playlists/${playlistId}`, { user: editor })).res.status, 200);
    assert.equal((await reqJson(`/api/playlists/${playlistId}`, { user: admin })).res.status, 200);

    // Rejecting/unapproving a track skips it automatically in playlist playback response
    db.rejectTrack(videoTrack.id, "Needs edit");
    const afterReject = await reqJson(`/api/playlists/${playlistId}`, { user: admin });
    assert.deepEqual(
        afterReject.data.playlist.tracks.map((tr) => tr.id),
        [audioTrack.id],
    );

    // Editor cannot delete; admin can delete (tracks remain intact)
    assert.equal((await reqJson(`/api/playlists/${playlistId}`, { method: "DELETE", user: editor })).res.status, 403);
    assert.equal((await reqJson(`/api/playlists/${playlistId}`, { method: "DELETE", user: admin })).res.status, 200);
    assert.ok(db.getTrackById(audioTrack.id));
    assert.ok(db.getTrackById(videoTrack.id));
});
