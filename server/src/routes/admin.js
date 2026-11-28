import express from "express";
import path from "node:path";
import { enqueueLoudnessBackfill, enqueueTrackProcessing } from "../audioPipeline.js";

const VALID_STATUSES = new Set(["processing", "pending", "approved", "rejected", "failed"]);

export function createAdminRouter({ config, db, storage, requireAuth, requireAdmin }) {
    const router = express.Router();

    router.use(requireAuth, requireAdmin);

    router.get("/tracks", (req, res) => {
        const status = req.query.status ? String(req.query.status).trim() : "";
        if (status && !VALID_STATUSES.has(status)) {
            return res.status(400).json({ error: "Invalid status filter." });
        }

        const { rows, counts } = db.listAdminTracks(status);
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
        enqueueTrackProcessing({
            trackId: existing.id,
            localInputPath: null,
            originalExt: ".audio",
            gdriveUrl: existing.source_gdrive_url,
            maxBytes: config.maxUploadMb * 1024 * 1024,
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
            obj.stream.pipe(res);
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

    router.get("/users", (_req, res) => {
        const users = db.listUsersWithStats().map((u) => ({
            ...db.formatUserSelf(u),
            isImported: Boolean(!u.google_sub && String(u.email || "").endsWith("@imported.ozu.local")),
            totalTracks: u.total_tracks,
            approvedTracks: u.approved_tracks,
            pendingTracks: u.pending_tracks,
            rejectedTracks: u.rejected_tracks,
        }));
        res.json({ users });
    });

    return router;
}
