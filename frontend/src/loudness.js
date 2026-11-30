import { lra, lufs, truepeak } from "@audio/loudness";

export const TARGET_LUFS = -14.0;
export const LIMITER_CEILING_DB = -1.0;
export const MAX_BOOST_DB = 24.0;
export const MIN_GAIN_DB = -24.0;

function roundTenths(value) {
    return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

/**
 * Measure ITU-R BS.1770-4 integrated LUFS, 4x oversampled true peak (dBTP), and LRA
 * using @audio/loudness. Accepts a Web Audio AudioBuffer or { channels, sampleRate }.
 */
export function measureAudioBufferLoudness(audioBuffer) {
    let channels;
    let fs;

    if (audioBuffer && typeof audioBuffer.getChannelData === "function") {
        fs = audioBuffer.sampleRate || 48000;
        channels = [];
        for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
            channels.push(audioBuffer.getChannelData(ch));
        }
    } else if (audioBuffer && Array.isArray(audioBuffer.channels)) {
        fs = audioBuffer.sampleRate || 48000;
        channels = audioBuffer.channels;
    } else {
        throw new Error("Unsupported audio buffer for loudness metering.");
    }

    const rawLufs = lufs(channels, { fs });
    const rawTruePeak = truepeak(channels, { fs });
    const rawLra = lra(channels, { fs });

    return {
        lufsIntegrated: rawLufs === null ? null : roundTenths(rawLufs),
        truePeakDb: Number.isFinite(rawTruePeak) ? roundTenths(rawTruePeak) : null,
        lufsRange: Number.isFinite(rawLra) ? roundTenths(rawLra) : null,
    };
}

/**
 * Decode an ArrayBuffer or Blob via Web Audio and measure BS.1770-4 loudness metrics.
 */
export async function measureBlobLoudness(blobOrArrayBuffer) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
        return { lufsIntegrated: null, truePeakDb: null, lufsRange: null };
    }

    const arrayBuffer =
        blobOrArrayBuffer instanceof ArrayBuffer
            ? blobOrArrayBuffer
            : typeof blobOrArrayBuffer?.arrayBuffer === "function"
              ? await blobOrArrayBuffer.arrayBuffer()
              : null;

    if (!arrayBuffer) {
        return { lufsIntegrated: null, truePeakDb: null, lufsRange: null };
    }

    const decodeCtx = new AudioCtx();
    try {
        const decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
        return measureAudioBufferLoudness(decoded);
    } finally {
        await decodeCtx.close().catch(() => {});
    }
}

export function formatGainDb(gainDb) {
    if (!Number.isFinite(gainDb) || Math.abs(gainDb) < 0.05) {
        return "0.0 dB";
    }
    const rounded = Math.round(gainDb * 10) / 10;
    const sign = rounded > 0 ? "+" : "";
    return `${sign}${rounded.toFixed(1)} dB`;
}

/**
 * Compute playback gain and whether the -1.0 dBTP brickwall limiter should be engaged.
 */
export function computeLufsAdjustment({ lufsIntegrated, truePeakDb = null, targetLufs = TARGET_LUFS } = {}) {
    if (!Number.isFinite(lufsIntegrated)) {
        return {
            gainDb: 0,
            linearGain: 1,
            needsLimiter: false,
            hasMeasurement: false,
            label: "AUTO",
        };
    }

    const rawGainDb = Math.max(MIN_GAIN_DB, Math.min(MAX_BOOST_DB, targetLufs - lufsIntegrated));
    const gainDb = Math.round(rawGainDb * 10) / 10;
    const linearGain = Math.pow(10, rawGainDb / 20);
    const projectedPeakDb = Number.isFinite(truePeakDb) ? truePeakDb + rawGainDb : null;
    const needsLimiter = rawGainDb > 0.05 && (projectedPeakDb === null || projectedPeakDb > LIMITER_CEILING_DB);

    return {
        gainDb,
        linearGain,
        needsLimiter,
        hasMeasurement: true,
        label: formatGainDb(gainDb),
    };
}
