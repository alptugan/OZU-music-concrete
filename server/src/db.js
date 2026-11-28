import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Initialize SQLite database and create schema if needed.
 */
export function createDb(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);

    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            google_sub TEXT UNIQUE,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            bio TEXT DEFAULT '',
            avatar_key TEXT,
            avatar_url TEXT,
            role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student', 'admin')),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS tracks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            artist_name TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            year INTEGER,
            tags_json TEXT NOT NULL DEFAULT '[]',
            original_key TEXT,
            original_filename TEXT,
            stream_key TEXT,
            cover_key TEXT,
            source_gdrive_url TEXT,
            duration REAL,
            peaks_json TEXT,
            status TEXT NOT NULL DEFAULT 'processing' CHECK(status IN ('processing', 'pending', 'approved', 'rejected', 'failed')),
            target_status TEXT NOT NULL DEFAULT 'pending' CHECK(target_status IN ('pending', 'approved')),
            review_note TEXT DEFAULT '',
            error_message TEXT DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status);
        CREATE INDEX IF NOT EXISTS idx_tracks_user_id ON tracks(user_id);
        CREATE INDEX IF NOT EXISTS idx_tracks_created_at ON tracks(created_at DESC);
    `);

    // Idempotent column migrations for existing databases
    const trackCols = new Set(db.prepare("PRAGMA table_info(tracks)").all().map((c) => c.name));
    if (!trackCols.has("lufs_integrated")) {
        db.exec("ALTER TABLE tracks ADD COLUMN lufs_integrated REAL;");
    }
    if (!trackCols.has("lufs_range")) {
        db.exec("ALTER TABLE tracks ADD COLUMN lufs_range REAL;");
    }
    if (!trackCols.has("true_peak_db")) {
        db.exec("ALTER TABLE tracks ADD COLUMN true_peak_db REAL;");
    }

    const stmts = {
        getUserById: db.prepare("SELECT * FROM users WHERE id = ?"),
        getUserBySub: db.prepare("SELECT * FROM users WHERE google_sub = ?"),
        getUserByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
        insertUser: db.prepare(`
            INSERT INTO users (google_sub, email, name, avatar_url, role)
            VALUES (?, ?, ?, ?, ?)
        `),
        updateUserAuth: db.prepare(`
            UPDATE users
            SET google_sub = COALESCE(?, google_sub),
                name = CASE WHEN name = '' THEN ? ELSE name END,
                avatar_url = COALESCE(?, avatar_url),
                role = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        updateUserProfile: db.prepare(`
            UPDATE users
            SET name = ?,
                bio = ?,
                avatar_key = COALESCE(?, avatar_key),
                updated_at = datetime('now')
            WHERE id = ?
        `),
        syncUserTracksArtistName: db.prepare(`
            UPDATE tracks
            SET artist_name = ?, updated_at = datetime('now')
            WHERE user_id = ?
        `),
        countUserApprovedTracks: db.prepare(`
            SELECT COUNT(*) AS count FROM tracks WHERE user_id = ? AND status = 'approved'
        `),
        listUsersWithStats: db.prepare(`
            SELECT u.*,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id) AS total_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'approved') AS approved_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'pending') AS pending_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'rejected') AS rejected_tracks
            FROM users u
            ORDER BY u.created_at DESC, u.id DESC
        `),

        insertTrack: db.prepare(`
            INSERT INTO tracks (
                user_id, artist_name, title, description, year, tags_json,
                original_filename, source_gdrive_url, lufs_integrated, status, target_status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?)
        `),
        getTrackById: db.prepare(`
            SELECT t.*, u.email AS uploader_email, u.avatar_key AS user_avatar_key, u.avatar_url AS user_avatar_url
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            WHERE t.id = ?
        `),
        getTrackByGdriveAndArtist: db.prepare(`
            SELECT * FROM tracks WHERE source_gdrive_url = ? AND artist_name = ? LIMIT 1
        `),
        listApprovedTracks: db.prepare(`
            SELECT t.*
            FROM tracks t
            WHERE t.status = 'approved'
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listUserTracks: db.prepare(`
            SELECT t.*
            FROM tracks t
            WHERE t.user_id = ?
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listAdminTracksAll: db.prepare(`
            SELECT t.*, u.email AS uploader_email
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listAdminTracksByStatus: db.prepare(`
            SELECT t.*, u.email AS uploader_email
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            WHERE t.status = ?
            ORDER BY t.created_at DESC, t.id DESC
        `),
        countTracksByStatus: db.prepare(`
            SELECT status, COUNT(*) AS count FROM tracks GROUP BY status
        `),
        updateTrackCover: db.prepare(`
            UPDATE tracks SET cover_key = ?, updated_at = datetime('now') WHERE id = ?
        `),
        updateTrackProcessed: db.prepare(`
            UPDATE tracks
            SET original_key = ?,
                stream_key = ?,
                duration = ?,
                peaks_json = ?,
                lufs_integrated = COALESCE(?, lufs_integrated),
                lufs_range = ?,
                true_peak_db = ?,
                status = ?,
                error_message = '',
                updated_at = datetime('now')
            WHERE id = ?
        `),
        updateTrackLoudness: db.prepare(`
            UPDATE tracks
            SET lufs_integrated = ?,
                lufs_range = ?,
                true_peak_db = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        listTracksMissingLufs: db.prepare(`
            SELECT * FROM tracks
            WHERE lufs_integrated IS NULL AND (original_key IS NOT NULL OR stream_key IS NOT NULL)
            ORDER BY id ASC
        `),
        updateTrackFailed: db.prepare(`
            UPDATE tracks
            SET status = 'failed',
                error_message = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        updateTrackMeta: db.prepare(`
            UPDATE tracks
            SET title = ?,
                description = ?,
                year = ?,
                tags_json = ?,
                artist_name = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        approveTrack: db.prepare(`
            UPDATE tracks
            SET status = 'approved',
                review_note = '',
                updated_at = datetime('now')
            WHERE id = ?
        `),
        rejectTrack: db.prepare(`
            UPDATE tracks
            SET status = 'rejected',
                review_note = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        resetTrackForRetry: db.prepare(`
            UPDATE tracks
            SET status = 'processing',
                error_message = '',
                updated_at = datetime('now')
            WHERE id = ?
        `),
        deleteTrack: db.prepare("DELETE FROM tracks WHERE id = ?"),
    };

    function parseJsonSafe(raw, fallback) {
        if (!raw) return fallback;
        try {
            return JSON.parse(raw);
        } catch {
            return fallback;
        }
    }

    function formatUserPublic(row, approvedCount) {
        if (!row) return null;
        return {
            id: row.id,
            name: row.name,
            bio: row.bio || "",
            avatarUrl: row.avatar_key ? `/api/users/${row.id}/avatar?v=${encodeURIComponent(row.updated_at || "")}` : row.avatar_url || null,
            role: row.role,
            createdAt: row.created_at,
            ...(approvedCount !== undefined ? { approvedTracksCount: approvedCount } : {}),
        };
    }

    function formatUserSelf(row) {
        if (!row) return null;
        return {
            ...formatUserPublic(row),
            email: row.email,
        };
    }

    function formatTrack(row, { includeOwnerDetails = false, includeAdminDetails = false } = {}) {
        if (!row) return null;
        const base = {
            id: row.id,
            userId: row.user_id ?? null,
            title: row.title,
            artist: row.artist_name,
            description: row.description || "",
            year: row.year ?? null,
            tags: parseJsonSafe(row.tags_json, []),
            duration: row.duration ?? null,
            peaks: parseJsonSafe(row.peaks_json, null),
            lufs: row.lufs_integrated ?? null,
            lufsRange: row.lufs_range ?? null,
            truePeak: row.true_peak_db ?? null,
            coverUrl: row.cover_key ? `/api/tracks/${row.id}/cover?v=${encodeURIComponent(row.updated_at || "")}` : null,
            streamUrl: row.stream_key ? `/api/tracks/${row.id}/stream` : null,
            status: row.status,
            createdAt: row.created_at,
        };

        if (includeOwnerDetails || includeAdminDetails) {
            base.reviewNote = row.review_note || "";
            base.errorMessage = row.error_message || "";
            base.sourceType = row.source_gdrive_url ? "gdrive" : "upload";
            base.originalFilename = row.original_filename || null;
            base.canRetry = Boolean(row.status === "failed" && row.source_gdrive_url);
        }

        if (includeAdminDetails) {
            base.uploaderEmail = row.uploader_email || null;
            base.sourceGdriveUrl = row.source_gdrive_url || null;
            base.hasOriginal = Boolean(row.original_key);
        }

        return base;
    }

    return {
        raw: db,
        close: () => db.close(),
        formatUserPublic,
        formatUserSelf,
        formatTrack,

        getUserById(id) {
            return stmts.getUserById.get(id);
        },

        getUserByEmail(email) {
            return stmts.getUserByEmail.get(email.toLowerCase());
        },

        upsertOAuthUser({ googleSub = null, email, name, avatarUrl = null, isAdmin = false }) {
            const normalizedEmail = email.trim().toLowerCase();
            let user = googleSub ? stmts.getUserBySub.get(googleSub) : null;
            if (!user) {
                user = stmts.getUserByEmail.get(normalizedEmail);
            }

            if (!user) {
                const role = isAdmin ? "admin" : "student";
                const info = stmts.insertUser.run(googleSub, normalizedEmail, name.trim() || normalizedEmail.split("@")[0], avatarUrl, role);
                return stmts.getUserById.get(Number(info.lastInsertRowid));
            }

            const nextRole = isAdmin ? "admin" : user.role;
            stmts.updateUserAuth.run(googleSub, name.trim() || normalizedEmail.split("@")[0], avatarUrl, nextRole, user.id);
            return stmts.getUserById.get(user.id);
        },

        ensureImportedUser({ email, name }) {
            const normalizedEmail = email.trim().toLowerCase();
            const existing = stmts.getUserByEmail.get(normalizedEmail);
            if (existing) return existing;
            const info = stmts.insertUser.run(null, normalizedEmail, name.trim(), null, "student");
            return stmts.getUserById.get(Number(info.lastInsertRowid));
        },

        updateUserProfile(userId, { name, bio, avatarKey = null }) {
            stmts.updateUserProfile.run(name, bio, avatarKey, userId);
            stmts.syncUserTracksArtistName.run(name, userId);
            return stmts.getUserById.get(userId);
        },

        getUserApprovedTrackCount(userId) {
            return stmts.countUserApprovedTracks.get(userId)?.count ?? 0;
        },

        listUsersWithStats() {
            return stmts.listUsersWithStats.all();
        },

        createTrack({
            userId,
            artistName,
            title,
            description = "",
            year = null,
            tags = [],
            originalFilename = null,
            sourceGdriveUrl = null,
            lufsIntegrated = null,
            targetStatus = "pending",
        }) {
            const info = stmts.insertTrack.run(
                userId,
                artistName,
                title,
                description,
                year,
                JSON.stringify(tags),
                originalFilename,
                sourceGdriveUrl,
                lufsIntegrated,
                targetStatus,
            );
            return stmts.getTrackById.get(Number(info.lastInsertRowid));
        },

        getTrackById(id) {
            return stmts.getTrackById.get(id);
        },

        getTrackByGdriveAndArtist(gdriveUrl, artistName) {
            return stmts.getTrackByGdriveAndArtist.get(gdriveUrl, artistName);
        },

        setTrackCover(trackId, coverKey) {
            stmts.updateTrackCover.run(coverKey, trackId);
            return stmts.getTrackById.get(trackId);
        },

        markTrackProcessed(
            trackId,
            { originalKey, streamKey, duration, peaks, lufsIntegrated = null, lufsRange = null, truePeakDb = null, status },
        ) {
            stmts.updateTrackProcessed.run(
                originalKey,
                streamKey,
                duration,
                JSON.stringify(peaks),
                lufsIntegrated,
                lufsRange,
                truePeakDb,
                status,
                trackId,
            );
            return stmts.getTrackById.get(trackId);
        },

        updateTrackLoudness(trackId, { lufsIntegrated = null, lufsRange = null, truePeakDb = null }) {
            stmts.updateTrackLoudness.run(lufsIntegrated, lufsRange, truePeakDb, trackId);
            return stmts.getTrackById.get(trackId);
        },

        listTracksMissingLufs() {
            return stmts.listTracksMissingLufs.all();
        },

        markTrackFailed(trackId, errorMessage) {
            stmts.updateTrackFailed.run(String(errorMessage || "Audio processing failed"), trackId);
            return stmts.getTrackById.get(trackId);
        },

        updateTrackMeta(trackId, { title, description, year, tags, artistName }) {
            stmts.updateTrackMeta.run(title, description, year, JSON.stringify(tags), artistName, trackId);
            return stmts.getTrackById.get(trackId);
        },

        approveTrack(trackId) {
            stmts.approveTrack.run(trackId);
            return stmts.getTrackById.get(trackId);
        },

        rejectTrack(trackId, note = "") {
            stmts.rejectTrack.run(note, trackId);
            return stmts.getTrackById.get(trackId);
        },

        resetTrackForRetry(trackId) {
            stmts.resetTrackForRetry.run(trackId);
            return stmts.getTrackById.get(trackId);
        },

        deleteTrack(trackId) {
            stmts.deleteTrack.run(trackId);
        },

        listApprovedTracks({ userId = null, tag = "", q = "" } = {}) {
            let rows = stmts.listApprovedTracks.all();
            if (userId !== null && userId !== undefined && userId !== "") {
                const uid = Number(userId);
                rows = rows.filter((r) => r.user_id === uid);
            }
            if (tag) {
                const targetTag = tag.trim().toLowerCase();
                rows = rows.filter((r) => parseJsonSafe(r.tags_json, []).some((t) => String(t).toLowerCase() === targetTag));
            }
            if (q) {
                const query = q.trim().toLowerCase();
                rows = rows.filter((r) => {
                    const tags = parseJsonSafe(r.tags_json, []).join(" ").toLowerCase();
                    return (
                        (r.title || "").toLowerCase().includes(query) ||
                        (r.artist_name || "").toLowerCase().includes(query) ||
                        (r.description || "").toLowerCase().includes(query) ||
                        tags.includes(query)
                    );
                });
            }
            return rows;
        },

        listUserTracks(userId) {
            return stmts.listUserTracks.all(userId);
        },

        listAdminTracks(status = "") {
            const rows = status ? stmts.listAdminTracksByStatus.all(status) : stmts.listAdminTracksAll.all();
            const countRows = stmts.countTracksByStatus.all();
            const counts = {
                processing: 0,
                pending: 0,
                approved: 0,
                rejected: 0,
                failed: 0,
            };
            for (const c of countRows) {
                if (c.status in counts) {
                    counts[c.status] = c.count;
                }
            }
            return { rows, counts };
        },
    };
}
