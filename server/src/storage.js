import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pipeline } from "node:stream";
import {
    CreateBucketCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadBucketCommand,
    PutObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";

const IGNORED_STREAM_ERROR_CODES = new Set([
    "ERR_STREAM_PREMATURE_CLOSE",
    "ECONNRESET",
    "EPIPE",
    "ERR_STREAM_DESTROYED",
]);

/**
 * Pipe a storage Readable to an HTTP response, destroying both on disconnect/error
 * and logging unexpected non-disconnect failures.
 */
export function pipeStorageStream(stream, res, label = "stream") {
    pipeline(stream, res, (err) => {
        if (!err || IGNORED_STREAM_ERROR_CODES.has(err.code)) return;
        console.warn(`[storage] ${label} error:`, err.code || err.message);
    });
}

function guessContentType(key) {
    const ext = path.extname(key).toLowerCase();
    switch (ext) {
        case ".mp3":
            return "audio/mpeg";
        case ".wav":
            return "audio/wav";
        case ".ogg":
            return "audio/ogg";
        case ".flac":
            return "audio/flac";
        case ".m4a":
            return "audio/mp4";
        case ".aac":
            return "audio/aac";
        case ".webm":
            return "audio/webm";
        case ".jpg":
        case ".jpeg":
            return "image/jpeg";
        case ".png":
            return "image/png";
        case ".webp":
            return "image/webp";
        default:
            return "application/octet-stream";
    }
}

function parseSingleRange(rangeHeader, totalSize) {
    if (!rangeHeader || !rangeHeader.startsWith("bytes=")) return null;
    const spec = rangeHeader.slice("bytes=".length).split(",")[0].trim();
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match) return { invalid: true };

    const [, startStr, endStr] = match;
    if (startStr === "" && endStr === "") return { invalid: true };

    let start;
    let end;
    if (startStr === "") {
        const suffixLen = Number(endStr);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { invalid: true };
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
    } else {
        start = Number(startStr);
        end = endStr === "" ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
        return { invalid: true };
    }

    return { start, end };
}

function createLocalStorage(rootDir) {
    const baseDir = path.resolve(rootDir);

    function resolveKey(key) {
        const cleaned = key.replace(/^\/+/, "");
        const target = path.resolve(baseDir, cleaned);
        if (!target.startsWith(baseDir + path.sep) && target !== baseDir) {
            throw new Error("Invalid storage key");
        }
        return target;
    }

    return {
        driver: "local",
        async ensureBucket() {
            await fsp.mkdir(baseDir, { recursive: true });
        },
        async putFile(key, filePath, contentType) {
            const dest = resolveKey(key);
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.copyFile(filePath, dest);
            return { key, contentType: contentType || guessContentType(key) };
        },
        async putBuffer(key, buffer, contentType) {
            const dest = resolveKey(key);
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.writeFile(dest, buffer);
            return { key, contentType: contentType || guessContentType(key) };
        },
        async getStream(key, rangeHeader) {
            const target = resolveKey(key);
            let stat;
            try {
                stat = await fsp.stat(target);
            } catch (err) {
                if (err.code === "ENOENT") {
                    const notFound = new Error("Object not found");
                    notFound.statusCode = 404;
                    throw notFound;
                }
                throw err;
            }

            const totalSize = stat.size;
            const contentType = guessContentType(key);
            const parsed = parseSingleRange(rangeHeader, totalSize);

            if (parsed?.invalid) {
                const rangeErr = new Error("Requested range not satisfiable");
                rangeErr.statusCode = 416;
                rangeErr.totalSize = totalSize;
                throw rangeErr;
            }

            if (parsed) {
                const { start, end } = parsed;
                return {
                    statusCode: 206,
                    stream: fs.createReadStream(target, { start, end }),
                    contentType,
                    contentLength: end - start + 1,
                    contentRange: `bytes ${start}-${end}/${totalSize}`,
                    totalSize,
                };
            }

            return {
                statusCode: 200,
                stream: fs.createReadStream(target),
                contentType,
                contentLength: totalSize,
                contentRange: null,
                totalSize,
            };
        },
        async deleteObject(key) {
            if (!key) return;
            const target = resolveKey(key);
            await fsp.rm(target, { force: true });
        },
    };
}

function createS3Storage(s3Config) {
    if (!s3Config.endpoint || !s3Config.accessKeyId || !s3Config.secretAccessKey) {
        throw new Error("S3_ENDPOINT, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required when STORAGE_DRIVER=s3.");
    }

    const client = new S3Client({
        endpoint: s3Config.endpoint,
        region: s3Config.region || "us-east-1",
        forcePathStyle: s3Config.forcePathStyle !== false,
        credentials: {
            accessKeyId: s3Config.accessKeyId,
            secretAccessKey: s3Config.secretAccessKey,
        },
        requestHandler: {
            connectionTimeout: 10_000,
            socketTimeout: 60_000,
            requestTimeout: 120_000,
            throwOnRequestTimeout: true,
            httpAgent: new http.Agent({ keepAlive: true, maxSockets: 128 }),
            httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 128 }),
        },
    });
    const bucket = s3Config.bucket;

    return {
        driver: "s3",
        async ensureBucket() {
            try {
                await client.send(new HeadBucketCommand({ Bucket: bucket }));
            } catch (err) {
                const status = err?.$metadata?.httpStatusCode;
                if (status === 404 || err?.name === "NotFound" || err?.Code === "NoSuchBucket") {
                    try {
                        await client.send(new CreateBucketCommand({ Bucket: bucket }));
                    } catch (createErr) {
                        if (
                            createErr?.name !== "BucketAlreadyOwnedByYou" &&
                            createErr?.name !== "BucketAlreadyExists"
                        ) {
                            throw createErr;
                        }
                    }
                } else {
                    throw err;
                }
            }
        },
        async putFile(key, filePath, contentType) {
            const stat = await fsp.stat(filePath);
            const stream = fs.createReadStream(filePath);
            try {
                await client.send(
                    new PutObjectCommand({
                        Bucket: bucket,
                        Key: key,
                        Body: stream,
                        ContentLength: stat.size,
                        ContentType: contentType || guessContentType(key),
                    }),
                );
            } finally {
                if (!stream.destroyed) {
                    stream.destroy();
                }
            }
            return { key };
        },
        async putBuffer(key, buffer, contentType) {
            await client.send(
                new PutObjectCommand({
                    Bucket: bucket,
                    Key: key,
                    Body: buffer,
                    ContentLength: buffer.length,
                    ContentType: contentType || guessContentType(key),
                }),
            );
            return { key };
        },
        async getStream(key, rangeHeader) {
            try {
                const res = await client.send(
                    new GetObjectCommand({
                        Bucket: bucket,
                        Key: key,
                        ...(rangeHeader ? { Range: rangeHeader } : {}),
                    }),
                );

                return {
                    statusCode: res.ContentRange ? 206 : 200,
                    stream: res.Body,
                    contentType: res.ContentType || guessContentType(key),
                    contentLength: res.ContentLength ?? null,
                    contentRange: res.ContentRange ?? null,
                    totalSize: null,
                };
            } catch (err) {
                const status = err?.$metadata?.httpStatusCode;
                if (status === 404 || err?.name === "NoSuchKey") {
                    const notFound = new Error("Object not found");
                    notFound.statusCode = 404;
                    throw notFound;
                }
                if (status === 416 || err?.name === "InvalidRange") {
                    const rangeErr = new Error("Requested range not satisfiable");
                    rangeErr.statusCode = 416;
                    throw rangeErr;
                }
                throw err;
            }
        },
        async deleteObject(key) {
            if (!key) return;
            try {
                await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
            } catch (err) {
                if (err?.$metadata?.httpStatusCode !== 404) {
                    throw err;
                }
            }
        },
    };
}

export function createStorage(config) {
    if (config.storageDriver === "s3") {
        return createS3Storage(config.s3);
    }
    return createLocalStorage(path.join(config.dataDir, "storage"));
}
