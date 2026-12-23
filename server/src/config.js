import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, "..");

let ephemeralDevSecret = null;

function getEphemeralDevSecret() {
    if (!ephemeralDevSecret) {
        ephemeralDevSecret = crypto.randomBytes(32).toString("hex");
        console.warn("[config] SESSION_SECRET is not set; using an ephemeral random secret for this process.");
    }
    return ephemeralDevSecret;
}

/**
 * Build runtime configuration from environment variables and optional overrides.
 */
export function loadConfig(overrides = {}) {
    const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? "development";
    const dataDir = path.resolve(overrides.dataDir ?? process.env.DATA_DIR ?? path.join(serverRoot, "data"));
    const dbPath = path.resolve(overrides.dbPath ?? process.env.DB_PATH ?? path.join(dataDir, "archive.db"));
    const baseUrl = (overrides.baseUrl ?? process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

    let sessionSecret = overrides.sessionSecret ?? process.env.SESSION_SECRET ?? "";
    if (!sessionSecret) {
        if (nodeEnv === "production") {
            throw new Error("SESSION_SECRET environment variable is required in production.");
        }
        sessionSecret = getEphemeralDevSecret();
    }

    const allowedDomainsRaw = overrides.allowedDomains ?? process.env.ALLOWED_DOMAINS ?? "ozu.edu.tr,ozyegin.edu.tr";
    const allowedDomains = Array.isArray(allowedDomainsRaw)
        ? allowedDomainsRaw.map((d) => d.trim().toLowerCase()).filter(Boolean)
        : String(allowedDomainsRaw)
              .split(",")
              .map((d) => d.trim().toLowerCase())
              .filter(Boolean);

    const adminEmailsRaw = overrides.adminEmails ?? process.env.ADMIN_EMAILS ?? "";
    const adminEmails =
        adminEmailsRaw instanceof Set
            ? adminEmailsRaw
            : new Set(
                  String(adminEmailsRaw)
                      .split(",")
                      .map((e) => e.trim().toLowerCase())
                      .filter(Boolean),
              );

    const s3Endpoint = overrides.s3?.endpoint ?? process.env.S3_ENDPOINT ?? "";
    const storageDriver = overrides.storageDriver ?? process.env.STORAGE_DRIVER ?? (s3Endpoint ? "s3" : "local");

    const maxUploadMb = Number(overrides.maxUploadMb ?? process.env.MAX_UPLOAD_MB ?? 250);

    return {
        port: Number(overrides.port ?? process.env.PORT ?? 3000),
        nodeEnv,
        baseUrl,
        serverRoot,
        dataDir,
        dbPath,
        sessionSecret,
        googleClientId: overrides.googleClientId ?? process.env.GOOGLE_CLIENT_ID ?? "",
        googleClientSecret: overrides.googleClientSecret ?? process.env.GOOGLE_CLIENT_SECRET ?? "",
        allowedDomains,
        adminEmails,
        devAuthBypass:
            overrides.devAuthBypass !== undefined
                ? Boolean(overrides.devAuthBypass)
                : process.env.DEV_AUTH_BYPASS === "true" && nodeEnv !== "production",
        storageDriver,
        s3: {
            endpoint: s3Endpoint,
            region: overrides.s3?.region ?? process.env.S3_REGION ?? "us-east-1",
            bucket: overrides.s3?.bucket ?? process.env.S3_BUCKET ?? "ozu-sonic-chamber",
            accessKeyId: overrides.s3?.accessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? "",
            secretAccessKey: overrides.s3?.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? "",
            forcePathStyle:
                overrides.s3?.forcePathStyle !== undefined
                    ? Boolean(overrides.s3.forcePathStyle)
                    : process.env.S3_FORCE_PATH_STYLE !== "false",
        },
        maxUploadMb,
        maxDirectVideoUploadMb: Number(
            overrides.maxDirectVideoUploadMb ?? process.env.MAX_DIRECT_VIDEO_UPLOAD_MB ?? maxUploadMb,
        ),
        maxVideoImportMb: Number(overrides.maxVideoImportMb ?? process.env.MAX_VIDEO_IMPORT_MB ?? maxUploadMb),
        maxCoverMb: Number(overrides.maxCoverMb ?? process.env.MAX_COVER_MB ?? 10),
        frontendDistDir: path.resolve(
            overrides.frontendDistDir ?? process.env.FRONTEND_DIST_DIR ?? path.resolve(serverRoot, "../frontend/dist"),
        ),
    };
}
