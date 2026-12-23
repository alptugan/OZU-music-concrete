import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import multer from "multer";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { createStorage } from "./storage.js";
import { createAuthMiddleware } from "./auth.js";
import { cleanupStaleUnconfirmedTracks } from "./audioPipeline.js";
import { createAuthRouter } from "./routes/auth.js";
import { createUsersRouter } from "./routes/users.js";
import { createTracksRouter } from "./routes/tracks.js";
import { createAdminRouter } from "./routes/admin.js";
import { createPlaylistsRouter } from "./routes/playlists.js";

/**
 * Create the Express application and attached dependencies.
 */
export async function createApp(configOverrides = {}) {
    const config = loadConfig(configOverrides);
    const db = createDb(config.dbPath);
    const storage = createStorage(config);
    await storage.ensureBucket();
    cleanupStaleUnconfirmedTracks({ db, storage }).catch((err) => {
        console.warn("[server] Stale unconfirmed cleanup skipped:", err.message);
    });

    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json({ limit: "1mb" }));

    app.use("/api", (_req, res, next) => {
        res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
        res.setHeader("CDN-Cache-Control", "no-store");
        res.setHeader("Cloudflare-CDN-Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Vary", "Cookie");
        next();
    });

    const { attachUser, requireAuth, requireAdmin } = createAuthMiddleware({ config, db });
    app.use(attachUser);

    app.get("/api/health", (_req, res) => {
        res.json({
            ok: true,
            storageDriver: storage.driver,
        });
    });

    app.get("/api/tags", (_req, res) => {
        res.json({ tags: db.listTags().map((t) => t.name) });
    });

    app.use("/api/auth", createAuthRouter({ config, db }));
    app.use("/api/users", createUsersRouter({ config, db, storage, requireAuth }));
    app.use("/api/tracks", createTracksRouter({ config, db, storage, requireAuth }));
    app.use("/api/playlists", createPlaylistsRouter({ db, requireAuth, requireAdmin }));
    app.use("/api/admin", createAdminRouter({ config, db, storage, requireAuth, requireAdmin }));

    // Serve built frontend in production (or when frontend/dist exists)
    if (fs.existsSync(config.frontendDistDir)) {
        const setNoStoreHtmlHeaders = (res) => {
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
            res.setHeader("CDN-Cache-Control", "no-store");
            res.setHeader("Cloudflare-CDN-Cache-Control", "no-store");
        };

        app.use(
            "/assets",
            express.static(path.join(config.frontendDistDir, "assets"), {
                immutable: true,
                maxAge: "1y",
            }),
            (_req, res) => {
                setNoStoreHtmlHeaders(res);
                res.status(404).type("text/plain").send("Asset not found");
            },
        );

        app.use(
            express.static(config.frontendDistDir, {
                setHeaders(res, filePath) {
                    if (filePath.endsWith(".html")) {
                        setNoStoreHtmlHeaders(res);
                    }
                },
            }),
        );

        app.get("/about", (_req, res) => {
            const aboutPath = path.join(config.frontendDistDir, "about.html");
            setNoStoreHtmlHeaders(res);
            if (fs.existsSync(aboutPath)) return res.sendFile(aboutPath);
            res.status(404).send("Not found");
        });

        app.get("*", (req, res, next) => {
            if (req.path.startsWith("/api/") || req.path.startsWith("/assets/") || /\.[a-z0-9]{1,8}$/i.test(req.path)) {
                setNoStoreHtmlHeaders(res);
                return res.status(404).type("text/plain").send("Not found");
            }
            const indexPath = path.join(config.frontendDistDir, "index.html");
            setNoStoreHtmlHeaders(res);
            if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
            next();
        });
    }

    // Error handler
    app.use((err, _req, res, _next) => {
        if (err instanceof multer.MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                return res.status(413).json({
                    error: `Uploaded file exceeds the ${config.maxUploadMb} MB size limit.`,
                });
            }
            return res.status(400).json({ error: err.message });
        }

        if (err) {
            const status = err.statusCode || 400;
            if (status >= 500) {
                console.error("[server] Unexpected error:", err);
            }
            return res.status(status).json({ error: err.message || "Request failed." });
        }
    });

    return { app, config, db, storage };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
    const { app, config, db, storage } = await createApp();
    const server = app.listen(config.port, () => {
        console.log(
            `[server] ÖZÜ Sonic Chamber listening on ${config.baseUrl} (port ${config.port}, storage=${storage.driver})`,
        );
    });

    const shutdown = () => {
        server.close(() => {
            db.close();
            process.exit(0);
        });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}
