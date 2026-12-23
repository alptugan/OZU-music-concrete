import express from "express";

function parsePlaylistId(raw) {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
}

export function createPlaylistsRouter({ db, requireAuth, requireAdmin }) {
    const router = express.Router();

    // Public list of published kiosk playlists
    router.get("/", (_req, res) => {
        res.json({ playlists: db.listPublicPlaylists() });
    });

    // Authenticated list of manageable playlists (all for admin; assigned ones for editors)
    router.get("/manage", requireAuth, (req, res) => {
        const playlists = db.listManageablePlaylists(req.user);
        res.json({
            playlists,
            isAdmin: req.user.role === "admin",
        });
    });

    // Single playlist detail with ordered approved playable tracks
    router.get("/:id", (req, res) => {
        const playlistId = parsePlaylistId(req.params.id);
        if (!playlistId) {
            return res.status(400).json({ error: "Invalid playlist ID." });
        }

        const row = db.getPlaylistRowById(playlistId);
        if (!row) {
            return res.status(404).json({ error: "Playlist not found." });
        }

        const canEdit = db.canEditPlaylist(playlistId, req.user);
        if (!row.is_public && !canEdit) {
            return res.status(404).json({ error: "Playlist not found." });
        }

        const playlist = db.getPlaylistWithTracks(playlistId, { includeEditors: canEdit });
        res.json({
            playlist: {
                ...playlist,
                canEdit,
            },
        });
    });

    // Admin creates a new playlist
    router.post("/", requireAdmin, (req, res, next) => {
        try {
            const title = String(req.body?.title || "").trim();
            if (!title || title.length > 100) {
                return res.status(400).json({ error: "Playlist title is required (1–100 characters)." });
            }
            const description = String(req.body?.description || "").trim().slice(0, 500);
            const isPublic = req.body?.isPublic !== undefined ? Boolean(req.body.isPublic) : true;
            const preloadGapSec =
                req.body?.preloadGapSec !== undefined ? Number(req.body.preloadGapSec) : 4;
            if (!Number.isFinite(preloadGapSec) || preloadGapSec < 2 || preloadGapSec > 10) {
                return res.status(400).json({ error: "Preload gap must be between 2 and 10 seconds." });
            }

            const playlistId = db.createPlaylist({
                title,
                description,
                isPublic,
                preloadGapSec,
                createdBy: req.user.id,
            });

            try {
                if (Array.isArray(req.body?.trackIds)) {
                    db.setPlaylistItems(playlistId, req.body.trackIds);
                }
                if (Array.isArray(req.body?.editorIds)) {
                    db.setPlaylistEditors(playlistId, req.body.editorIds);
                }
            } catch (err) {
                db.deletePlaylist(playlistId);
                throw err;
            }

            const playlist = db.getPlaylistWithTracks(playlistId, { includeEditors: true });
            res.status(201).json({ playlist: { ...playlist, canEdit: true } });
        } catch (err) {
            next(err);
        }
    });

    // Admin or assigned editor updates playlist metadata, tracks, and (admin-only) editors
    router.patch("/:id", requireAuth, (req, res, next) => {
        try {
            const playlistId = parsePlaylistId(req.params.id);
            if (!playlistId) {
                return res.status(400).json({ error: "Invalid playlist ID." });
            }

            const existing = db.getPlaylistRowById(playlistId);
            if (!existing) {
                return res.status(404).json({ error: "Playlist not found." });
            }

            const isAdmin = req.user.role === "admin";
            if (!db.canEditPlaylist(playlistId, req.user)) {
                return res.status(403).json({ error: "You do not have permission to edit this playlist." });
            }

            if (!isAdmin && req.body?.editorIds !== undefined) {
                return res.status(403).json({ error: "Only administrators can change playlist editors." });
            }

            let title = undefined;
            if (req.body?.title !== undefined) {
                title = String(req.body.title).trim();
                if (!title || title.length > 100) {
                    return res.status(400).json({ error: "Playlist title is required (1–100 characters)." });
                }
            }

            const description =
                req.body?.description !== undefined ? String(req.body.description).trim().slice(0, 500) : undefined;
            const isPublic = req.body?.isPublic !== undefined ? Boolean(req.body.isPublic) : undefined;

            let preloadGapSec = undefined;
            if (req.body?.preloadGapSec !== undefined) {
                const parsedGap = Number(req.body.preloadGapSec);
                if (!Number.isFinite(parsedGap) || parsedGap < 2 || parsedGap > 10) {
                    return res.status(400).json({ error: "Preload gap must be between 2 and 10 seconds." });
                }
                preloadGapSec = parsedGap;
            }

            if (Array.isArray(req.body?.trackIds)) {
                db.setPlaylistItems(playlistId, req.body.trackIds);
            }
            if (isAdmin && Array.isArray(req.body?.editorIds)) {
                db.setPlaylistEditors(playlistId, req.body.editorIds);
            }

            db.updatePlaylist(playlistId, { title, description, isPublic, preloadGapSec });
            const playlist = db.getPlaylistWithTracks(playlistId, { includeEditors: true });
            res.json({ playlist: { ...playlist, canEdit: true } });
        } catch (err) {
            next(err);
        }
    });

    // Admin deletes a playlist
    router.delete("/:id", requireAdmin, (req, res) => {
        const playlistId = parsePlaylistId(req.params.id);
        if (!playlistId) {
            return res.status(400).json({ error: "Invalid playlist ID." });
        }
        const deleted = db.deletePlaylist(playlistId);
        if (!deleted) {
            return res.status(404).json({ error: "Playlist not found." });
        }
        res.json({ ok: true });
    });

    return router;
}
