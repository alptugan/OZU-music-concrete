import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { createStorage } from "./storage.js";
import { processTrackAudioNow } from "./audioPipeline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function slugifyArtist(name) {
    return (
        name
            .toLowerCase()
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, ".")
            .replace(/^\.+|\.+$/g, "") || "student"
    );
}

async function main() {
    const config = loadConfig();
    const defaultSongsPath = path.resolve(config.serverRoot, "../frontend/public/songs.json");
    const altSongsPath = path.resolve(config.serverRoot, "songs.json");
    const songsPath = process.argv[2]
        ? path.resolve(process.argv[2])
        : fs.existsSync(defaultSongsPath)
          ? defaultSongsPath
          : altSongsPath;

    if (!fs.existsSync(songsPath)) {
        console.error(`[migrate] songs.json not found at ${songsPath}`);
        process.exit(1);
    }

    const raw = JSON.parse(fs.readFileSync(songsPath, "utf8"));
    const songs = Array.isArray(raw.songs) ? raw.songs : [];

    const db = createDb(config.dbPath);
    const storage = createStorage(config);
    await storage.ensureBucket();

    console.log(`[migrate] Starting migration of ${songs.length} tracks from ${songsPath} (storage=${storage.driver})`);

    let imported = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < songs.length; i++) {
        const song = songs[i];
        const prefix = `[${i + 1}/${songs.length}] ${song.artist} — ${song.title}`;

        if (!song.url) {
            console.log(`${prefix}: SKIPPED (no URL)`);
            skipped++;
            continue;
        }

        const existing = db.getTrackByGdriveAndArtist(song.url, song.artist);
        if (existing) {
            console.log(`${prefix}: SKIPPED (already exists as track #${existing.id})`);
            skipped++;
            continue;
        }

        const email = `${slugifyArtist(song.artist)}@imported.ozu.local`;
        const user = db.ensureImportedUser({ email, name: song.artist });

        const targetStatus = song.feed === 1 ? "approved" : "pending";
        const track = db.createTrack({
            userId: user.id,
            artistName: song.artist,
            title: song.title || "Untitled",
            description: "",
            year: Number(song.date) || 2026,
            tags: Array.isArray(song.tags) ? song.tags : [],
            originalFilename: null,
            sourceGdriveUrl: song.url,
            targetStatus,
        });

        try {
            const updated = await processTrackAudioNow({
                trackId: track.id,
                gdriveUrl: song.url,
                maxBytes: config.maxUploadMb * 1024 * 1024,
                enforceLufsGate: false,
                storage,
                db,
            });
            console.log(`${prefix}: OK (${updated.duration?.toFixed(1)}s, status=${updated.status})`);
            imported++;
        } catch (err) {
            console.error(`${prefix}: FAILED — ${err.message}`);
            failed++;
        }
    }

    db.close();
    console.log(`\n[migrate] Complete: imported=${imported}, skipped=${skipped}, failed=${failed}`);
    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch((err) => {
    console.error("[migrate] Fatal error:", err);
    process.exit(1);
});
