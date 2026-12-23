import express from "express";
import path from "node:path";
import { enqueueLoudnessBackfill, enqueueTrackProcessing } from "../audioPipeline.js";
import { scanGDriveFolder, slugifyArtist } from "../gdriveFolder.js";
import { pipeStorageStream } from "../storage.js";

const VALID_STATUSES = new Set(["processing", "pending", "approved", "featured", "rejected", "failed"]);

function normalizeImportTags(rawTags) {
    const list = Array.isArray(rawTags)
        ? rawTags
        : typeof rawTags === "string"
          ? rawTags.split(",")
          : [];
    const seen = new Set();
    const clean = [];
    for (const item of list) {
        const tag = String(item || "").trim().slice(0, 32);
        if (!tag) continue;
        const lower = tag.toLowerCase();
        if (seen.has(lower) || clean.length >= 8) continue;
        seen.add(lower);
        clean.push(tag);
    }
    return clean;
}

export function createAdminRouter({ config, db, storage, requireAuth, requireAdmin }) {
    const router = express.Router();

    router.use(requireAuth, requireAdmin);

    router.get("/tracks", (req, res) => {
        const status = req.query.status ? String(req.query.status).trim() : "";
        if (status && !VALID_STATUSES.has(status)) {
            return res.status(400).json({ error: "Invalid status filter." });
        }
        const rawMedia = req.query.mediaType ? String(req.query.mediaType).trim().toLowerCase() : "";
        const mediaType = rawMedia === "video" || rawMedia === "audio" ? rawMedia : "";

        const { rows, counts } = db.listAdminTracks(status, mediaType);
        res.json({
            counts,
            tracks: rows.map((r) => db.formatTrack(r, { includeAdminDetails: true })),
        });
    });

    router.post("/tracks/:id/approve", (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const existing = db.getTrackById(trackId);
        if (!existing) {
            return res.status(404).json({ error: "Track not found." });
        }
        if (!existing.stream_key || existing.status === "processing" || existing.status === "failed") {
            return res.status(400).json({ error: "Track audio must finish processing before approval." });
        }

        const updated = db.approveTrack(trackId);
        res.json({ track: db.formatTrack(updated, { includeAdminDetails: true }) });
    });

    router.post("/tracks/:id/reject", (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const existing = db.getTrackById(trackId);
        if (!existing) {
            return res.status(404).json({ error: "Track not found." });
        }

        const note = String(req.body?.note || "").trim().slice(0, 500);
        const updated = db.rejectTrack(trackId, note);
        res.json({ track: db.formatTrack(updated, { includeAdminDetails: true }) });
    });

    router.patch("/tracks/:id/featured", (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const existing = db.getTrackById(trackId);
        if (!existing) {
            return res.status(404).json({ error: "Track not found." });
        }

        const nextFeatured = Boolean(req.body?.featured);
        let autoApproved = false;
        if (nextFeatured) {
            if (!existing.stream_key || existing.status === "processing" || existing.status === "failed") {
                return res.status(400).json({ error: "Track audio must finish processing before featuring." });
            }
            if (existing.status !== "approved") {
                db.approveTrack(trackId);
                autoApproved = true;
            }
        }

        const updated = db.setTrackFeatured(trackId, nextFeatured);
        res.json({
            track: db.formatTrack(updated, { includeAdminDetails: true }),
            autoApproved,
        });
    });

    router.post("/tracks/:id/retry", (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const existing = db.getTrackById(trackId);
        if (!existing) {
            return res.status(404).json({ error: "Track not found." });
        }
        if (!existing.source_gdrive_url) {
            return res.status(400).json({ error: "Only Google Drive imports can be retried." });
        }

        const reset = db.resetTrackForRetry(trackId);
        const isVideo = existing.media_type === "video";
        enqueueTrackProcessing({
            trackId: existing.id,
            localInputPath: null,
            originalExt: isVideo ? ".mp4" : ".audio",
            gdriveUrl: existing.source_gdrive_url,
            mediaType: isVideo ? "video" : "audio",
            maxBytes: (isVideo ? config.maxVideoImportMb : config.maxUploadMb) * 1024 * 1024,
            enforceLufsGate: false,
            storage,
            db,
        });

        res.json({ track: db.formatTrack(reset, { includeAdminDetails: true }) });
    });

    router.get("/tracks/:id/original", async (req, res, next) => {
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const track = db.getTrackById(trackId);
            if (!track || !track.original_key) {
                return res.status(404).json({ error: "Original file not found." });
            }

            const obj = await storage.getStream(track.original_key, null);
            const ext = path.extname(track.original_key) || ".audio";
            const safeTitle = (track.title || `track-${track.id}`).replace(/[^a-zA-Z0-9._-]+/g, "_");
            const filename = track.original_filename || `${safeTitle}${ext}`;

            res.status(200);
            res.setHeader("Content-Type", obj.contentType || "application/octet-stream");
            res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "")}"`);
            if (obj.contentLength != null) {
                res.setHeader("Content-Length", String(obj.contentLength));
            }
            pipeStorageStream(obj.stream, res, `track ${trackId} original`);
        } catch (err) {
            if (err.statusCode === 404) {
                return res.status(404).json({ error: "Original file not found." });
            }
            next(err);
        }
    });

    router.post("/tracks/backfill-lufs", (_req, res) => {
        const missing = db.listTracksMissingLufs();
        for (const track of missing) {
            enqueueLoudnessBackfill({ track, storage, db });
        }
        res.json({ queued: missing.length });
    });

    router.get("/tags", (_req, res) => {
        res.json({ tags: db.listTags() });
    });

    router.post("/tags", (req, res, next) => {
        try {
            const tag = db.createTag(req.body?.name);
            res.status(201).json({ tag });
        } catch (err) {
            next(err);
        }
    });

    router.patch("/tags/:id", (req, res, next) => {
        try {
            const tagId = Number(req.params.id);
            if (!Number.isInteger(tagId) || tagId <= 0) {
                return res.status(400).json({ error: "Invalid tag ID." });
            }
            const tag = db.renameTag(tagId, req.body?.name);
            res.json({ tag });
        } catch (err) {
            next(err);
        }
    });

    router.delete("/tags/:id", (req, res, next) => {
        try {
            const tagId = Number(req.params.id);
            if (!Number.isInteger(tagId) || tagId <= 0) {
                return res.status(400).json({ error: "Invalid tag ID." });
            }
            db.deleteTag(tagId);
            res.json({ ok: true });
        } catch (err) {
            next(err);
        }
    });

    router.get("/users", (_req, res) => {
        const users = db.listUsersWithStats().map((u) => ({
            ...db.formatUserSelf(u),
            isImported: Boolean(!u.google_sub && String(u.email || "").endsWith("@imported.ozu.local")),
            hasSignedIn: Boolean(u.google_sub),
            totalTracks: u.total_tracks,
            approvedTracks: u.approved_tracks,
            pendingTracks: u.pending_tracks,
            rejectedTracks: u.rejected_tracks,
        }));
        res.json({ users });
    });

    router.post("/users", (req, res, next) => {
        try {
            const name = String(req.body?.name || "").trim();
            const email = String(req.body?.email || "").trim().toLowerCase();
            const bio = String(req.body?.bio || "").trim().slice(0, 500);
            const role = req.body?.role === "admin" ? "admin" : "student";

            if (!name || name.length > 80) {
                return res.status(400).json({ error: "Name must be between 1 and 80 characters." });
            }
            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                return res.status(400).json({ error: "A valid email address is required." });
            }

            const created = db.createManualUser({ email, name, bio, role });
            res.status(201).json({ user: db.formatUserSelf(created) });
        } catch (err) {
            next(err);
        }
    });

    router.patch("/users/:id", (req, res, next) => {
        try {
            const userId = Number(req.params.id);
            if (!Number.isInteger(userId) || userId <= 0) {
                return res.status(400).json({ error: "Invalid user ID." });
            }
            const existing = db.getUserById(userId);
            if (!existing) {
                return res.status(404).json({ error: "User not found." });
            }

            const name = String(req.body?.name ?? existing.name).trim();
            const email = String(req.body?.email ?? existing.email).trim().toLowerCase();
            const bio = String(req.body?.bio ?? existing.bio ?? "").trim().slice(0, 500);
            const role = req.body?.role === "admin" ? "admin" : req.body?.role === "student" ? "student" : existing.role;

            if (!name || name.length > 80) {
                return res.status(400).json({ error: "Name must be between 1 and 80 characters." });
            }
            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                return res.status(400).json({ error: "A valid email address is required." });
            }
            if (userId === req.user.id && role !== "admin") {
                return res.status(400).json({ error: "You cannot remove your own admin role." });
            }

            const updated = db.adminUpdateUser(userId, { name, email, bio, role });
            res.json({ user: db.formatUserSelf(updated) });
        } catch (err) {
            next(err);
        }
    });

    router.delete("/users/:id", async (req, res, next) => {
        try {
            const userId = Number(req.params.id);
            if (!Number.isInteger(userId) || userId <= 0) {
                return res.status(400).json({ error: "Invalid user ID." });
            }
            if (userId === req.user.id) {
                return res.status(400).json({ error: "You cannot delete your own account." });
            }
            const existing = db.getUserById(userId);
            if (!existing) {
                return res.status(404).json({ error: "User not found." });
            }
            if (existing.avatar_key) {
                await storage.deleteObject(existing.avatar_key).catch(() => {});
            }
            db.deleteUser(userId);
            res.json({ ok: true });
        } catch (err) {
            next(err);
        }
    });

    router.post("/users/:id/merge", async (req, res, next) => {
        try {
            const sourceId = Number(req.params.id);
            const targetUserId = Number(req.body?.targetUserId);
            if (!Number.isInteger(sourceId) || sourceId <= 0 || !Number.isInteger(targetUserId) || targetUserId <= 0) {
                return res.status(400).json({ error: "Valid source and target user IDs are required." });
            }
            if (sourceId === req.user.id) {
                return res.status(400).json({ error: "You cannot merge away your own active admin account." });
            }

            const result = db.mergeUsers(sourceId, targetUserId);
            if (result.avatarKeyToDelete) {
                await storage.deleteObject(result.avatarKeyToDelete).catch(() => {});
            }

            res.json({
                user: db.formatUserSelf(result.user),
                movedTracks: result.movedTracks,
                deletedUserId: result.deletedUserId,
            });
        } catch (err) {
            next(err);
        }
    });

    router.get("/users/:id/tracks", (req, res) => {
        const userId = Number(req.params.id);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(400).json({ error: "Invalid user ID." });
        }
        const rows = db.listUserTracksAdmin(userId);
        res.json({
            tracks: rows.map((r) => db.formatTrack(r, { includeAdminDetails: true })),
        });
    });

    router.post("/import-gdrive-folder/preview", async (req, res, next) => {
        try {
            const folderUrl = String(req.body?.folderUrl || "").trim();
            const tags = normalizeImportTags(req.body?.tags);
            const autoCourseTags = req.body?.autoCourseTags === true;

            const scan = await scanGDriveFolder(folderUrl, {
                defaultTags: tags,
                autoCourseTags,
            });

            let alreadyImportedCount = 0;
            const annotated = scan.items.map((item) => {
                const alreadyImported = Boolean(db.getTrackByGdriveFileId(item.fileId));
                if (alreadyImported) alreadyImportedCount++;
                return { ...item, alreadyImported };
            });

            res.json({
                folderId: scan.folderId,
                folderTitle: scan.folderTitle,
                items: annotated,
                readyCount: annotated.length - alreadyImportedCount,
                alreadyImportedCount,
                skippedCount: scan.skipped.length,
                skippedSample: scan.skipped.slice(0, 30),
                warnings: scan.warnings,
            });
        } catch (err) {
            next(err);
        }
    });

    router.post("/import-gdrive-folder", async (req, res, next) => {
        try {
            const folderUrl = String(req.body?.folderUrl || "").trim();
            const tags = normalizeImportTags(req.body?.tags);
            const autoCourseTags = req.body?.autoCourseTags === true;
            const targetStatus = req.body?.targetStatus === "approved" ? "approved" : "pending";
            const rawOverrides =
                req.body?.overrides && typeof req.body.overrides === "object" ? req.body.overrides : {};

            const scan = await scanGDriveFolder(folderUrl, {
                defaultTags: tags,
                autoCourseTags,
            });

            const trackIds = [];
            let skippedExisting = 0;

            for (const item of scan.items) {
                if (db.getTrackByGdriveFileId(item.fileId)) {
                    skippedExisting++;
                    continue;
                }

                const override = rawOverrides[item.fileId];
                const artistName =
                    typeof override?.artistName === "string" && override.artistName.trim()
                        ? override.artistName.trim().slice(0, 80)
                        : item.artistName;
                const title =
                    typeof override?.title === "string" && override.title.trim()
                        ? override.title.trim().slice(0, 120)
                        : item.title;

                const email = `${slugifyArtist(artistName)}@imported.ozu.local`;
                const user = db.ensureImportedUser({ email, name: artistName });
                db.ensureTagsExist(item.tags);

                const itemMediaType = item.mediaType === "video" ? "video" : "audio";
                const track = db.createTrack({
                    userId: user.id,
                    artistName: user.name || artistName,
                    title,
                    description: "",
                    year: item.year,
                    tags: item.tags,
                    originalFilename: item.filename,
                    sourceGdriveUrl: item.gdriveUrl,
                    targetStatus,
                    mediaType: itemMediaType,
                    createdAt: item.createdAt,
                });

                trackIds.push(track.id);
                enqueueTrackProcessing({
                    trackId: track.id,
                    localInputPath: null,
                    originalExt: path.extname(item.filename) || (itemMediaType === "video" ? ".mp4" : ".audio"),
                    gdriveUrl: item.gdriveUrl,
                    mediaType: itemMediaType,
                    maxBytes: (itemMediaType === "video" ? config.maxVideoImportMb : config.maxUploadMb) * 1024 * 1024,
                    enforceLufsGate: false,
                    storage,
                    db,
                });
            }

            res.status(202).json({
                folderTitle: scan.folderTitle,
                queued: trackIds.length,
                skippedExisting,
                skippedFiles: scan.skipped.length,
                warnings: scan.warnings,
                trackIds,
            });
        } catch (err) {
            next(err);
        }
    });

    return router;
}
