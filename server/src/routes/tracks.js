import express from "express";
import { pipeline } from "node:stream";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import multer from "multer";
import {
    enqueueTrackProcessing,
    ensureTrackSpectrogram,
    extractGDriveFileId,
    getRejectedLufsReport,
    optimizeImageToJpeg,
    VIDEO_FILE_EXTS,
} from "../audioPipeline.js";
import { slugifyArtist } from "../gdriveFolder.js";

function resolveAdminTrackAuthor(db, req, fallback) {
    if (req.user?.role !== "admin") {
        return fallback;
    }

    const rawArtist = String(req.body?.artist || "").trim().slice(0, 80);
    const rawUserId = req.body?.artistUserId;

    if (rawUserId !== undefined && rawUserId !== null && String(rawUserId).trim() !== "") {
        const parsedId = Number(rawUserId);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
            const err = new Error("Invalid selected student.");
            err.statusCode = 400;
            throw err;
        }
        const target = db.getUserById(parsedId);
        if (!target) {
            const err = new Error("Selected student was not found.");
            err.statusCode = 400;
            throw err;
        }
        if (!rawArtist || rawArtist.toLowerCase() === String(target.name || "").trim().toLowerCase()) {
            return { userId: target.id, artistName: target.name };
        }
    }

    if (!rawArtist) {
        return fallback;
    }

    if (rawArtist.toLowerCase() === String(fallback.artistName || "").trim().toLowerCase()) {
        return fallback;
    }

    const lowerName = rawArtist.toLowerCase();
    const exactMatches = db
        .listUsersWithStats()
        .filter((u) => String(u.name || "").trim().toLowerCase() === lowerName);
    if (exactMatches.length === 1) {
        return { userId: exactMatches[0].id, artistName: exactMatches[0].name };
    }

    const slug = slugifyArtist(rawArtist);
    const resolved = db.ensureImportedUser({
        email: `${slug}@imported.ozu.local`,
        name: rawArtist,
    });
    return { userId: resolved.id, artistName: resolved.name };
}

const ALLOWED_AUDIO_EXTS = new Set([".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac", ".aiff", ".aif", ".webm"]);
const ALLOWED_VIDEO_EXTS = new Set([...VIDEO_FILE_EXTS, ".webm"]);
const ALLOWED_MEDIA_EXTS = new Set([...ALLOWED_AUDIO_EXTS, ...ALLOWED_VIDEO_EXTS]);
const ALLOWED_IMAGE_MIME = new Map([
    ["image/jpeg", ".jpg"],
    ["image/jpg", ".jpg"],
    ["image/png", ".png"],
    ["image/webp", ".webp"],
]);

function parseTags(raw) {
    if (!raw) return [];
    let arr = [];
    if (Array.isArray(raw)) {
        arr = raw;
    } else if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.startsWith("[")) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) arr = parsed;
            } catch {
                arr = trimmed.split(",");
            }
        } else {
            arr = trimmed.split(",");
        }
    }
    const unique = [];
    const seen = new Set();
    for (const item of arr) {
        const clean = String(item).trim().slice(0, 32);
        if (clean && !seen.has(clean.toLowerCase())) {
            seen.add(clean.toLowerCase());
            unique.push(clean);
            if (unique.length >= 8) break;
        }
    }
    return unique;
}

function canViewTrack(track, user) {
    if (track.status === "approved") return true;
    if (!user) return false;
    return user.role === "admin" || track.user_id === user.id;
}

export function createTracksRouter({ config, db, storage, requireAuth }) {
    const router = express.Router();
    const uploadTmpDir = path.join(os.tmpdir(), "ozu-sonic-uploads");
    fs.mkdirSync(uploadTmpDir, { recursive: true });

    const trackUpload = multer({
        dest: uploadTmpDir,
        limits: {
            fileSize: Math.max(config.maxUploadMb, config.maxDirectVideoUploadMb) * 1024 * 1024,
        },
        fileFilter: (_req, file, cb) => {
            if (file.fieldname === "audio" || file.fieldname === "media") {
                const ext = path.extname(file.originalname || "").toLowerCase();
                if (
                    file.mimetype.startsWith("audio/") ||
                    file.mimetype.startsWith("video/") ||
                    ALLOWED_MEDIA_EXTS.has(ext)
                ) {
                    cb(null, true);
                } else {
                    cb(
                        new Error(
                            "Unsupported media format. Audio: MP3, WAV, FLAC, OGG, M4A, AAC, AIFF, WebM. Video: MP4, MOV, M4V, MKV, WebM.",
                        ),
                    );
                }
            } else if (file.fieldname === "cover") {
                if (ALLOWED_IMAGE_MIME.has(file.mimetype)) {
                    cb(null, true);
                } else {
                    cb(new Error("Cover image must be JPEG, PNG, or WebP."));
                }
            } else {
                cb(new Error("Unexpected upload field."));
            }
        },
    });

    router.get("/", (req, res) => {
        const userId = req.query.userId ? String(req.query.userId) : "";
        const q = req.query.q ? String(req.query.q) : "";
        const featured = req.query.featured === "1" || req.query.featured === "true";
        const rawMedia = req.query.mediaType ? String(req.query.mediaType).trim().toLowerCase() : "";
        const mediaType = rawMedia === "video" || rawMedia === "audio" ? rawMedia : "";

        const rawTags = [
            ...(req.query.tag ? String(req.query.tag).split(",") : []),
            ...(req.query.tags ? String(req.query.tags).split(",") : []),
        ]
            .map((t) => t.trim())
            .filter(Boolean);

        const rawYears = [
            ...(req.query.year ? String(req.query.year).split(",") : []),
            ...(req.query.years ? String(req.query.years).split(",") : []),
        ]
            .map((y) => Number(y.trim()))
            .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100);

        let limit = null;
        if (req.query.limit !== undefined && req.query.limit !== "") {
            const parsedLimit = Number.parseInt(String(req.query.limit), 10);
            if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
                limit = Math.min(100, parsedLimit);
            }
        }
        const parsedOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
        const offset = Number.isInteger(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

        const result = db.queryApprovedTracks({
            userId,
            tags: rawTags,
            years: rawYears,
            q,
            featured,
            mediaType,
            limit,
            offset,
        });
        res.json({
            tracks: result.rows.map((r) => db.formatTrack(r)),
            total: result.total,
            hasMore: result.hasMore,
            nextOffset: result.nextOffset,
            facets: result.facets,
        });
    });

    router.get("/mine", requireAuth, (req, res) => {
        const rows = db.listUserTracks(req.user.id);
        res.json({
            tracks: rows.map((r) => db.formatTrack(r, { includeOwnerDetails: true })),
        });
    });

    router.get("/:id", (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const track = db.getTrackById(trackId);
        if (!track) {
            return res.status(404).json({ error: "Track not found." });
        }

        if (!canViewTrack(track, req.user)) {
            return res.status(403).json({ error: "This item is not publicly available." });
        }

        const isAdmin = req.user?.role === "admin";
        const isOwner = Boolean(req.user && track.user_id === req.user.id);
        return res.json({
            track: db.formatTrack(track, {
                includeOwnerDetails: isOwner || isAdmin,
                includeAdminDetails: isAdmin,
            }),
        });
    });

    router.get("/:id/status", requireAuth, (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const rejected = getRejectedLufsReport(trackId);
        if (rejected) {
            return res.json({
                status: "rejected_too_quiet",
                lufs: rejected.lufs,
                lufsRange: rejected.lufsRange,
                truePeak: rejected.truePeak,
            });
        }

        const track = db.getTrackById(trackId);
        if (!track) {
            return res.status(404).json({ error: "Track not found." });
        }

        if (track.user_id !== req.user.id && req.user.role !== "admin") {
            return res.status(403).json({ error: "Forbidden." });
        }

        if (track.status !== "processing" && track.status !== "failed" && track.lufs_confirmed === 0) {
            return res.json({
                status: "awaiting_lufs_confirm",
                track: db.formatTrack(track, { includeOwnerDetails: true }),
            });
        }

        return res.json({
            status: track.status,
            track: db.formatTrack(track, { includeOwnerDetails: true }),
        });
    });

    router.post("/:id/confirm-lufs", requireAuth, (req, res) => {
        const trackId = Number(req.params.id);
        if (!Number.isInteger(trackId) || trackId <= 0) {
            return res.status(400).json({ error: "Invalid track ID." });
        }

        const track = db.getTrackById(trackId);
        if (!track) {
            return res.status(404).json({ error: "Track not found." });
        }

        if (track.user_id !== req.user.id && req.user.role !== "admin") {
            return res.status(403).json({ error: "You do not have permission to confirm this track." });
        }

        const finalStatus = track.target_status || "pending";
        const updated = db.setTrackLufsConfirmed(trackId, 1, finalStatus);
        res.json({ track: db.formatTrack(updated, { includeOwnerDetails: true }) });
    });

    router.post(
        "/",
        requireAuth,
        trackUpload.fields([
            { name: "audio", maxCount: 1 },
            { name: "media", maxCount: 1 },
            { name: "cover", maxCount: 1 },
        ]),
        async (req, res, next) => {
            const mediaFile = req.files?.media?.[0] || req.files?.audio?.[0] || null;
            const coverFile = req.files?.cover?.[0] || null;
            let optimizedCoverPath = null;
            let keepMediaForPipeline = false;

            try {
                const title = String(req.body?.title || "").trim();
                if (!title || title.length > 140) {
                    return res.status(400).json({ error: "Title is required (1–140 characters)." });
                }

                const description = String(req.body?.description || "").trim().slice(0, 1000);
                const rawYear = req.body?.year;
                const year = rawYear ? Number(rawYear) : new Date().getFullYear();
                if (!Number.isInteger(year) || year < 1990 || year > 2100) {
                    return res.status(400).json({ error: "Year must be a valid four-digit year." });
                }

                const tags = parseTags(req.body?.tags);
                const gdriveUrl = String(req.body?.gdriveUrl || "").trim();

                if (!mediaFile && !gdriveUrl) {
                    return res.status(400).json({ error: "Please attach a media file or provide a Google Drive link." });
                }

                if (!mediaFile && gdriveUrl && !extractGDriveFileId(gdriveUrl)) {
                    return res.status(400).json({
                        error: "Invalid Google Drive link. Paste a share link from drive.google.com.",
                    });
                }

                const requestedType = String(req.body?.mediaType || "").trim().toLowerCase();
                const fileExt = mediaFile ? path.extname(mediaFile.originalname || "").toLowerCase() : "";
                const inferredVideo =
                    Boolean(mediaFile) &&
                    (VIDEO_FILE_EXTS.has(fileExt) ||
                        (mediaFile.mimetype.startsWith("video/") && mediaFile.mimetype !== "video/webm"));
                const mediaType =
                    requestedType === "video" ? "video" : requestedType === "audio" ? "audio" : inferredVideo ? "video" : "audio";

                if (mediaType === "video" && mediaFile && mediaFile.size > config.maxDirectVideoUploadMb * 1024 * 1024) {
                    return res.status(413).json({
                        error: `Direct video uploads are limited to ${config.maxDirectVideoUploadMb} MB. For larger videos (up to ${config.maxVideoImportMb} MB), share the file on Google Drive and paste the link instead.`,
                    });
                }

                if (coverFile) {
                    if (coverFile.size > config.maxCoverMb * 1024 * 1024) {
                        return res.status(413).json({ error: `Cover image must be under ${config.maxCoverMb} MB.` });
                    }
                    optimizedCoverPath = `${coverFile.path}.opt.jpg`;
                    try {
                        await optimizeImageToJpeg(coverFile.path, optimizedCoverPath, { maxDimension: 1200, quality: 4 });
                    } catch {
                        return res.status(400).json({
                            error: "Invalid image file. Please upload a valid JPEG, PNG, or WebP image.",
                        });
                    }
                }

                // Only instructors/admins can opt to publish immediately; students always enter approval queue
                const publishImmediately =
                    req.user.role === "admin" &&
                    (req.body?.publishImmediately === "true" || req.body?.publishImmediately === true);

                let clientLufs = null;
                if (mediaType !== "video" && req.body?.clientLufs !== undefined && req.body?.clientLufs !== "") {
                    const parsedLufs = Number(req.body.clientLufs);
                    if (Number.isFinite(parsedLufs) && parsedLufs >= -70 && parsedLufs <= 0) {
                        clientLufs = Math.round(parsedLufs * 10) / 10;
                    }
                }

                let author;
                try {
                    author = resolveAdminTrackAuthor(db, req, {
                        userId: req.user.id,
                        artistName: req.user.name,
                    });
                } catch (err) {
                    if (err?.statusCode === 400) {
                        return res.status(400).json({ error: err.message });
                    }
                    throw err;
                }

                const track = db.createTrack({
                    userId: author.userId,
                    artistName: author.artistName,
                    title,
                    description,
                    year,
                    tags,
                    originalFilename: mediaFile ? mediaFile.originalname : null,
                    sourceGdriveUrl: mediaFile ? null : gdriveUrl,
                    lufsIntegrated: clientLufs,
                    targetStatus: publishImmediately ? "approved" : "pending",
                    mediaType,
                });
                db.ensureTagsExist(tags);

                if (optimizedCoverPath) {
                    const coverKey = `covers/${track.id}.jpg`;
                    await storage.putFile(coverKey, optimizedCoverPath, "image/jpeg");
                    db.setTrackCover(track.id, coverKey);
                }

                keepMediaForPipeline = Boolean(mediaFile);
                const maxPipelineBytes =
                    mediaType === "video"
                        ? config.maxVideoImportMb * 1024 * 1024
                        : config.maxUploadMb * 1024 * 1024;
                enqueueTrackProcessing({
                    trackId: track.id,
                    localInputPath: mediaFile ? mediaFile.path : null,
                    originalExt: mediaFile ? fileExt || (mediaType === "video" ? ".mp4" : ".audio") : ".audio",
                    gdriveUrl: mediaFile ? null : gdriveUrl,
                    mediaType,
                    maxBytes: maxPipelineBytes,
                    enforceLufsGate: mediaType !== "video",
                    storage,
                    db,
                });

                const created = db.getTrackById(track.id);
                res.status(202).json({
                    track: db.formatTrack(created, { includeOwnerDetails: true }),
                });
            } catch (err) {
                next(err);
            } finally {
                if (optimizedCoverPath) {
                    await fsp.rm(optimizedCoverPath, { force: true }).catch(() => {});
                }
                if (coverFile?.path) {
                    await fsp.rm(coverFile.path, { force: true }).catch(() => {});
                }
                if (!keepMediaForPipeline && mediaFile?.path) {
                    await fsp.rm(mediaFile.path, { force: true }).catch(() => {});
                }
            }
        },
    );

    router.patch("/:id", requireAuth, trackUpload.single("cover"), async (req, res, next) => {
        const coverFile = req.file || null;
        let optimizedCoverPath = null;
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const existing = db.getTrackById(trackId);
            if (!existing) {
                return res.status(404).json({ error: "Track not found." });
            }

            const isOwner = existing.user_id === req.user.id;
            const isAdmin = req.user.role === "admin";
            if (!isOwner && !isAdmin) {
                return res.status(403).json({ error: "You do not have permission to edit this track." });
            }

            const title = String(req.body?.title ?? existing.title).trim();
            if (!title || title.length > 140) {
                return res.status(400).json({ error: "Track title is required (1–140 characters)." });
            }

            const description = String(req.body?.description ?? existing.description ?? "").trim().slice(0, 1000);
            const rawYear = req.body?.year ?? existing.year;
            const year = rawYear ? Number(rawYear) : null;
            if (year !== null && (!Number.isInteger(year) || year < 1990 || year > 2100)) {
                return res.status(400).json({ error: "Year must be a valid four-digit year." });
            }

            const tags = req.body?.tags !== undefined ? parseTags(req.body.tags) : JSON.parse(existing.tags_json || "[]");
            let author;
            try {
                author = resolveAdminTrackAuthor(db, req, {
                    userId: existing.user_id,
                    artistName: existing.artist_name,
                });
            } catch (err) {
                if (err?.statusCode === 400) {
                    return res.status(400).json({ error: err.message });
                }
                throw err;
            }

            if (coverFile) {
                if (coverFile.size > config.maxCoverMb * 1024 * 1024) {
                    return res.status(413).json({ error: `Cover image must be under ${config.maxCoverMb} MB.` });
                }
                optimizedCoverPath = `${coverFile.path}.opt.jpg`;
                try {
                    await optimizeImageToJpeg(coverFile.path, optimizedCoverPath, { maxDimension: 1200, quality: 4 });
                } catch {
                    return res.status(400).json({
                        error: "Invalid image file. Please upload a valid JPEG, PNG, or WebP image.",
                    });
                }
                const coverKey = `covers/${trackId}.jpg`;
                if (existing.cover_key && existing.cover_key !== coverKey) {
                    await storage.deleteObject(existing.cover_key).catch(() => {});
                }
                await storage.putFile(coverKey, optimizedCoverPath, "image/jpeg");
                db.setTrackCover(trackId, coverKey);
            }

            db.updateTrackMeta(trackId, {
                title,
                description,
                year,
                tags,
                artistName: author.artistName,
                userId: author.userId,
            });
            db.ensureTagsExist(tags);

            if (isAdmin && req.body?.featured !== undefined) {
                const rawFeatured = req.body.featured;
                const nextFeatured =
                    rawFeatured === true || rawFeatured === "true" || rawFeatured === "1" || rawFeatured === 1;
                if (nextFeatured) {
                    if (!existing.stream_key || existing.status === "processing" || existing.status === "failed") {
                        return res.status(400).json({ error: "Track audio must finish processing before featuring." });
                    }
                    if (existing.status !== "approved") {
                        db.approveTrack(trackId);
                    }
                }
                db.setTrackFeatured(trackId, nextFeatured);
            }

            const updated = db.getTrackById(trackId);
            res.json({
                track: db.formatTrack(updated, {
                    includeOwnerDetails: true,
                    includeAdminDetails: isAdmin,
                }),
            });
        } catch (err) {
            next(err);
        } finally {
            if (optimizedCoverPath) {
                await fsp.rm(optimizedCoverPath, { force: true }).catch(() => {});
            }
            if (coverFile?.path) {
                await fsp.rm(coverFile.path, { force: true }).catch(() => {});
            }
        }
    });

    router.delete("/:id", requireAuth, async (req, res, next) => {
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const existing = db.getTrackById(trackId);
            if (!existing) {
                return res.status(404).json({ error: "Track not found." });
            }

            const isOwner = existing.user_id === req.user.id;
            const isAdmin = req.user.role === "admin";
            if (!isOwner && !isAdmin) {
                return res.status(403).json({ error: "You do not have permission to delete this track." });
            }

            await Promise.all([
                storage.deleteObject(existing.original_key).catch(() => {}),
                storage.deleteObject(existing.stream_key).catch(() => {}),
                storage.deleteObject(existing.cover_key).catch(() => {}),
                storage.deleteObject(`spectrograms/${trackId}-log.jpg`).catch(() => {}),
                storage.deleteObject(`spectrograms/${trackId}-lin.jpg`).catch(() => {}),
                storage.deleteObject(`spectrograms/${trackId}-log.png`).catch(() => {}),
                storage.deleteObject(`spectrograms/${trackId}-lin.png`).catch(() => {}),
            ]);

            db.deleteTrack(trackId);
            res.json({ ok: true });
        } catch (err) {
            next(err);
        }
    });

    router.get("/:id/stream", async (req, res, next) => {
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const track = db.getTrackById(trackId);
            if (!track) {
                return res.status(404).json({ error: "Track not found." });
            }

            if (!canViewTrack(track, req.user)) {
                return res.status(403).json({ error: "This track is not publicly available." });
            }

            if (!track.stream_key) {
                return res.status(404).json({ error: "Audio stream is not ready yet." });
            }

            const obj = await storage.getStream(track.stream_key, req.headers.range);
            const isVideoStream = track.media_type === "video" || track.stream_key.endsWith(".mp4");
            res.status(obj.statusCode);
            res.setHeader("Content-Type", isVideoStream ? "video/mp4" : "audio/mpeg");
            res.setHeader("Accept-Ranges", "bytes");
            res.setHeader("Content-Disposition", "inline");
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (obj.contentLength != null) {
                res.setHeader("Content-Length", String(obj.contentLength));
            }
            if (obj.contentRange) {
                res.setHeader("Content-Range", obj.contentRange);
            }
            if (track.status === "approved") {
                res.setHeader("Cache-Control", "public, max-age=86400");
                res.removeHeader("CDN-Cache-Control");
                res.removeHeader("Cloudflare-CDN-Cache-Control");
                res.removeHeader("Pragma");
                res.removeHeader("Vary");
            } else {
                res.setHeader("Cache-Control", "private, no-store");
            }

            obj.stream.on("error", (streamErr) => {
                if (!res.headersSent) next(streamErr);
                else res.destroy();
            });
            pipeline(obj.stream, res, () => {});
        } catch (err) {
            if (err.statusCode === 416) {
                if (err.totalSize != null) {
                    res.setHeader("Content-Range", `bytes */${err.totalSize}`);
                }
                return res.status(416).end();
            }
            if (err.statusCode === 404) {
                return res.status(404).json({ error: "Audio stream not found." });
            }
            next(err);
        }
    });

    router.get("/:id/cover", async (req, res, next) => {
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const track = db.getTrackById(trackId);
            if (!track || !track.cover_key) {
                return res.status(404).json({ error: "Cover not found." });
            }

            if (!canViewTrack(track, req.user)) {
                return res.status(403).json({ error: "Cover is not publicly available." });
            }

            const obj = await storage.getStream(track.cover_key, null);
            res.status(200);
            res.setHeader("Content-Type", obj.contentType || "image/jpeg");
            if (obj.contentLength != null) {
                res.setHeader("Content-Length", String(obj.contentLength));
            }
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (track.status === "approved") {
                res.setHeader("Cache-Control", "public, max-age=86400");
                res.removeHeader("CDN-Cache-Control");
                res.removeHeader("Cloudflare-CDN-Cache-Control");
                res.removeHeader("Pragma");
                res.removeHeader("Vary");
            } else {
                res.setHeader("Cache-Control", "private, no-store");
            }
            pipeline(obj.stream, res, () => {});
        } catch (err) {
            if (err.statusCode === 404) {
                return res.status(404).json({ error: "Cover not found." });
            }
            next(err);
        }
    });

    router.get("/:id/spectrogram", async (req, res, next) => {
        try {
            const trackId = Number(req.params.id);
            if (!Number.isInteger(trackId) || trackId <= 0) {
                return res.status(400).json({ error: "Invalid track ID." });
            }

            const track = db.getTrackById(trackId);
            if (!track) {
                return res.status(404).json({ error: "Track not found." });
            }

            if (!canViewTrack(track, req.user)) {
                return res.status(403).json({ error: "Spectrogram is not publicly available." });
            }

            if (!track.original_key && !track.stream_key) {
                return res.status(404).json({ error: "Audio is not ready yet." });
            }

            const rawScale = String(req.query.scale || "log").toLowerCase();
            const scale = rawScale === "lin" || rawScale === "linear" ? "lin" : "log";
            const jpgKey = `spectrograms/${trackId}-${scale}.jpg`;
            const legacyPngKey = `spectrograms/${trackId}-${scale}.png`;

            let obj;
            let contentType = "image/jpeg";
            try {
                obj = await storage.getStream(jpgKey, null);
            } catch (err) {
                if (err.statusCode !== 404) throw err;
                try {
                    obj = await storage.getStream(legacyPngKey, null);
                    contentType = "image/png";
                } catch (legacyErr) {
                    if (legacyErr.statusCode !== 404) throw legacyErr;
                    const generatedKey = await ensureTrackSpectrogram({ track, scale, storage });
                    obj = await storage.getStream(generatedKey, null);
                    contentType = "image/jpeg";
                }
            }

            res.status(200);
            res.setHeader("Content-Type", contentType);
            if (obj.contentLength != null) {
                res.setHeader("Content-Length", String(obj.contentLength));
            }
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (track.status === "approved") {
                res.setHeader("Cache-Control", "public, max-age=86400");
                res.removeHeader("CDN-Cache-Control");
                res.removeHeader("Cloudflare-CDN-Cache-Control");
                res.removeHeader("Pragma");
                res.removeHeader("Vary");
            } else {
                res.setHeader("Cache-Control", "private, no-store");
            }
            pipeline(obj.stream, res, () => {});
        } catch (err) {
            if (err.statusCode === 404) {
                return res.status(404).json({ error: "Spectrogram not available." });
            }
            next(err);
        }
    });

    return router;
}
