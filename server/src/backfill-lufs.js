import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { createStorage } from "./storage.js";
import { backfillTrackLoudness } from "./audioPipeline.js";

async function main() {
    const config = loadConfig();
    const db = createDb(config.dbPath);
    const storage = createStorage(config);
    await storage.ensureBucket();

    const tracks = db.listTracksMissingLufs();
    console.log(`[backfill-lufs] Found ${tracks.length} track(s) missing LUFS measurements (storage=${storage.driver})`);

    let updated = 0;
    let failed = 0;

    for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i];
        const label = `[${i + 1}/${tracks.length}] #${track.id} ${track.artist_name} — ${track.title}`;
        try {
            const res = await backfillTrackLoudness({ track, storage, db });
            console.log(`${label}: ${res?.lufs_integrated ?? "n/a"} LUFS (TP ${res?.true_peak_db ?? "n/a"} dBFS)`);
            updated++;
        } catch (err) {
            console.error(`${label}: FAILED — ${err.message}`);
            failed++;
        }
    }

    db.close();
    console.log(`\n[backfill-lufs] Done: updated=${updated}, failed=${failed}`);
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.error("[backfill-lufs] Fatal error:", err);
    process.exit(1);
});
