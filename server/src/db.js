import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { slugifyArtist } from "./gdriveFolder.js";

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

        CREATE TABLE IF NOT EXISTS tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS playlists (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            description TEXT DEFAULT '',
            is_public INTEGER NOT NULL DEFAULT 1,
            preload_gap_sec INTEGER NOT NULL DEFAULT 4,
            created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS playlist_items (
            playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
            track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            PRIMARY KEY (playlist_id, track_id)
        );
        CREATE INDEX IF NOT EXISTS idx_playlist_items_order ON playlist_items(playlist_id, position);

        CREATE TABLE IF NOT EXISTS playlist_editors (
            playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            PRIMARY KEY (playlist_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_playlist_editors_user ON playlist_editors(user_id);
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
    if (!trackCols.has("lufs_confirmed")) {
        db.exec("ALTER TABLE tracks ADD COLUMN lufs_confirmed INTEGER NOT NULL DEFAULT 1;");
    }
    if (!trackCols.has("featured")) {
        db.exec("ALTER TABLE tracks ADD COLUMN featured INTEGER NOT NULL DEFAULT 0;");
    }
    if (!trackCols.has("featured_at")) {
        db.exec("ALTER TABLE tracks ADD COLUMN featured_at TEXT;");
    }
    if (!trackCols.has("media_type")) {
        db.exec("ALTER TABLE tracks ADD COLUMN media_type TEXT NOT NULL DEFAULT 'audio';");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_tracks_featured ON tracks(featured, status);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_tracks_media_type ON tracks(media_type, status);");

    // Seed tags table from defaults and any existing track tags
    const seedTagStmt = db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)");
    const defaultTags = [
        "Music Concrete",
        "Soundscape",
        "Field Recording",
        "Acousmatic",
        "Social",
        "Political",
        "Environmental",
        "Cartoon",
        "Sci-Fi",
        "Documentary",
        "Voice-Over",
        "Foley",
        "Animation",
    ];
    for (const tag of defaultTags) {
        seedTagStmt.run(tag);
    }
    const existingTagRows = db.prepare("SELECT tags_json FROM tracks").all();
    for (const row of existingTagRows) {
        try {
            const arr = JSON.parse(row.tags_json || "[]");
            if (Array.isArray(arr)) {
                for (const t of arr) {
                    const clean = String(t).trim().slice(0, 32);
                    if (clean) seedTagStmt.run(clean);
                }
            }
        } catch {
            // ignore malformed JSON
        }
    }

    const stmts = {
        getUserById: db.prepare("SELECT * FROM users WHERE id = ?"),
        getUserBySub: db.prepare("SELECT * FROM users WHERE google_sub = ?"),
        getUserByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
        getUnclaimedImportedByEmail: db.prepare(`
            SELECT * FROM users
            WHERE email = ? AND google_sub IS NULL AND role = 'student'
        `),
        listUnclaimedImportedUsers: db.prepare(`
            SELECT * FROM users
            WHERE google_sub IS NULL AND role = 'student' AND email LIKE '%@imported.ozu.local'
        `),
        listRegisteredUsers: db.prepare(`
            SELECT * FROM users
            WHERE email NOT LIKE '%@imported.ozu.local'
        `),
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
        claimImportedUser: db.prepare(`
            UPDATE users
            SET google_sub = COALESCE(?, google_sub),
                email = ?,
                name = CASE WHEN name = '' THEN ? ELSE name END,
                avatar_url = COALESCE(?, avatar_url),
                role = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        reassignUserTracks: db.prepare(`
            UPDATE tracks
            SET user_id = ?,
                artist_name = ?,
                updated_at = datetime('now')
            WHERE user_id = ?
        `),
        updateMergedUserProfile: db.prepare(`
            UPDATE users
            SET bio = ?,
                avatar_key = ?,
                avatar_url = ?,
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
            SELECT COUNT(*) AS count FROM tracks WHERE user_id = ? AND status = 'approved' AND lufs_confirmed = 1
        `),
        listUsersWithStats: db.prepare(`
            SELECT u.*,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.lufs_confirmed = 1) AS total_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'approved' AND t.lufs_confirmed = 1) AS approved_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'pending' AND t.lufs_confirmed = 1) AS pending_tracks,
                (SELECT COUNT(*) FROM tracks t WHERE t.user_id = u.id AND t.status = 'rejected' AND t.lufs_confirmed = 1) AS rejected_tracks
            FROM users u
            ORDER BY u.created_at DESC, u.id DESC
        `),
        insertManualUser: db.prepare(`
            INSERT INTO users (google_sub, email, name, bio, role)
            VALUES (NULL, ?, ?, ?, ?)
        `),
        adminUpdateUser: db.prepare(`
            UPDATE users
            SET name = ?,
                email = ?,
                bio = ?,
                role = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        deleteUser: db.prepare("DELETE FROM users WHERE id = ?"),

        insertTrack: db.prepare(`
            INSERT INTO tracks (
                user_id, artist_name, title, description, year, tags_json,
                original_filename, source_gdrive_url, lufs_integrated, status, target_status, media_type, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, COALESCE(?, datetime('now')))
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
        getTrackByGdriveFileId: db.prepare(`
            SELECT * FROM tracks
            WHERE source_gdrive_url LIKE ? OR source_gdrive_url LIKE ?
            LIMIT 1
        `),
        listApprovedTracks: db.prepare(`
            SELECT t.*
            FROM tracks t
            WHERE t.status = 'approved' AND t.lufs_confirmed = 1
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listUserTracks: db.prepare(`
            SELECT t.*
            FROM tracks t
            WHERE t.user_id = ? AND t.lufs_confirmed = 1
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listAdminTracksAll: db.prepare(`
            SELECT t.*, u.email AS uploader_email
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            WHERE t.lufs_confirmed = 1
            ORDER BY t.created_at DESC, t.id DESC
        `),
        listAdminTracksByStatus: db.prepare(`
            SELECT t.*, u.email AS uploader_email
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            WHERE t.status = ? AND t.lufs_confirmed = 1
            ORDER BY t.created_at DESC, t.id DESC
        `),
        countTracksByStatus: db.prepare(`
            SELECT status, COUNT(*) AS count FROM tracks WHERE lufs_confirmed = 1 GROUP BY status
        `),
        listAdminFeaturedTracks: db.prepare(`
            SELECT t.*, u.email AS uploader_email
            FROM tracks t
            LEFT JOIN users u ON u.id = t.user_id
            WHERE t.status = 'approved' AND t.featured = 1 AND t.lufs_confirmed = 1
            ORDER BY t.featured_at DESC, t.created_at DESC, t.id DESC
        `),
        countFeaturedTracks: db.prepare(`
            SELECT COUNT(*) AS count
            FROM tracks
            WHERE status = 'approved' AND featured = 1 AND lufs_confirmed = 1
        `),
        setTrackFeatured: db.prepare(`
            UPDATE tracks
            SET featured = ?,
                featured_at = CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END,
                updated_at = datetime('now')
            WHERE id = ?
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
                lufs_confirmed = ?,
                media_type = COALESCE(?, media_type),
                error_message = '',
                updated_at = datetime('now')
            WHERE id = ?
        `),
        setTrackLufsConfirmed: db.prepare(`
            UPDATE tracks
            SET lufs_confirmed = ?,
                status = ?,
                updated_at = datetime('now')
            WHERE id = ?
        `),
        listStaleUnconfirmedTracks: db.prepare(`
            SELECT * FROM tracks
            WHERE lufs_confirmed = 0 AND updated_at < datetime('now', '-1 hour')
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
            WHERE lufs_confirmed = 1 AND lufs_integrated IS NULL AND (original_key IS NOT NULL OR stream_key IS NOT NULL)
            ORDER BY id ASC
        `),
        listTags: db.prepare("SELECT * FROM tags ORDER BY name COLLATE NOCASE ASC"),
        getTagById: db.prepare("SELECT * FROM tags WHERE id = ?"),
        getTagByName: db.prepare("SELECT * FROM tags WHERE name = ?"),
        insertTag: db.prepare("INSERT INTO tags (name) VALUES (?)"),
        updateTagName: db.prepare("UPDATE tags SET name = ? WHERE id = ?"),
        deleteTagById: db.prepare("DELETE FROM tags WHERE id = ?"),
        listAllTrackTags: db.prepare("SELECT id, tags_json FROM tracks"),
        updateTrackTagsJson: db.prepare("UPDATE tracks SET tags_json = ? WHERE id = ?"),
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
                user_id = COALESCE(?, user_id),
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
                featured = 0,
                featured_at = NULL,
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

    function isMultiTokenSlug(slug) {
        return Boolean(slug && slug.includes("."));
    }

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
            lufsConfirmed: Boolean(row.lufs_confirmed ?? 1),
            coverUrl: row.cover_key ? `/api/tracks/${row.id}/cover?v=${encodeURIComponent(row.updated_at || "")}` : null,
            streamUrl: row.stream_key ? `/api/tracks/${row.id}/stream` : null,
            status: row.status,
            mediaType: row.media_type === "video" ? "video" : "audio",
            featured: Boolean(row.featured),
            featuredAt: row.featured_at || null,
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
            const cleanName = name.trim() || normalizedEmail.split("@")[0];
            let user = googleSub ? stmts.getUserBySub.get(googleSub) : null;
            if (!user) {
                user = stmts.getUserByEmail.get(normalizedEmail);
            }

            if (!user) {
                const localPart = normalizedEmail.split("@")[0];
                let importedMatch = stmts.getUnclaimedImportedByEmail.get(`${localPart}@imported.ozu.local`);
                if (!importedMatch) {
                    const slugLocal = slugifyArtist(localPart);
                    if (slugLocal && slugLocal !== localPart) {
                        importedMatch = stmts.getUnclaimedImportedByEmail.get(`${slugLocal}@imported.ozu.local`);
                    }
                }
                if (!importedMatch) {
                    const targetNameSlug = slugifyArtist(cleanName);
                    if (isMultiTokenSlug(targetNameSlug)) {
                        const matches = stmts.listUnclaimedImportedUsers
                            .all()
                            .filter((row) => slugifyArtist(row.name) === targetNameSlug);
                        if (matches.length === 1) {
                            importedMatch = matches[0];
                        }
                    }
                }
                if (importedMatch) {
                    const nextRole = isAdmin ? "admin" : importedMatch.role;
                    stmts.claimImportedUser.run(
                        googleSub,
                        normalizedEmail,
                        cleanName,
                        avatarUrl,
                        nextRole,
                        importedMatch.id,
                    );
                    return stmts.getUserById.get(importedMatch.id);
                }
            }

            if (!user) {
                const role = isAdmin ? "admin" : "student";
                const info = stmts.insertUser.run(googleSub, normalizedEmail, cleanName, avatarUrl, role);
                return stmts.getUserById.get(Number(info.lastInsertRowid));
            }

            const nextRole = isAdmin ? "admin" : user.role;
            stmts.updateUserAuth.run(googleSub, cleanName, avatarUrl, nextRole, user.id);
            return stmts.getUserById.get(user.id);
        },

        ensureImportedUser({ email, name }) {
            const normalizedEmail = email.trim().toLowerCase();
            const existing = stmts.getUserByEmail.get(normalizedEmail);
            if (existing) return existing;

            if (normalizedEmail.endsWith("@imported.ozu.local")) {
                const localPart = normalizedEmail.slice(0, -"@imported.ozu.local".length);
                const registeredUsers = stmts.listRegisteredUsers.all();
                const exactMatches = registeredUsers.filter(
                    (u) => u.email === `${localPart}@ozu.edu.tr` || u.email === `${localPart}@ozyegin.edu.tr`,
                );
                if (exactMatches.length === 1) {
                    return exactMatches[0];
                }

                const targetNameSlug = slugifyArtist(name);
                if (isMultiTokenSlug(targetNameSlug)) {
                    const nameMatches = registeredUsers.filter((u) => slugifyArtist(u.name) === targetNameSlug);
                    if (nameMatches.length === 1) {
                        return nameMatches[0];
                    }
                }
            }

            const info = stmts.insertUser.run(null, normalizedEmail, name.trim(), null, "student");
            return stmts.getUserById.get(Number(info.lastInsertRowid));
        },

        mergeUsers(sourceUserId, targetUserId) {
            if (sourceUserId === targetUserId) {
                const err = new Error("Source and target user must be different.");
                err.statusCode = 400;
                throw err;
            }
            const source = stmts.getUserById.get(sourceUserId);
            const target = stmts.getUserById.get(targetUserId);
            if (!source || !target) {
                const err = new Error("User not found.");
                err.statusCode = 404;
                throw err;
            }
            if (source.google_sub && !target.google_sub) {
                const err = new Error(
                    "Cannot merge a Google OZU account into an unlinked or imported account. Keep the Google OZU account as the target instead.",
                );
                err.statusCode = 400;
                throw err;
            }

            let movedTracks = 0;
            let avatarKeyToDelete = null;

            db.exec("BEGIN");
            try {
                const moveInfo = stmts.reassignUserTracks.run(target.id, target.name, source.id);
                movedTracks = Number(moveInfo.changes || 0);

                const nextBio = target.bio?.trim() ? target.bio : source.bio || "";
                const keepSourceAvatarKey = Boolean(!target.avatar_key && !target.avatar_url && source.avatar_key);
                const nextAvatarKey = target.avatar_key || (keepSourceAvatarKey ? source.avatar_key : null);
                const nextAvatarUrl = target.avatar_url || source.avatar_url || null;
                avatarKeyToDelete = source.avatar_key && !keepSourceAvatarKey ? source.avatar_key : null;

                if (
                    nextBio !== (target.bio || "") ||
                    nextAvatarKey !== (target.avatar_key ?? null) ||
                    nextAvatarUrl !== (target.avatar_url ?? null)
                ) {
                    stmts.updateMergedUserProfile.run(nextBio, nextAvatarKey, nextAvatarUrl, target.id);
                }

                stmts.deleteUser.run(source.id);
                db.exec("COMMIT");
            } catch (err) {
                db.exec("ROLLBACK");
                throw err;
            }

            return {
                user: stmts.getUserById.get(target.id),
                movedTracks,
                deletedUserId: source.id,
                avatarKeyToDelete,
            };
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

        createManualUser({ email, name, bio = "", role = "student" }) {
            const normalizedEmail = email.trim().toLowerCase();
            if (stmts.getUserByEmail.get(normalizedEmail)) {
                const err = new Error("A user with this email already exists.");
                err.statusCode = 409;
                throw err;
            }
            const info = stmts.insertManualUser.run(normalizedEmail, name.trim(), bio.trim(), role);
            return stmts.getUserById.get(Number(info.lastInsertRowid));
        },

        adminUpdateUser(userId, { name, email, bio, role }) {
            const normalizedEmail = email.trim().toLowerCase();
            const existingByEmail = stmts.getUserByEmail.get(normalizedEmail);
            if (existingByEmail && existingByEmail.id !== userId) {
                const err = new Error("Another user already uses this email address.");
                err.statusCode = 409;
                throw err;
            }
            stmts.adminUpdateUser.run(name.trim(), normalizedEmail, bio.trim(), role, userId);
            stmts.syncUserTracksArtistName.run(name.trim(), userId);
            return stmts.getUserById.get(userId);
        },

        deleteUser(userId) {
            stmts.deleteUser.run(userId);
        },

        listUserTracksAdmin(userId) {
            return stmts.listUserTracks.all(userId);
        },

        listTags() {
            const tagRows = stmts.listTags.all();
            const counts = new Map();
            for (const row of stmts.listAllTrackTags.all()) {
                for (const t of parseJsonSafe(row.tags_json, [])) {
                    const key = String(t).trim().toLowerCase();
                    if (key) counts.set(key, (counts.get(key) || 0) + 1);
                }
            }
            return tagRows.map((t) => ({
                id: t.id,
                name: t.name,
                trackCount: counts.get(t.name.toLowerCase()) || 0,
                createdAt: t.created_at,
            }));
        },

        createTag(name) {
            const clean = String(name || "").trim().slice(0, 32);
            if (!clean) {
                const err = new Error("Tag name is required.");
                err.statusCode = 400;
                throw err;
            }
            if (stmts.getTagByName.get(clean)) {
                const err = new Error("Tag already exists.");
                err.statusCode = 409;
                throw err;
            }
            const info = stmts.insertTag.run(clean);
            return stmts.getTagById.get(Number(info.lastInsertRowid));
        },

        renameTag(tagId, newName) {
            const existing = stmts.getTagById.get(tagId);
            if (!existing) {
                const err = new Error("Tag not found.");
                err.statusCode = 404;
                throw err;
            }
            const clean = String(newName || "").trim().slice(0, 32);
            if (!clean) {
                const err = new Error("Tag name is required.");
                err.statusCode = 400;
                throw err;
            }
            const collision = stmts.getTagByName.get(clean);
            if (collision && collision.id !== tagId) {
                const err = new Error("Another tag already uses this name.");
                err.statusCode = 409;
                throw err;
            }
            const oldLower = existing.name.toLowerCase();
            stmts.updateTagName.run(clean, tagId);
            for (const row of stmts.listAllTrackTags.all()) {
                const arr = parseJsonSafe(row.tags_json, []);
                let changed = false;
                const next = [];
                const seen = new Set();
                for (const item of arr) {
                    const val = String(item).trim();
                    const replaced = val.toLowerCase() === oldLower ? clean : val;
                    if (replaced && !seen.has(replaced.toLowerCase())) {
                        seen.add(replaced.toLowerCase());
                        next.push(replaced);
                    }
                    if (val.toLowerCase() === oldLower && val !== clean) changed = true;
                }
                if (changed) {
                    stmts.updateTrackTagsJson.run(JSON.stringify(next), row.id);
                }
            }
            return stmts.getTagById.get(tagId);
        },

        deleteTag(tagId) {
            const existing = stmts.getTagById.get(tagId);
            if (!existing) {
                const err = new Error("Tag not found.");
                err.statusCode = 404;
                throw err;
            }
            const oldLower = existing.name.toLowerCase();
            stmts.deleteTagById.run(tagId);
            for (const row of stmts.listAllTrackTags.all()) {
                const arr = parseJsonSafe(row.tags_json, []);
                const next = arr.filter((t) => String(t).trim().toLowerCase() !== oldLower);
                if (next.length !== arr.length) {
                    stmts.updateTrackTagsJson.run(JSON.stringify(next), row.id);
                }
            }
        },

        ensureTagsExist(tags) {
            for (const t of tags || []) {
                const clean = String(t).trim().slice(0, 32);
                if (clean) seedTagStmt.run(clean);
            }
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
            mediaType = "audio",
            createdAt = null,
        }) {
            const safeMediaType = mediaType === "video" ? "video" : "audio";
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
                safeMediaType,
                createdAt,
            );
            return stmts.getTrackById.get(Number(info.lastInsertRowid));
        },

        getTrackById(id) {
            return stmts.getTrackById.get(id);
        },

        getTrackByGdriveAndArtist(gdriveUrl, artistName) {
            return stmts.getTrackByGdriveAndArtist.get(gdriveUrl, artistName);
        },

        getTrackByGdriveFileId(fileId) {
            const cleanId = String(fileId || "").trim();
            if (!cleanId) return null;
            return stmts.getTrackByGdriveFileId.get(`%/file/d/${cleanId}%`, `%id=${cleanId}%`);
        },

        setTrackCover(trackId, coverKey) {
            stmts.updateTrackCover.run(coverKey, trackId);
            return stmts.getTrackById.get(trackId);
        },

        markTrackProcessed(
            trackId,
            {
                originalKey,
                streamKey,
                duration,
                peaks,
                lufsIntegrated = null,
                lufsRange = null,
                truePeakDb = null,
                status,
                lufsConfirmed = 1,
                mediaType = null,
            },
        ) {
            const safeMediaType = mediaType === "video" ? "video" : mediaType === "audio" ? "audio" : null;
            stmts.updateTrackProcessed.run(
                originalKey,
                streamKey,
                duration,
                JSON.stringify(peaks),
                lufsIntegrated,
                lufsRange,
                truePeakDb,
                status,
                lufsConfirmed ? 1 : 0,
                safeMediaType,
                trackId,
            );
            return stmts.getTrackById.get(trackId);
        },

        setTrackLufsConfirmed(trackId, confirmed, status) {
            stmts.setTrackLufsConfirmed.run(confirmed ? 1 : 0, status, trackId);
            return stmts.getTrackById.get(trackId);
        },

        listStaleUnconfirmedTracks() {
            return stmts.listStaleUnconfirmedTracks.all();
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

        updateTrackMeta(trackId, { title, description, year, tags, artistName, userId = null }) {
            stmts.updateTrackMeta.run(title, description, year, JSON.stringify(tags), artistName, userId ?? null, trackId);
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

        setTrackFeatured(trackId, featured) {
            const flag = featured ? 1 : 0;
            stmts.setTrackFeatured.run(flag, flag, trackId);
            return stmts.getTrackById.get(trackId);
        },

        resetTrackForRetry(trackId) {
            stmts.resetTrackForRetry.run(trackId);
            return stmts.getTrackById.get(trackId);
        },

        deleteTrack(trackId) {
            stmts.deleteTrack.run(trackId);
        },

        queryApprovedTracks({ userId = null, tags = [], years = [], q = "", featured = false, mediaType = "", limit = null, offset = 0 } = {}) {
            let baseRows = stmts.listApprovedTracks.all();
            if (userId !== null && userId !== undefined && userId !== "") {
                const uid = Number(userId);
                baseRows = baseRows.filter((r) => r.user_id === uid);
            }

            const normMedia = mediaType === "video" || mediaType === "audio" ? mediaType : "";
            if (normMedia) {
                baseRows = baseRows.filter((r) => (r.media_type === "video" ? "video" : "audio") === normMedia);
            }

            const totalApproved = baseRows.length;
            const allFeaturedRows = baseRows.filter((r) => Boolean(r.featured));
            const facetSourceRows = featured ? allFeaturedRows : baseRows;

            const countTagsForRows = (sourceRows) => {
                const counts = Object.create(null);
                const canonicalName = new Map();
                for (const row of sourceRows) {
                    const seenInTrack = new Set();
                    for (const t of parseJsonSafe(row.tags_json, [])) {
                        const clean = String(t || "").trim();
                        if (!clean) continue;
                        const key = clean.toLowerCase();
                        if (seenInTrack.has(key)) continue;
                        seenInTrack.add(key);
                        const label = canonicalName.get(key) || clean;
                        if (!canonicalName.has(key)) canonicalName.set(key, label);
                        counts[label] = (counts[label] || 0) + 1;
                    }
                }
                return counts;
            };

            const archiveTagCounts = countTagsForRows(baseRows);
            const tagCounts = featured ? countTagsForRows(facetSourceRows) : archiveTagCounts;

            const facetYearSet = new Set();
            for (const row of facetSourceRows) {
                const yr = Number(row.year);
                if (Number.isInteger(yr) && yr >= 1900 && yr <= 2100) {
                    facetYearSet.add(yr);
                }
            }
            const facets = {
                totalApproved,
                totalFeatured: allFeaturedRows.length,
                tags: Object.keys(tagCounts).sort((a, b) => a.localeCompare(b)),
                tagCounts,
                archiveTagCounts,
                years: Array.from(facetYearSet).sort((a, b) => b - a),
            };

            let filtered = baseRows;
            if (featured) {
                filtered = [...allFeaturedRows].sort((a, b) => {
                    const timeA = a.featured_at || a.created_at || "";
                    const timeB = b.featured_at || b.created_at || "";
                    if (timeB !== timeA) return timeB.localeCompare(timeA);
                    return b.id - a.id;
                });
            }

            const normalizedTags = (Array.isArray(tags) ? tags : [])
                .map((t) => String(t || "").trim().toLowerCase())
                .filter(Boolean);
            if (normalizedTags.length > 0) {
                const tagTargetSet = new Set(normalizedTags);
                filtered = filtered.filter((r) =>
                    parseJsonSafe(r.tags_json, []).some((t) => tagTargetSet.has(String(t).trim().toLowerCase())),
                );
            }

            const normalizedYears = (Array.isArray(years) ? years : [])
                .map((y) => Number(y))
                .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100);
            if (normalizedYears.length > 0) {
                const yearSet = new Set(normalizedYears);
                filtered = filtered.filter((r) => yearSet.has(Number(r.year)));
            }

            if (q) {
                const query = String(q).trim().toLowerCase();
                if (query) {
                    filtered = filtered.filter((r) => {
                        const rowTags = parseJsonSafe(r.tags_json, []).join(" ").toLowerCase();
                        return (
                            (r.title || "").toLowerCase().includes(query) ||
                            (r.artist_name || "").toLowerCase().includes(query) ||
                            (r.description || "").toLowerCase().includes(query) ||
                            String(r.year || "").includes(query) ||
                            rowTags.includes(query)
                        );
                    });
                }
            }

            const total = filtered.length;
            const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
            const hasLimit = Number.isInteger(limit) && limit > 0;
            const rows = hasLimit ? filtered.slice(safeOffset, safeOffset + limit) : filtered.slice(safeOffset);
            const nextOffset = safeOffset + rows.length;
            const hasMore = hasLimit ? nextOffset < total : false;

            return {
                rows,
                total,
                hasMore,
                nextOffset,
                facets,
            };
        },

        listApprovedTracks({ userId = null, tag = "", q = "" } = {}) {
            const tags = tag ? [tag] : [];
            return this.queryApprovedTracks({ userId, tags, q }).rows;
        },

        listUserTracks(userId) {
            return stmts.listUserTracks.all(userId);
        },

        listAdminTracks(status = "", mediaType = "") {
            const normMedia = mediaType === "video" || mediaType === "audio" ? mediaType : "";
            const allVisible = stmts.listAdminTracksAll.all();
            const scopedAll = normMedia
                ? allVisible.filter((r) => (r.media_type === "video" ? "video" : "audio") === normMedia)
                : allVisible;

            const rawRows =
                status === "featured"
                    ? stmts.listAdminFeaturedTracks.all()
                    : status
                      ? stmts.listAdminTracksByStatus.all(status)
                      : allVisible;
            const rows = normMedia
                ? rawRows.filter((r) => (r.media_type === "video" ? "video" : "audio") === normMedia)
                : rawRows;

            const counts = {
                processing: 0,
                pending: 0,
                approved: 0,
                featured: 0,
                rejected: 0,
                failed: 0,
            };
            for (const row of scopedAll) {
                if (row.status in counts) {
                    counts[row.status]++;
                }
                if (row.status === "approved" && row.featured) {
                    counts.featured++;
                }
            }
            return { rows, counts };
        },

        // --- Kiosk Playlists ---
        isPlaylistEditor(playlistId, userId) {
            if (!userId) return false;
            const row = db
                .prepare("SELECT 1 AS ok FROM playlist_editors WHERE playlist_id = ? AND user_id = ?")
                .get(playlistId, userId);
            return Boolean(row);
        },

        canEditPlaylist(playlistId, user) {
            if (!user) return false;
            if (user.role === "admin") return true;
            return this.isPlaylistEditor(playlistId, user.id);
        },

        getPlaylistRowById(playlistId) {
            return db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId);
        },

        getPlaylistEditors(playlistId) {
            return db
                .prepare(
                    `SELECT u.id, u.name, u.email, u.role
                     FROM playlist_editors pe
                     JOIN users u ON u.id = pe.user_id
                     WHERE pe.playlist_id = ?
                     ORDER BY u.name COLLATE NOCASE ASC`,
                )
                .all(playlistId);
        },

        _formatPlaylistSummary(row, { includeEditors = false } = {}) {
            if (!row) return null;
            const approvedItems = db
                .prepare(
                    `SELECT t.id, t.media_type, t.duration, t.cover_key, t.updated_at
                     FROM playlist_items pi
                     JOIN tracks t ON t.id = pi.track_id
                     WHERE pi.playlist_id = ? AND t.status = 'approved' AND t.stream_key IS NOT NULL
                     ORDER BY pi.position ASC`,
                )
                .all(row.id);

            let audioCount = 0;
            let videoCount = 0;
            let totalDuration = 0;
            let coverUrl = null;
            for (const item of approvedItems) {
                if (item.media_type === "video") videoCount++;
                else audioCount++;
                if (typeof item.duration === "number" && Number.isFinite(item.duration) && item.duration > 0) {
                    totalDuration += item.duration;
                }
                if (!coverUrl && item.cover_key) {
                    coverUrl = `/api/tracks/${item.id}/cover?v=${encodeURIComponent(item.updated_at || "")}`;
                }
            }

            const result = {
                id: row.id,
                title: row.title,
                description: row.description || "",
                isPublic: Boolean(row.is_public),
                preloadGapSec: Math.min(10, Math.max(2, Number(row.preload_gap_sec) || 4)),
                createdBy: row.created_by ?? null,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                trackCount: approvedItems.length,
                audioCount,
                videoCount,
                totalDuration: Math.round(totalDuration * 10) / 10,
                coverUrl,
            };

            if (includeEditors) {
                result.editors = this.getPlaylistEditors(row.id);
            }
            return result;
        },

        listPublicPlaylists() {
            const rows = db
                .prepare("SELECT * FROM playlists WHERE is_public = 1 ORDER BY updated_at DESC, id DESC")
                .all();
            return rows.map((row) => this._formatPlaylistSummary(row, { includeEditors: false }));
        },

        listManageablePlaylists(user) {
            if (!user) return [];
            const rows =
                user.role === "admin"
                    ? db.prepare("SELECT * FROM playlists ORDER BY updated_at DESC, id DESC").all()
                    : db
                          .prepare(
                              `SELECT p.*
                               FROM playlists p
                               JOIN playlist_editors pe ON pe.playlist_id = p.id
                               WHERE pe.user_id = ?
                               ORDER BY p.updated_at DESC, p.id DESC`,
                          )
                          .all(user.id);
            return rows.map((row) => this._formatPlaylistSummary(row, { includeEditors: true }));
        },

        getPlaylistWithTracks(playlistId, { includeEditors = false } = {}) {
            const row = db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId);
            if (!row) return null;

            const trackRows = db
                .prepare(
                    `SELECT t.*, pi.position AS playlist_position
                     FROM playlist_items pi
                     JOIN tracks t ON t.id = pi.track_id
                     WHERE pi.playlist_id = ? AND t.status = 'approved' AND t.stream_key IS NOT NULL
                     ORDER BY pi.position ASC`,
                )
                .all(playlistId);

            const tracks = trackRows.map((tr) => ({
                ...formatTrack(tr),
                position: tr.playlist_position,
            }));

            let audioCount = 0;
            let videoCount = 0;
            let totalDuration = 0;
            let coverUrl = null;
            for (const tr of tracks) {
                if (tr.mediaType === "video") videoCount++;
                else audioCount++;
                if (typeof tr.duration === "number" && Number.isFinite(tr.duration) && tr.duration > 0) {
                    totalDuration += tr.duration;
                }
                if (!coverUrl && tr.coverUrl) {
                    coverUrl = tr.coverUrl;
                }
            }

            const result = {
                id: row.id,
                title: row.title,
                description: row.description || "",
                isPublic: Boolean(row.is_public),
                preloadGapSec: Math.min(10, Math.max(2, Number(row.preload_gap_sec) || 4)),
                createdBy: row.created_by ?? null,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                trackCount: tracks.length,
                audioCount,
                videoCount,
                totalDuration: Math.round(totalDuration * 10) / 10,
                coverUrl,
                tracks,
            };

            if (includeEditors) {
                result.editors = this.getPlaylistEditors(row.id);
            }
            return result;
        },

        createPlaylist({ title, description = "", isPublic = true, preloadGapSec = 4, createdBy = null }) {
            const gap = Math.min(10, Math.max(2, Math.round(Number(preloadGapSec) || 4)));
            const info = db
                .prepare(
                    `INSERT INTO playlists (title, description, is_public, preload_gap_sec, created_by)
                     VALUES (?, ?, ?, ?, ?)`,
                )
                .run(String(title).trim(), String(description || "").trim(), isPublic ? 1 : 0, gap, createdBy ?? null);
            return Number(info.lastInsertRowid);
        },

        updatePlaylist(playlistId, { title, description, isPublic, preloadGapSec }) {
            const existing = db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId);
            if (!existing) return null;
            const nextTitle = title !== undefined ? String(title).trim() : existing.title;
            const nextDesc = description !== undefined ? String(description).trim() : existing.description;
            const nextPublic = isPublic !== undefined ? (isPublic ? 1 : 0) : existing.is_public;
            const nextGap =
                preloadGapSec !== undefined
                    ? Math.min(10, Math.max(2, Math.round(Number(preloadGapSec) || 4)))
                    : existing.preload_gap_sec;
            db.prepare(
                `UPDATE playlists
                 SET title = ?, description = ?, is_public = ?, preload_gap_sec = ?, updated_at = datetime('now')
                 WHERE id = ?`,
            ).run(nextTitle, nextDesc, nextPublic, nextGap, playlistId);
            return db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId);
        },

        deletePlaylist(playlistId) {
            const info = db.prepare("DELETE FROM playlists WHERE id = ?").run(playlistId);
            return info.changes > 0;
        },

        setPlaylistItems(playlistId, trackIds = []) {
            const uniqueIds = [];
            const seen = new Set();
            for (const raw of Array.isArray(trackIds) ? trackIds : []) {
                const id = Number(raw);
                if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
                seen.add(id);
                uniqueIds.push(id);
            }

            if (uniqueIds.length > 0) {
                const checkStmt = db.prepare("SELECT id, status, stream_key FROM tracks WHERE id = ?");
                for (const id of uniqueIds) {
                    const tr = checkStmt.get(id);
                    if (!tr || tr.status !== "approved" || !tr.stream_key) {
                        const err = new Error("Only approved playable tracks can be added to a playlist.");
                        err.statusCode = 400;
                        throw err;
                    }
                }
            }

            const deleteStmt = db.prepare("DELETE FROM playlist_items WHERE playlist_id = ?");
            const insertStmt = db.prepare(
                "INSERT INTO playlist_items (playlist_id, track_id, position) VALUES (?, ?, ?)",
            );
            const touchStmt = db.prepare("UPDATE playlists SET updated_at = datetime('now') WHERE id = ?");

            db.exec("BEGIN");
            try {
                deleteStmt.run(playlistId);
                uniqueIds.forEach((trackId, pos) => {
                    insertStmt.run(playlistId, trackId, pos);
                });
                touchStmt.run(playlistId);
                db.exec("COMMIT");
            } catch (err) {
                db.exec("ROLLBACK");
                throw err;
            }
        },

        setPlaylistEditors(playlistId, userIds = []) {
            const uniqueIds = [];
            const seen = new Set();
            for (const raw of Array.isArray(userIds) ? userIds : []) {
                const id = Number(raw);
                if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
                if (!stmts.getUserById.get(id)) {
                    const err = new Error("One or more selected editor accounts do not exist.");
                    err.statusCode = 400;
                    throw err;
                }
                seen.add(id);
                uniqueIds.push(id);
            }

            const deleteStmt = db.prepare("DELETE FROM playlist_editors WHERE playlist_id = ?");
            const insertStmt = db.prepare("INSERT INTO playlist_editors (playlist_id, user_id) VALUES (?, ?)");
            const touchStmt = db.prepare("UPDATE playlists SET updated_at = datetime('now') WHERE id = ?");

            db.exec("BEGIN");
            try {
                deleteStmt.run(playlistId);
                for (const userId of uniqueIds) {
                    insertStmt.run(playlistId, userId);
                }
                touchStmt.run(playlistId);
                db.exec("COMMIT");
            } catch (err) {
                db.exec("ROLLBACK");
                throw err;
            }
        },
    };
}
