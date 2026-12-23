import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionToken, SESSION_COOKIE } from "../src/auth.js";
import { createDb } from "../src/db.js";
import {
    cleanTrackTitle,
    extractArtistFromFilename,
    extractCourseCodes,
    extractGDriveFolderId,
    getSupportedMediaType,
    isHiddenOrSystemEntry,
    isSupportedAudioFilename,
    isSupportedVideoFilename,
    parseDriveDate,
    scanGDriveFolder,
    slugifyArtist,
    trimStudentFolderName,
} from "../src/gdriveFolder.js";
import { createApp } from "../src/index.js";
import { generatePseudoTitle } from "../../frontend/src/pseudoTitle.js";
import { buildRouteHash, parseRouteHash } from "../../frontend/src/router.js";

test("gdriveFolder helpers: URL validation, Moodle name trimming, hidden filter, dates, titles", () => {
    assert.equal(
        extractGDriveFolderId("https://drive.google.com/drive/folders/1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT?usp=sharing"),
        "1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT",
    );
    assert.equal(
        extractGDriveFolderId("https://drive.google.com/drive/u/0/folders/1P6n3H5vhGoUv2ha8U_1uvGVaYrwTMHZy"),
        "1P6n3H5vhGoUv2ha8U_1uvGVaYrwTMHZy",
    );
    assert.equal(
        extractGDriveFolderId("1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT"),
        "1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT",
    );
    assert.equal(extractGDriveFolderId("https://evil.example.com/drive/folders/1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT"), null);

    assert.equal(trimStudentFolderName("Asli Yankaya_24750_assignsubmission_file_"), "Asli Yankaya");
    assert.equal(trimStudentFolderName("Meliks\u0327ah Oksuz_24738_assignsubmission_file_"), "Melikşah Oksuz");
    assert.equal(slugifyArtist("Yığıtcan Tümri"), "yigitcan.tumri");

    assert.equal(isHiddenOrSystemEntry("._asliyankaya-week2-COD323.mp3"), true);
    assert.equal(isHiddenOrSystemEntry(".DS_Store"), true);
    assert.equal(isHiddenOrSystemEntry("._.DS_Store"), true);
    assert.equal(isHiddenOrSystemEntry("__MACOSX"), true);
    assert.equal(isHiddenOrSystemEntry("asliyankaya-week2-COD323.mp3"), false);

    assert.equal(isSupportedAudioFilename("asliyankaya-week2-COD323.mp3"), true);
    assert.equal(isSupportedAudioFilename("cod 323 assgn2.wav"), true);
    assert.equal(isSupportedAudioFilename("readme.pdf"), false);
    assert.equal(isSupportedVideoFilename("scene_foley.mp4"), true);
    assert.equal(isSupportedVideoFilename("Animation.MOV"), true);
    assert.equal(isSupportedVideoFilename("cut.mkv"), true);
    assert.equal(isSupportedVideoFilename("asliyankaya-week2-COD323.mp3"), false);
    assert.equal(getSupportedMediaType("asliyankaya-week2-COD323.mp3"), "audio");
    assert.equal(getSupportedMediaType("scene_foley.mp4"), "video");
    assert.equal(getSupportedMediaType("readme.pdf"), null);

    assert.deepEqual(parseDriveDate("10/19/20"), {
        year: 2020,
        isoDate: "2020-10-19",
        sqlDateTime: "2020-10-19 12:00:00",
    });
    assert.deepEqual(parseDriveDate("5/1/22"), {
        year: 2022,
        isoDate: "2022-05-01",
        sqlDateTime: "2022-05-01 12:00:00",
    });
    assert.deepEqual(parseDriveDate("Oct 19", new Date(Date.UTC(2024, 9, 25))), {
        year: 2024,
        isoDate: "2024-10-19",
        sqlDateTime: "2024-10-19 12:00:00",
    });

    assert.deepEqual(extractCourseCodes("assignment_week2_VA335_sound_COD_323"), ["VA 335", "COD 323"]);

    assert.equal(
        cleanTrackTitle("asliyankaya-week2-COD323.mp3", {
            artistName: "Asli Yankaya",
            rootFolderTitle: "COD 323.A-Assignments-25978",
        }),
        "Week2 COD 323",
    );
    assert.equal(
        cleanTrackTitle("deryaguc.mp3", {
            artistName: "Derya Guc",
            rootFolderTitle: "COD 323.A-Assignments-25978",
        }),
        "COD 323 Assignments",
    );
    assert.equal(
        cleanTrackTitle("Meliks\u0327ahO\u0308ksu\u0308z_S011806.mp3".normalize("NFC"), {
            artistName: "Meliksah Oksuz",
            rootFolderTitle: "COD 323.A-Assignments-25978",
        }),
        "COD 323 Assignments",
    );
    assert.equal(
        cleanTrackTitle("assignment_week(2)_COD323_Fundamentals_of_Audio_Texture-Burcu_Arslan.mp3", {
            artistName: "Burcu Arslan",
            rootFolderTitle: "COD 323.A-Assignments-25978",
        }),
        "Assignment Week 2 COD 323 Fundamentals Of Audio Texture",
    );
    assert.equal(
        cleanTrackTitle("assignment_week2_VA335_sound_Yarkin_Berk_Yasar.mp3", {
            artistName: "Yarkin Berk Yasar",
            rootFolderTitle: "COD 323.A-Assignments-25978",
        }),
        "Assignment Week2 VA 335 Sound",
    );
});

test("scanGDriveFolder traverses nested student folders, discards hidden files, and uses exact file dates", async () => {
    const htmlByFolder = {
        "rootFolderId123": `
            <title>COD 323.A-Assignments-25978</title>
            <div id="entry-studentA11111"><a href="https://drive.google.com/drive/folders/studentA11111"></a><div class="flip-entry-title">Asli Yankaya_24750_assignsubmission_file_</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
            <div id="entry-studentB22222"><a href="https://drive.google.com/drive/folders/studentB22222"></a><div class="flip-entry-title">Deniz Sema Mergen_24743_assignsubmission_file_</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
        `,
        studentA11111: `
            <title>Asli Yankaya_24750_assignsubmission_file_</title>
            <div id="entry-hiddenFile1"><a href="https://drive.google.com/file/d/hiddenFile1/view"></a><div class="flip-entry-title">._asliyankaya-week2-COD323.mp3</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
            <div id="entry-audioFile1"><a href="https://drive.google.com/file/d/audioFile1/view"></a><div class="flip-entry-title">asliyankaya-week2-COD323.mp3</div><div class="flip-entry-last-modified"><div>10/19/20</div></div></div>
        `,
        studentB22222: `
            <title>Deniz Sema Mergen_24743_assignsubmission_file_</title>
            <div id="entry-subFolderC"><a href="https://drive.google.com/drive/folders/subFolderC"></a><div class="flip-entry-title">denizmergen</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
            <div id="entry-dsStore"><a href="https://drive.google.com/file/d/dsStore/view"></a><div class="flip-entry-title">.DS_Store</div><div class="flip-entry-last-modified"><div>10/20/20</div></div></div>
            <div id="entry-dotSub"><a href="https://drive.google.com/file/d/dotSub/view"></a><div class="flip-entry-title">._denizmergen</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
        `,
        subFolderC: `
            <title>denizmergen</title>
            <div id="entry-audioFile2"><a href="https://drive.google.com/file/d/audioFile2/view"></a><div class="flip-entry-title">denizmergen_cod323_2020_week2.mp3</div><div class="flip-entry-last-modified"><div>10/18/20</div></div></div>
            <div id="entry-pdfDoc"><a href="https://drive.google.com/file/d/pdfDoc/view"></a><div class="flip-entry-title">notes.pdf</div><div class="flip-entry-last-modified"><div>10/18/20</div></div></div>
        `,
    };

    const mockFetch = async (url) => {
        const id = new URL(url).searchParams.get("id");
        const html = htmlByFolder[id];
        if (!html) {
            return { ok: false, status: 404, text: async () => "Not Found" };
        }
        return { ok: true, status: 200, text: async () => html };
    };

    const result = await scanGDriveFolder("rootFolderId123", {
        defaultTags: ["Soundscape"],
        autoCourseTags: true,
        fetchImpl: mockFetch,
    });

    assert.equal(result.folderTitle, "COD 323.A-Assignments-25978");
    assert.equal(result.items.length, 2);
    assert.equal(result.skipped.length, 4);

    assert.equal(result.items[0].artistName, "Asli Yankaya");
    assert.equal(result.items[0].year, 2020);
    assert.equal(result.items[0].createdAt, "2020-10-19 12:00:00");
    assert.deepEqual(result.items[0].tags, ["Soundscape", "COD 323"]);

    assert.equal(result.items[1].artistName, "Deniz Sema Mergen");
    assert.equal(result.items[1].title, "COD 323 2020 Week2");
    assert.equal(result.items[1].year, 2020);
    assert.equal(result.items[1].createdAt, "2020-10-18 12:00:00");
    assert.deepEqual(result.items[1].tags, ["Soundscape", "COD 323"]);

    await assert.rejects(
        () =>
            scanGDriveFolder("privateFolderId99", {
                fetchImpl: async () => ({
                    ok: true,
                    status: 200,
                    text: async () => `<title>Google Drive: Sign-in</title><a href="https://accounts.google.com/ServiceLogin">Sign in</a>`,
                }),
            }),
        /not publicly accessible/i,
    );
});

test("extractArtistFromFilename & flat-folder scanGDriveFolder extract all student names accurately", async () => {
    const cases = [
        ["asliyaren-cod323_1.mp3", "Asliyaren"],
        ["Asmaa.Hussein.Assignment3.wav", "Asmaa Hussein"],
        ["Assignment3_ElvanTuranli.wav", "Elvan Turanli"],
        ["Assignment3_ZeynepGeniş.wav", "Zeynep Geniş"],
        ["Boran Ekin Doğan - COD 323 - Assignment 3.mp3", "Boran Ekin Doğan"],
        ["can berk aksay week3.wav", "Can Berk Aksay"],
        ["Cansu Akverdi_Sound Design_01.wav", "Cansu Akverdi"],
        ["Doğa Arslan Ghosts Singing.mp3", "Doğa Arslan"],
        ["Emre.Tunali.mp3", "Emre Tunali"],
        ["Onur Alp Solak-Assignment 3.mp3", "Onur Alp Solak"],
        ["SaraHouraniah_SoundDesign_ASSIGNMENT3.wav", "Sara Houraniah"],
        ["SelcukKeremFandakli.COD323.Assignment3.mp3", "Selcuk Kerem Fandakli"],
        ["selin_guclu.mp3", "Selin Guclu"],
        ["senanur_sisman_assg3.mp3", "Senanur Sisman"],
        ["yaz_yilmaz.wav", "Yaz Yilmaz"],
    ];

    for (const [filename, expectedArtist] of cases) {
        assert.equal(extractArtistFromFilename(filename), expectedArtist, `Mismatch for ${filename}`);
    }

    assert.equal(
        cleanTrackTitle("Doğa Arslan Ghosts Singing.mp3", {
            artistName: "Doğa Arslan",
            rootFolderTitle: "COD 323 A Sound Design Assignment 3",
        }),
        "Ghosts Singing",
    );

    const flatHtml = `
        <title>COD 323 A Sound Design Assignment 3</title>
        <div id="entry-flat1"><a href="https://drive.google.com/file/d/flat1/view"></a><div class="flip-entry-title">Assignment3_ZeynepGeniş.wav</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
        <div id="entry-flat2"><a href="https://drive.google.com/file/d/flat2/view"></a><div class="flip-entry-title">Doğa Arslan Ghosts Singing.mp3</div><div class="flip-entry-last-modified"><div>5/1/22</div></div></div>
    `;

    const flatScan = await scanGDriveFolder("flatFolder12345", {
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => flatHtml }),
    });
    assert.equal(flatScan.items.length, 2);
    assert.equal(flatScan.items[0].artistName, "Zeynep Geniş");
    assert.equal(flatScan.items[0].title, "Assignment3");
    assert.equal(flatScan.items[1].artistName, "Doğa Arslan");
    assert.equal(flatScan.items[1].title, "Ghosts Singing");
});

test("db preserves historical createdAt and deduplicates by Drive file ID", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-db-gdrive-test-"));
    const db = createDb(path.join(tmpDir, "archive.db"));
    try {
        const user = db.ensureImportedUser({ email: "asli.yankaya@imported.ozu.local", name: "Asli Yankaya" });
        const track = db.createTrack({
            userId: user.id,
            artistName: "Asli Yankaya",
            title: "Week2 COD 323",
            year: 2020,
            tags: ["COD 323"],
            originalFilename: "asliyankaya-week2-COD323.mp3",
            sourceGdriveUrl: "https://drive.google.com/file/d/1mkQ2Y8hLhkQXy-nX-X5sh2rOPyy-IYWt/view",
            targetStatus: "pending",
            createdAt: "2020-10-19 12:00:00",
        });

        assert.equal(track.created_at, "2020-10-19 12:00:00");
        assert.equal(track.year, 2020);
        const dup = db.getTrackByGdriveFileId("1mkQ2Y8hLhkQXy-nX-X5sh2rOPyy-IYWt");
        assert.equal(dup?.id, track.id);
    } finally {
        db.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test("admin import-gdrive-folder/preview route enforces auth, admin role, and Drive URL validation", async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ozu-admin-gdrive-test-"));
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
        googleSub: "sub-student",
        email: "student@ozu.edu.tr",
        name: "Student One",
        isAdmin: false,
    });
    const admin = db.upsertOAuthUser({
        googleSub: "sub-admin",
        email: "instructor@ozyegin.edu.tr",
        name: "Instructor",
        isAdmin: true,
    });

    const studentCookie = `${SESSION_COOKIE}=${createSessionToken(student, sessionSecret)}`;
    const adminCookie = `${SESSION_COOKIE}=${createSessionToken(admin, sessionSecret)}`;

    const unauthRes = await fetch(`${baseUrl}/api/admin/import-gdrive-folder/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderUrl: "https://drive.google.com/drive/folders/1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT" }),
    });
    assert.equal(unauthRes.status, 401);

    const forbiddenRes = await fetch(`${baseUrl}/api/admin/import-gdrive-folder/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: studentCookie },
        body: JSON.stringify({ folderUrl: "https://drive.google.com/drive/folders/1Wl5kvgQZITmO_ZVR1hywTqBSTh3MnMFT" }),
    });
    assert.equal(forbiddenRes.status, 403);

    const badUrlRes = await fetch(`${baseUrl}/api/admin/import-gdrive-folder/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ folderUrl: "https://evil.example.com/folder/123" }),
    });
    assert.equal(badUrlRes.status, 400);
});

test("generatePseudoTitle returns unique, non-empty, emoji-free titles across tag pools", () => {
    const pools = [["Pure-Tone"], ["Soundscape", "Field Recording"], ["Music Concrete"], []];
    for (const tags of pools) {
        const seen = new Set();
        for (let i = 0; i < 20; i++) {
            const title = generatePseudoTitle({ tags, exclude: seen });
            assert.ok(title.length > 0 && title.length <= 60, `Unexpected length for "${title}"`);
            assert.equal(/\p{Extended_Pictographic}/u.test(title), false, `Emoji found in "${title}"`);
            assert.equal(seen.has(title.toLowerCase()), false, `Duplicate generated: "${title}"`);
            seen.add(title.toLowerCase());
        }
        assert.equal(seen.size, 20);
    }
});

test("hash router parses and builds exact view, profile, video, kiosk, and admin tab routes", () => {
    assert.deepEqual(parseRouteHash(""), {
        view: "featured",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#featured"), {
        view: "featured",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#feed"), {
        view: "feed",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#videos"), {
        view: "videos",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#kiosk"), {
        view: "kiosk",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#kiosk/12"), {
        view: "kiosk",
        profileUserId: null,
        videoId: null,
        playlistId: 12,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#kiosk/bad"), {
        view: "kiosk",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#video/77"), {
        view: "video",
        profileUserId: null,
        videoId: 77,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#video/abc"), {
        view: "videos",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#profile/42"), {
        view: "feed",
        profileUserId: 42,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#mine"), {
        view: "mine",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#admin/queue/approved"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "approved",
    });
    assert.deepEqual(parseRouteHash("#admin/queue/featured"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "featured",
    });
    assert.deepEqual(parseRouteHash("#admin/pending"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#admin/users"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "users",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#admin/tags"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "tags",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#admin/playlists"), {
        view: "admin",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "playlists",
        adminStatus: "pending",
    });
    assert.deepEqual(parseRouteHash("#unknown/route"), {
        view: "featured",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    });

    assert.equal(buildRouteHash({ view: "featured" }), "#featured");
    assert.equal(buildRouteHash({ view: "feed" }), "#feed");
    assert.equal(buildRouteHash({ view: "videos" }), "#videos");
    assert.equal(buildRouteHash({ view: "video", videoId: 77 }), "#video/77");
    assert.equal(buildRouteHash({ view: "kiosk" }), "#kiosk");
    assert.equal(buildRouteHash({ view: "kiosk", playlistId: 12 }), "#kiosk/12");
    assert.equal(buildRouteHash({ view: "feed", profileUserId: 42 }), "#profile/42");
    assert.equal(buildRouteHash({ view: "mine" }), "#mine");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "queue", adminStatus: "pending" }), "#admin/queue/pending");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "queue", adminStatus: "approved" }), "#admin/queue/approved");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "queue", adminStatus: "featured" }), "#admin/queue/featured");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "users" }), "#admin/users");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "tags" }), "#admin/tags");
    assert.equal(buildRouteHash({ view: "admin", adminPanel: "playlists" }), "#admin/playlists");
});
