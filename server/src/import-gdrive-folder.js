import path from "node:path";
import { processTrackAudioNow } from "./audioPipeline.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { scanGDriveFolder, slugifyArtist } from "./gdriveFolder.js";
import { createStorage } from "./storage.js";

function parseCliArgs(argv) {
    const options = {
        folderInput: "",
        tags: [],
        targetStatus: "pending",
        autoCourseTags: true,
        dryRun: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--dry-run") {
            options.dryRun = true;
        } else if (arg === "--no-auto-course-tags") {
            options.autoCourseTags = false;
        } else if (arg === "--tags") {
            const val = argv[++i] || "";
            options.tags.push(
                ...val
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean),
            );
        } else if (arg.startsWith("--tags=")) {
            const val = arg.slice("--tags=".length);
            options.tags.push(
                ...val
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean),
            );
        } else if (arg === "--status") {
            const val = (argv[++i] || "").trim().toLowerCase();
            if (val !== "pending" && val !== "approved") {
                throw new Error(`Invalid --status "${val}". Expected "pending" or "approved".`);
            }
            options.targetStatus = val;
        } else if (arg.startsWith("--status=")) {
            const val = arg.slice("--status=".length).trim().toLowerCase();
            if (val !== "pending" && val !== "approved") {
                throw new Error(`Invalid --status "${val}". Expected "pending" or "approved".`);
            }
            options.targetStatus = val;
        } else if (!arg.startsWith("-") && !options.folderInput) {
            options.folderInput = arg;
        } else if (arg === "--help" || arg === "-h") {
            console.log(
                `Usage: node src/import-gdrive-folder.js <gdrive-folder-url-or-id> [--tags "Tag 1,Tag 2"] [--status pending|approved] [--no-auto-course-tags] [--dry-run]`,
            );
            process.exit(0);
        } else {
            throw new Error(`Unknown or unexpected argument: ${arg}`);
        }
    }

    if (!options.folderInput) {
        throw new Error(
            "Missing Google Drive folder URL or ID. Example: node src/import-gdrive-folder.js \"https://drive.google.com/drive/folders/...\" --dry-run",
        );
    }

    return options;
}

async function main() {
    const opts = parseCliArgs(process.argv.slice(2));
    console.log(`[import-gdrive] Scanning folder: ${opts.folderInput}`);

    const scan = await scanGDriveFolder(opts.folderInput, {
        defaultTags: opts.tags,
        autoCourseTags: opts.autoCourseTags,
    });

    const hiddenSkipped = scan.skipped.filter((s) => s.reason === "hidden").length;
    const nonAudioSkipped = scan.skipped.filter((s) => s.reason === "non_audio").length;

    console.log(`[import-gdrive] Folder: ${scan.folderTitle} (${scan.folderId})`);
    console.log(
        `[import-gdrive] Audio files found: ${scan.items.length} | Skipped hidden: ${hiddenSkipped} | Skipped non-audio: ${nonAudioSkipped}`,
    );

    for (const warning of scan.warnings) {
        console.warn(`[import-gdrive] WARNING: ${warning}`);
    }

    if (opts.dryRun) {
        console.log("\n[import-gdrive] DRY RUN — Discovered tracks:");
        scan.items.forEach((item, idx) => {
            const tagsStr = item.tags.length > 0 ? item.tags.join(", ") : "-";
            console.log(
                `  [${idx + 1}/${scan.items.length}] ${item.artistName} | ${item.title} | ${item.dateDisplay || item.year} | [${tagsStr}] | ${item.filename}`,
            );
        });
        if (scan.skipped.length > 0) {
            console.log("\n[import-gdrive] Skipped entries:");
            scan.skipped.forEach((s) => {
                console.log(`  - (${s.reason}) ${s.folderPath} / ${s.name}`);
            });
        }
        return;
    }

    const config = loadConfig();
    const db = createDb(config.dbPath);
    const storage = createStorage(config);
    await storage.ensureBucket();

    console.log(
        `[import-gdrive] Starting import of ${scan.items.length} tracks (status=${opts.targetStatus}, storage=${storage.driver})`,
    );

    let imported = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < scan.items.length; i++) {
        const item = scan.items[i];
        const prefix = `[${i + 1}/${scan.items.length}] ${item.artistName} — ${item.title}`;

        const existing = db.getTrackByGdriveFileId(item.fileId);
        if (existing) {
            console.log(`${prefix}: SKIPPED (already exists as track #${existing.id})`);
            skipped++;
            continue;
        }

        const email = `${slugifyArtist(item.artistName)}@imported.ozu.local`;
        const user = db.ensureImportedUser({ email, name: item.artistName });
        db.ensureTagsExist(item.tags);

        const track = db.createTrack({
            userId: user.id,
            artistName: user.name || item.artistName,
            title: item.title,
            description: "",
            year: item.year,
            tags: item.tags,
            originalFilename: item.filename,
            sourceGdriveUrl: item.gdriveUrl,
            targetStatus: opts.targetStatus,
            createdAt: item.createdAt,
        });

        try {
            const updated = await processTrackAudioNow({
                trackId: track.id,
                gdriveUrl: item.gdriveUrl,
                originalExt: path.extname(item.filename) || ".audio",
                maxBytes: config.maxUploadMb * 1024 * 1024,
                enforceLufsGate: false,
                storage,
                db,
            });
            const lufsStr =
                typeof updated?.lufs_integrated === "number" ? `, ${updated.lufs_integrated.toFixed(1)} LUFS` : "";
            console.log(`${prefix}: OK (${updated.duration?.toFixed(1)}s${lufsStr}, status=${updated.status})`);
            imported++;
        } catch (err) {
            console.error(`${prefix}: FAILED — ${err.message}`);
            failed++;
        }
    }

    db.close();
    console.log(`\n[import-gdrive] Complete: imported=${imported}, skipped=${skipped}, failed=${failed}`);
    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch((err) => {
    console.error("[import-gdrive] Fatal error:", err.message || err);
    process.exit(1);
});
