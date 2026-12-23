import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Extract Google Drive file ID from supported Google Drive URL formats.
 * Rejects any non-Google-Drive URL to prevent SSRF.
 */
export function extractGDriveFileId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "drive.google.com" && host !== "drive.usercontent.google.com") {
        return null;
    }

    const fileMatch = parsed.pathname.match(/^\/file\/d\/([\w-]+)/);
    if (fileMatch) return fileMatch[1];

    const idParam = parsed.searchParams.get("id");
    if (idParam && /^[\w-]+$/.test(idParam)) {
        return idParam;
    }

    return null;
}

function extFromContentDisposition(header) {
    if (!header) return null;
    const match = /filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i.exec(header);
    if (!match) return null;
    const ext = path.extname(match[1].trim()).toLowerCase();
    return ext && /^\.[a-z0-9]{2,5}$/.test(ext) ? ext : null;
}

export const VIDEO_FILE_EXTS = new Set([".mp4", ".mov", ".m4v", ".mkv"]);
const ATTACHED_PIC_CODECS = new Set(["mjpeg", "png", "bmp", "webp", "gif"]);

function extFromMimeType(mime) {
    const clean = (mime || "").split(";")[0].trim().toLowerCase();
    switch (clean) {
        case "audio/mpeg":
        case "audio/mp3":
            return ".mp3";
        case "audio/wav":
        case "audio/x-wav":
        case "audio/wave":
            return ".wav";
        case "audio/flac":
        case "audio/x-flac":
            return ".flac";
        case "audio/ogg":
            return ".ogg";
        case "audio/mp4":
        case "audio/x-m4a":
            return ".m4a";
        case "audio/aac":
            return ".aac";
        case "audio/aiff":
        case "audio/x-aiff":
            return ".aiff";
        case "audio/webm":
        case "video/webm":
            return ".webm";
        case "video/mp4":
            return ".mp4";
        case "video/quicktime":
            return ".mov";
        case "video/x-m4v":
            return ".m4v";
        case "video/x-matroska":
            return ".mkv";
        default:
            return null;
    }
}

/**
 * Download an audio file from a shared Google Drive link to destPath.
 */
export async function downloadFromGDrive(gdriveUrl, destPath, maxBytes) {
    const fileId = extractGDriveFileId(gdriveUrl);
    if (!fileId) {
        throw new Error("Invalid Google Drive URL.");
    }

    const downloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000);

    try {
        const response = await fetch(downloadUrl, {
            method: "GET",
            redirect: "follow",
            signal: controller.signal,
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            },
        });

        if (!response.ok) {
            throw new Error(`Google Drive returned HTTP ${response.status}. Check link sharing permissions.`);
        }

        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("text/html")) {
            throw new Error(
                "Could not download file from Google Drive. Make sure link sharing is set to 'Anyone with the link'.",
            );
        }

        const declaredLength = Number(response.headers.get("content-length") || 0);
        if (declaredLength > maxBytes) {
            throw new Error(`Google Drive file exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB upload limit.`);
        }

        if (!response.body) {
            throw new Error("Google Drive returned an empty response body.");
        }

        let received = 0;
        const limitMb = Math.round(maxBytes / 1024 / 1024);
        const out = fs.createWriteStream(destPath);
        const nodeReadable = Readable.fromWeb(response.body);
        const sizeGuard = new Transform({
            transform(chunk, _enc, cb) {
                received += chunk.length;
                if (received > maxBytes) {
                    controller.abort();
                    cb(new Error(`Google Drive file exceeds the ${limitMb} MB upload limit.`));
                    return;
                }
                cb(null, chunk);
            },
        });

        await pipeline(nodeReadable, sizeGuard, out, { signal: controller.signal });

        const ext =
            extFromContentDisposition(response.headers.get("content-disposition")) ||
            extFromMimeType(contentType) ||
            ".audio";
        return { ext, size: received };
    } finally {
        clearTimeout(timeout);
    }
}

function runCommand(bin, args, { timeoutMs = 120_000 } = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
        const stdoutChunks = [];
        const stderrChunks = [];
        let settled = false;
        let killTimer = null;

        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (killTimer) clearTimeout(killTimer);
            if (err) reject(err);
            else resolve(value);
        };

        const timeoutTimer =
            timeoutMs > 0
                ? setTimeout(() => {
                      proc.kill("SIGTERM");
                      killTimer = setTimeout(() => proc.kill("SIGKILL"), 5_000);
                      finish(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s.`));
                  }, timeoutMs)
                : null;

        proc.stdout.on("data", (d) => stdoutChunks.push(d));
        proc.stderr.on("data", (d) => stderrChunks.push(d));
        proc.on("error", (err) => finish(err));
        proc.on("close", (code) => {
            const stdout = Buffer.concat(stdoutChunks).toString("utf8");
            const stderr = Buffer.concat(stderrChunks).toString("utf8");
            if (code !== 0) {
                finish(new Error(`${bin} exited with code ${code}: ${stderr.trim().slice(-400)}`));
                return;
            }
            finish(null, { stdout, stderr });
        });
    });
}

/**
 * Inspect media file via ffprobe to verify audio/video streams (ignoring attached cover pictures) and duration.
 */
export async function probeMedia(filePath) {
    const { stdout } = await runCommand("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic",
        "-of",
        "json",
        filePath,
    ]);

    let info;
    try {
        info = JSON.parse(stdout);
    } catch {
        throw new Error("Could not parse media metadata.");
    }

    const streams = Array.isArray(info.streams) ? info.streams : [];
    const hasAudio = streams.some((s) => s.codec_type === "audio");
    const videoStream = streams.find(
        (s) =>
            s.codec_type === "video" &&
            s.disposition?.attached_pic !== 1 &&
            !ATTACHED_PIC_CODECS.has(String(s.codec_name || "").toLowerCase()),
    );
    const hasVideo = Boolean(videoStream);

    const duration = Number(info.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error("Media duration could not be determined.");
    }

    return {
        duration,
        hasAudio,
        hasVideo,
        width: Number(videoStream?.width) || null,
        height: Number(videoStream?.height) || null,
    };
}

/**
 * Inspect media file via ffprobe to verify it contains valid audio and get duration.
 */
export async function probeAudio(filePath) {
    const info = await probeMedia(filePath);
    if (!info.hasAudio) {
        throw new Error("Uploaded file does not contain a valid audio stream.");
    }
    return { duration: info.duration };
}

/**
 * Measure EBU R128 integrated loudness (LUFS), loudness range (LRA), and true peak (dBTP).
 */
export async function measureLoudness(filePath) {
    const { stderr } = await runCommand("ffmpeg", [
        "-nostats",
        "-i",
        filePath,
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
    ]);

    const summaryIdx = stderr.lastIndexOf("Summary:");
    const text = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;

    const parseMetric = (regex) => {
        const m = regex.exec(text);
        if (!m) return null;
        const val = Number(m[1]);
        return Number.isFinite(val) ? Math.round(val * 10) / 10 : null;
    };

    const lufsIntegrated = parseMetric(/Integrated loudness:\s*\r?\n\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i);
    const lufsRange = parseMetric(/Loudness range:\s*\r?\n\s*LRA:\s*(-?\d+(?:\.\d+)?)\s*LU/i);
    const truePeakDb = parseMetric(/True peak:\s*\r?\n\s*Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i);

    return { lufsIntegrated, lufsRange, truePeakDb };
}

/**
 * Optimize a user-uploaded image (cover or avatar) to compressed JPEG, resizing down to maxDimension
 * without upscaling and compositing any alpha channel onto a dark background (#141414).
 */
export async function optimizeImageToJpeg(inputPath, outputPath, { maxDimension = 1200, quality = 4 } = {}) {
    const maxDim = Math.max(64, Math.round(Number(maxDimension) || 1200));
    const qVal = Math.max(1, Math.min(31, Math.round(Number(quality) || 4)));
    const filterComplex =
        `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,` +
        `format=rgba,split[bg][fg];[bg]drawbox=color=0x141414:t=fill[bg2];[bg2][fg]overlay=format=auto,format=yuvj420p`;

    await runCommand("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-i",
        inputPath,
        "-filter_complex",
        filterComplex,
        "-frames:v",
        "1",
        "-q:v",
        String(qVal),
        outputPath,
    ]);

    const stats = await fsp.stat(outputPath).catch(() => null);
    if (!stats || stats.size === 0) {
        throw new Error("Failed to optimize uploaded image.");
    }
    return outputPath;
}

/**
 * Inspect frame luminance/saturation stats via ffmpeg signalstats to detect black or flat blank frames.
 */
export async function inspectFrameStats(imagePath) {
    const { stdout } = await runCommand("ffmpeg", [
        "-v",
        "error",
        "-i",
        imagePath,
        "-frames:v",
        "1",
        "-vf",
        "signalstats,metadata=mode=print:file=-",
        "-f",
        "null",
        "-",
    ]);

    const readMetric = (key) => {
        const match = new RegExp(`lavfi\\.signalstats\\.${key}=(-?\\d+(?:\\.\\d+)?)`).exec(stdout);
        return match ? Number(match[1]) : null;
    };

    const yAvg = readMetric("YAVG");
    const yLow = readMetric("YLOW");
    const yHigh = readMetric("YHIGH");
    const yMin = readMetric("YMIN");
    const yMax = readMetric("YMAX");
    const satAvg = readMetric("SATAVG") ?? 0;

    if (yAvg === null || yLow === null || yHigh === null || yMin === null || yMax === null) {
        return { yAvg, yRange: null, yFullSpan: null, satAvg, isBlankOrBlack: false, score: 0 };
    }

    const yRange = yHigh - yLow;
    const yFullSpan = yMax - yMin;
    const isBlack = yAvg < 20 && yHigh < 28;
    const isBlankFlat = yRange < 12 && yFullSpan < 24 && satAvg < 10;
    const isBlankOrBlack = isBlack || isBlankFlat;
    const score = yRange * 2 + satAvg + (yAvg > 20 && yAvg < 235 ? 20 : 0);

    return { yAvg, yLow, yHigh, yMin, yMax, yRange, yFullSpan, satAvg, isBlankOrBlack, score };
}

/**
 * Generate a 1200x256 spectrogram image (JPEG or PNG) using ffmpeg showspectrumpic.
 * @param {"log" | "lin"} scale
 */
export async function generateSpectrogramPng(inputPath, outputPath, scale = "log") {
    const isLin = scale === "lin" || scale === "linear";
    const baseFilter = isLin
        ? "showspectrumpic=s=1200x256:mode=combined:color=magma:scale=log:fscale=lin:legend=0:start=0:stop=20000:drange=90"
        : "showspectrumpic=s=1200x256:mode=combined:color=magma:scale=log:fscale=log:legend=0:start=20:stop=20000:drange=90";

    const isJpeg = /\.jpe?g$/i.test(outputPath);
    const filter = isJpeg ? `${baseFilter},format=yuvj420p` : baseFilter;
    const args = ["-y", "-v", "error", "-i", inputPath, "-lavfi", filter, "-frames:v", "1"];
    if (isJpeg) {
        args.push("-q:v", "3");
    }
    args.push(outputPath);

    await runCommand("ffmpeg", args);
}

export const generateSpectrogramImage = generateSpectrogramPng;

/**
 * Transcode input video to 1080p max H.264/AAC MP4 with faststart atom for range streaming.
 */
export async function transcodeToStreamMp4(inputPath, outputPath) {
    await runCommand(
        "ffmpeg",
        [
            "-y",
            "-v",
            "error",
            "-i",
            inputPath,
            "-vf",
            "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            outputPath,
        ],
        { timeoutMs: 10 * 60 * 1000 },
    );
}

async function extractFrameAtTimestamp(inputPath, outputPath, seekSec = 0) {
    const args = ["-y", "-v", "error"];
    if (seekSec > 0) {
        args.push("-ss", seekSec.toFixed(2));
    }
    args.push(
        "-i",
        inputPath,
        "-frames:v",
        "1",
        "-vf",
        "scale='min(1280,iw)':-2,format=yuvj420p",
        "-q:v",
        "3",
        outputPath,
    );
    await runCommand("ffmpeg", args);
}

/**
 * Extract a representative non-black/non-blank JPEG poster frame from a video.
 * Falls back across middle-section timestamps if the initial frame is black or flat.
 */
export async function extractVideoPoster(inputPath, outputPath, duration = 0) {
    const primarySeek = duration > 1.0 ? Math.min(2.0, duration * 0.2) : Math.max(0, duration * 0.2);
    await extractFrameAtTimestamp(inputPath, outputPath, primarySeek);

    let stats = await fsp.stat(outputPath).catch(() => null);
    if (!stats || stats.size === 0) {
        await extractFrameAtTimestamp(inputPath, outputPath, 0);
        stats = await fsp.stat(outputPath).catch(() => null);
        if (!stats || stats.size === 0) {
            return;
        }
    }

    const initialMetrics = await inspectFrameStats(outputPath).catch(() => null);
    if (!initialMetrics?.isBlankOrBlack || duration <= 0.5) {
        return;
    }

    const maxSeek = Math.max(0, duration - 0.05);
    const ratios = [0.5, 0.4, 0.6, 0.35, 0.65];
    const candidates = [];
    for (const ratio of ratios) {
        const ts = Math.min(maxSeek, Math.max(0, duration * ratio));
        if (Math.abs(ts - primarySeek) < 0.15) continue;
        if (candidates.some((prev) => Math.abs(prev - ts) < 0.15)) continue;
        candidates.push(ts);
    }

    let bestScore = initialMetrics.score;
    const candPath = `${outputPath}.cand.jpg`;
    try {
        for (const ts of candidates) {
            await extractFrameAtTimestamp(inputPath, candPath, ts).catch(() => {});
            const candStat = await fsp.stat(candPath).catch(() => null);
            if (!candStat || candStat.size === 0) continue;

            const candMetrics = await inspectFrameStats(candPath).catch(() => null);
            if (!candMetrics) continue;

            if (!candMetrics.isBlankOrBlack) {
                await fsp.rename(candPath, outputPath);
                return;
            }
            if (candMetrics.score > bestScore) {
                await fsp.copyFile(candPath, outputPath);
                bestScore = candMetrics.score;
            }
        }
    } finally {
        await fsp.rm(candPath, { force: true }).catch(() => {});
    }
}

/**
 * Transcode input audio to CBR 192 kbps MP3 for instant range-seekable streaming.
 */
export async function transcodeToStreamMp3(inputPath, outputPath) {
    await runCommand(
        "ffmpeg",
        [
            "-y",
            "-v",
            "error",
            "-i",
            inputPath,
            "-vn",
            "-ac",
            "2",
            "-ar",
            "44100",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "192k",
            "-write_xing",
            "1",
            outputPath,
        ],
        { timeoutMs: 5 * 60 * 1000 },
    );
}

/**
 * Compute normalized waveform peak bars from an audio file using ffmpeg PCM pipe.
 */
export async function computeWaveformPeaks(inputPath, numBars = 400, { timeoutMs = 120_000 } = {}) {
    const MAX_PCM_BYTES = 64 * 1024 * 1024;
    return new Promise((resolve, reject) => {
        const proc = spawn(
            "ffmpeg",
            ["-v", "error", "-i", inputPath, "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"],
            { stdio: ["ignore", "pipe", "pipe"] },
        );

        const pcmChunks = [];
        const stderrChunks = [];
        let pcmBytes = 0;
        let settled = false;
        let killTimer = null;

        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (killTimer) clearTimeout(killTimer);
            if (err) reject(err);
            else resolve(value);
        };

        const abortProc = (msg) => {
            proc.kill("SIGTERM");
            killTimer = setTimeout(() => proc.kill("SIGKILL"), 5_000);
            finish(new Error(msg));
        };

        const timeoutTimer =
            timeoutMs > 0
                ? setTimeout(() => abortProc(`ffmpeg peaks extraction timed out after ${Math.round(timeoutMs / 1000)}s.`), timeoutMs)
                : null;

        proc.stdout.on("data", (d) => {
            pcmBytes += d.length;
            if (pcmBytes > MAX_PCM_BYTES) {
                abortProc("Audio stream exceeded maximum duration for peak extraction.");
                return;
            }
            pcmChunks.push(d);
        });
        proc.stderr.on("data", (d) => stderrChunks.push(d));
        proc.on("error", (err) => finish(err));
        proc.on("close", (code) => {
            if (settled) return;
            if (code !== 0) {
                const stderr = Buffer.concat(stderrChunks).toString("utf8");
                finish(new Error(`ffmpeg peaks extraction failed (${code}): ${stderr.trim()}`));
                return;
            }

            const buffer = Buffer.concat(pcmChunks);
            const totalSamples = Math.floor(buffer.length / 2);
            if (totalSamples === 0) {
                finish(new Error("Audio produced no PCM samples."));
                return;
            }

            const bars = Math.min(numBars, totalSamples);
            const samplesPerBar = totalSamples / bars;
            const rawPeaks = new Array(bars).fill(0);
            let maxPeak = 0;

            for (let b = 0; b < bars; b++) {
                const start = Math.floor(b * samplesPerBar);
                const end = Math.min(totalSamples, Math.floor((b + 1) * samplesPerBar));
                let peak = 0;
                for (let i = start; i < end; i++) {
                    const sample = Math.abs(buffer.readInt16LE(i * 2)) / 32768;
                    if (sample > peak) peak = sample;
                }
                rawPeaks[b] = peak;
                if (peak > maxPeak) maxPeak = peak;
            }

            const scale = maxPeak > 0 ? 1 / maxPeak : 1;
            const normalized = rawPeaks.map((p) => Math.round(p * scale * 1000) / 1000);
            finish(null, normalized);
        });
    });
}

class JobQueue {
    constructor(concurrency = 2) {
        this.concurrency = concurrency;
        this.active = 0;
        this.queue = [];
    }

    enqueue(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            this.#drain();
        });
    }

    #drain() {
        while (this.active < this.concurrency && this.queue.length > 0) {
            const job = this.queue.shift();
            this.active++;
            Promise.resolve()
                .then(() => job.fn())
                .then(job.resolve, job.reject)
                .finally(() => {
                    this.active--;
                    this.#drain();
                });
        }
    }
}

const queueConcurrency = Math.max(1, Number(process.env.JOB_QUEUE_CONCURRENCY || 1));
const defaultQueue = new JobQueue(queueConcurrency);
const rejectedLufsReports = new Map();

function pruneRejectedLufsReports() {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [id, entry] of rejectedLufsReports.entries()) {
        if (entry.createdAt < cutoff) rejectedLufsReports.delete(id);
    }
}

export function getRejectedLufsReport(trackId) {
    pruneRejectedLufsReports();
    return rejectedLufsReports.get(trackId) || null;
}

/**
 * Process a track's audio or video synchronously (awaitable) or enqueue in the background queue.
 */
export async function processTrackAudioNow({
    trackId,
    localInputPath = null,
    originalExt = ".audio",
    gdriveUrl = null,
    mediaType = "audio",
    maxBytes = 200 * 1024 * 1024,
    enforceLufsGate = true,
    storage,
    db,
}) {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), `ozu-track-${trackId}-`));
    try {
        let inputPath = localInputPath;
        let ext = originalExt && originalExt.startsWith(".") ? originalExt.toLowerCase() : `.${originalExt || "audio"}`;

        if (!inputPath && gdriveUrl) {
            const downloadedPath = path.join(workDir, "gdrive-source");
            const dl = await downloadFromGDrive(gdriveUrl, downloadedPath, maxBytes);
            inputPath = downloadedPath;
            ext = dl.ext;
        }

        if (!inputPath) {
            throw new Error("No media file or Google Drive link provided.");
        }

        const probe = await probeMedia(inputPath);
        const duration = probe.duration;
        const isVideo =
            mediaType === "video" ||
            (probe.hasVideo && (VIDEO_FILE_EXTS.has(ext) || ext === ".webm"));
        const effectiveMediaType = isVideo ? "video" : "audio";

        if (isVideo) {
            if (!probe.hasVideo) {
                throw new Error("Uploaded file does not contain a valid video stream.");
            }
            if (!probe.hasAudio) {
                throw new Error("Video must include an audio track for sound design analysis.");
            }
            if (ext === ".audio") ext = ".mp4";
        } else {
            if (!probe.hasAudio) {
                throw new Error("Uploaded file does not contain a valid audio stream.");
            }
            if (ext === ".audio") ext = ".wav";
        }

        let loudness = { lufsIntegrated: null, lufsRange: null, truePeakDb: null };
        try {
            loudness = await measureLoudness(inputPath);
        } catch (lufsErr) {
            console.warn(`[audioPipeline] LUFS measurement skipped for track ${trackId}: ${lufsErr.message}`);
        }

        const trackBefore = db.getTrackById(trackId);
        if (!trackBefore) return null;

        // Hard LUFS gate applies strictly to audio submissions; videos warn-only so film/broadcast mixes (-23/-24 LUFS) pass
        const shouldGateLufs = !isVideo && enforceLufsGate;
        if (shouldGateLufs && loudness.lufsIntegrated !== null && loudness.lufsIntegrated < -18.0) {
            pruneRejectedLufsReports();
            rejectedLufsReports.set(trackId, {
                lufs: loudness.lufsIntegrated,
                lufsRange: loudness.lufsRange,
                truePeak: loudness.truePeakDb,
                reason: "too_quiet",
                createdAt: Date.now(),
            });
            if (trackBefore.cover_key) {
                await storage.deleteObject(trackBefore.cover_key).catch(() => {});
            }
            db.deleteTrack(trackId);
            return null;
        }

        let originalKey = null;
        let streamKey = null;
        let analysisInputPath = null;

        if (isVideo) {
            const streamPath = path.join(workDir, "stream.mp4");
            await transcodeToStreamMp4(inputPath, streamPath);
            streamKey = `stream/${trackId}.mp4`;
            await storage.putFile(streamKey, streamPath, "video/mp4");
            analysisInputPath = streamPath;

            if (!trackBefore.cover_key) {
                try {
                    const posterPath = path.join(workDir, "poster.jpg");
                    await extractVideoPoster(streamPath, posterPath, duration);
                    const coverKey = `covers/${trackId}.jpg`;
                    await storage.putFile(coverKey, posterPath, "image/jpeg");
                    db.setTrackCover(trackId, coverKey);
                } catch (posterErr) {
                    console.warn(`[audioPipeline] Poster extraction skipped for video ${trackId}: ${posterErr.message}`);
                }
            }
        } else {
            originalKey = `originals/${trackId}${ext}`;
            await storage.putFile(originalKey, inputPath);

            const streamPath = path.join(workDir, "stream.mp3");
            await transcodeToStreamMp3(inputPath, streamPath);

            streamKey = `stream/${trackId}.mp3`;
            await storage.putFile(streamKey, streamPath, "audio/mpeg");
            analysisInputPath = streamPath;
        }

        const peaks = await computeWaveformPeaks(analysisInputPath, 400);

        for (const scale of ["log", "lin"]) {
            try {
                const specPath = path.join(workDir, `spec-${scale}.jpg`);
                await generateSpectrogramPng(isVideo ? analysisInputPath : inputPath, specPath, scale);
                await storage.putFile(`spectrograms/${trackId}-${scale}.jpg`, specPath, "image/jpeg");
            } catch (specErr) {
                console.warn(`[audioPipeline] Spectrogram (${scale}) skipped for track ${trackId}: ${specErr.message}`);
            }
        }

        const track = db.getTrackById(trackId);
        if (!track) return null; // Track was deleted while processing

        const needsLufsConfirm = shouldGateLufs && loudness.lufsIntegrated !== null && loudness.lufsIntegrated < -14.0;

        return db.markTrackProcessed(trackId, {
            originalKey,
            streamKey,
            duration,
            peaks,
            lufsIntegrated: loudness.lufsIntegrated,
            lufsRange: loudness.lufsRange,
            truePeakDb: loudness.truePeakDb,
            status: needsLufsConfirm ? "pending" : track.target_status || "pending",
            lufsConfirmed: needsLufsConfirm ? 0 : 1,
            mediaType: effectiveMediaType,
        });
    } catch (err) {
        if (db.getTrackById(trackId)) {
            db.markTrackFailed(trackId, err?.message || "Media processing failed");
        }
        throw err;
    } finally {
        if (localInputPath) {
            await fsp.rm(localInputPath, { force: true }).catch(() => {});
        }
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
}

export function enqueueTrackProcessing(params) {
    return defaultQueue
        .enqueue(() => processTrackAudioNow(params))
        .catch((err) => {
            console.error(`[audioPipeline] Track ${params.trackId} processing error:`, err.message);
        });
}

/**
 * Measure and save LUFS for an existing stored track missing loudness metrics.
 */
export async function backfillTrackLoudness({ track, storage, db }) {
    const key = track.original_key || track.stream_key;
    if (!key) return null;

    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), `ozu-lufs-${track.id}-`));
    try {
        const ext = path.extname(key) || ".mp3";
        const tempFile = path.join(workDir, `source${ext}`);
        const obj = await storage.getStream(key, null);
        await pipeline(obj.stream, fs.createWriteStream(tempFile));
        const loudness = await measureLoudness(tempFile);
        return db.updateTrackLoudness(track.id, loudness);
    } finally {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
}

export function enqueueLoudnessBackfill(params) {
    return defaultQueue
        .enqueue(() => backfillTrackLoudness(params))
        .catch((err) => {
            console.error(`[audioPipeline] Track ${params.track.id} LUFS backfill error:`, err.message);
        });
}

const inflightSpectrograms = new Map();

/**
 * Lazily generate and cache a track's spectrogram JPEG in storage (deduplicated per track+scale).
 */
export async function ensureTrackSpectrogram({ track, scale = "log", storage }) {
    const normScale = scale === "lin" || scale === "linear" ? "lin" : "log";
    const jobKey = `${track.id}:${normScale}`;
    if (inflightSpectrograms.has(jobKey)) {
        return inflightSpectrograms.get(jobKey);
    }

    const promise = (async () => {
        const sourceKey = track.original_key || track.stream_key;
        if (!sourceKey) {
            throw new Error("Audio source is not available for spectrogram generation.");
        }
        const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), `ozu-spec-${track.id}-${normScale}-`));
        try {
            const ext = path.extname(sourceKey) || ".mp3";
            const srcPath = path.join(workDir, `source${ext}`);
            const outPath = path.join(workDir, `spec-${normScale}.jpg`);
            const obj = await storage.getStream(sourceKey, null);
            await pipeline(obj.stream, fs.createWriteStream(srcPath));
            await generateSpectrogramPng(srcPath, outPath, normScale);
            const storageKey = `spectrograms/${track.id}-${normScale}.jpg`;
            await storage.putFile(storageKey, outPath, "image/jpeg");
            return storageKey;
        } finally {
            await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
    })().finally(() => {
        inflightSpectrograms.delete(jobKey);
    });

    inflightSpectrograms.set(jobKey, promise);
    return promise;
}

export async function cleanupStaleUnconfirmedTracks({ db, storage }) {
    const stale = db.listStaleUnconfirmedTracks();
    for (const track of stale) {
        await Promise.all([
            storage.deleteObject(track.original_key).catch(() => {}),
            storage.deleteObject(track.stream_key).catch(() => {}),
            storage.deleteObject(track.cover_key).catch(() => {}),
        ]);
        db.deleteTrack(track.id);
    }
    return stale.length;
}
