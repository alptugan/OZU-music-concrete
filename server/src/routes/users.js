import express from "express";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import multer from "multer";
import { optimizeImageToJpeg } from "../audioPipeline.js";
import { pipeStorageStream } from "../storage.js";

const ALLOWED_IMAGE_EXT = new Map([
    ["image/jpeg", ".jpg"],
    ["image/jpg", ".jpg"],
    ["image/png", ".png"],
    ["image/webp", ".webp"],
]);

export function createUsersRouter({ config, db, storage, requireAuth }) {
    const router = express.Router();
    const uploadTmpDir = path.join(os.tmpdir(), "ozu-sonic-uploads");
    fs.mkdirSync(uploadTmpDir, { recursive: true });

    const avatarUpload = multer({
        dest: uploadTmpDir,
        limits: { fileSize: 5 * 1024 * 1024 },
        fileFilter: (_req, file, cb) => {
            if (ALLOWED_IMAGE_EXT.has(file.mimetype)) {
                cb(null, true);
            } else {
                cb(new Error("Avatar must be a JPEG, PNG, or WebP image."));
            }
        },
    });

    router.get("/:id", (req, res) => {
        const userId = Number(req.params.id);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(400).json({ error: "Invalid user ID." });
        }
        const user = db.getUserById(userId);
        if (!user) {
            return res.status(404).json({ error: "User not found." });
        }
        const approvedCount = db.getUserApprovedTrackCount(userId);
        res.json({ user: db.formatUserPublic(user, approvedCount) });
    });

    router.get("/:id/avatar", async (req, res, next) => {
        const userId = Number(req.params.id);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(400).json({ error: "Invalid user ID." });
        }
        const user = db.getUserById(userId);
        if (!user || !user.avatar_key) {
            return res.status(404).json({ error: "Avatar not found." });
        }

        try {
            const obj = await storage.getStream(user.avatar_key, null);
            res.status(200);
            res.setHeader("Content-Type", obj.contentType || "image/jpeg");
            if (obj.contentLength != null) {
                res.setHeader("Content-Length", String(obj.contentLength));
            }
            res.setHeader("Cache-Control", "public, max-age=86400");
            res.setHeader("X-Content-Type-Options", "nosniff");
            pipeStorageStream(obj.stream, res, `user ${userId} avatar`);
        } catch (err) {
            if (err.statusCode === 404) {
                return res.status(404).json({ error: "Avatar not found." });
            }
            next(err);
        }
    });

    router.patch("/me", requireAuth, avatarUpload.single("avatar"), async (req, res, next) => {
        const tempFile = req.file?.path;
        let optimizedAvatarPath = null;
        try {
            const rawName = req.body?.name ?? req.user.name;
            const name = String(rawName).trim();
            if (!name || name.length > 80) {
                return res.status(400).json({ error: "Display name must be between 1 and 80 characters." });
            }

            const bio = String(req.body?.bio ?? req.user.bio ?? "").trim().slice(0, 500);
            let avatarKey = null;

            if (req.file) {
                optimizedAvatarPath = `${req.file.path}.opt.jpg`;
                try {
                    await optimizeImageToJpeg(req.file.path, optimizedAvatarPath, { maxDimension: 512, quality: 4 });
                } catch {
                    return res.status(400).json({
                        error: "Invalid avatar image. Please upload a valid JPEG, PNG, or WebP image.",
                    });
                }
                avatarKey = `avatars/${req.user.id}.jpg`;
                if (req.user.avatar_key && req.user.avatar_key !== avatarKey) {
                    await storage.deleteObject(req.user.avatar_key).catch(() => {});
                }
                await storage.putFile(avatarKey, optimizedAvatarPath, "image/jpeg");
            }

            const updated = db.updateUserProfile(req.user.id, { name, bio, avatarKey });
            res.json({ user: db.formatUserSelf(updated) });
        } catch (err) {
            next(err);
        } finally {
            if (optimizedAvatarPath) {
                await fsp.rm(optimizedAvatarPath, { force: true }).catch(() => {});
            }
            if (tempFile) {
                await fsp.rm(tempFile, { force: true }).catch(() => {});
            }
        }
    });

    return router;
}
