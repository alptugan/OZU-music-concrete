import assert from "node:assert/strict";
import test from "node:test";
import {
    computeLufsAdjustment,
    formatGainDb,
    LIMITER_CEILING_LINEAR,
    measureAudioBufferLoudness,
    TARGET_LUFS,
    transformPeaksForLufs,
} from "../../frontend/src/loudness.js";

test("measureAudioBufferLoudness measures BS.1770-4 LUFS and true peak via @audio/loudness", () => {
    const fs = 48000;
    const durationSec = 2;
    const len = fs * durationSec;
    const amp = Math.pow(10, -14 / 20); // -14 dBFS peak sine (~-17 dBFS RMS, K-weighted close to -14 LUFS)
    const chL = new Float32Array(len);
    const chR = new Float32Array(len);
    for (let i = 0; i < len; i++) {
        const s = amp * Math.sin((2 * Math.PI * 1000 * i) / fs);
        chL[i] = s;
        chR[i] = s;
    }

    const metrics = measureAudioBufferLoudness({
        channels: [chL, chR],
        sampleRate: fs,
    });

    assert.equal(typeof metrics.lufsIntegrated, "number");
    assert.ok(metrics.lufsIntegrated > -20 && metrics.lufsIntegrated < -10, `Unexpected LUFS: ${metrics.lufsIntegrated}`);
    assert.equal(typeof metrics.truePeakDb, "number");
    assert.ok(metrics.truePeakDb > -15 && metrics.truePeakDb < -13, `Unexpected true peak: ${metrics.truePeakDb}`);

    // Silent input returns null lufsIntegrated
    const silent = measureAudioBufferLoudness({
        channels: [new Float32Array(fs)],
        sampleRate: fs,
    });
    assert.equal(silent.lufsIntegrated, null);
});

test("computeLufsAdjustment computes boost, attenuation, -1 dBTP limiter engagement, and fallback", () => {
    assert.equal(TARGET_LUFS, -14.0);

    // Quiet track whose boost exceeds -1.0 dBTP engages limiter
    const quietHot = computeLufsAdjustment({ lufsIntegrated: -27.4, truePeakDb: -6.0 });
    assert.equal(quietHot.gainDb, 13.4);
    assert.equal(quietHot.needsLimiter, true);
    assert.equal(quietHot.hasMeasurement, true);
    assert.equal(quietHot.label, "+13.4 dB");
    assert.ok(Math.abs(quietHot.linearGain - Math.pow(10, 13.4 / 20)) < 1e-4);

    // Quiet track with ample headroom (-12 + 6 = -6 dBTP <= -1 dBTP) stays pure linear gain
    const quietSafe = computeLufsAdjustment({ lufsIntegrated: -20.0, truePeakDb: -12.0 });
    assert.equal(quietSafe.gainDb, 6.0);
    assert.equal(quietSafe.needsLimiter, false);
    assert.equal(quietSafe.label, "+6.0 dB");

    // Loud track attenuates without limiter
    const loud = computeLufsAdjustment({ lufsIntegrated: -10.0, truePeakDb: -0.5 });
    assert.equal(loud.gainDb, -4.0);
    assert.equal(loud.needsLimiter, false);
    assert.equal(loud.label, "-4.0 dB");

    // Track already at target
    const exact = computeLufsAdjustment({ lufsIntegrated: -14.0, truePeakDb: -1.5 });
    assert.equal(exact.gainDb, 0);
    assert.equal(exact.needsLimiter, false);
    assert.equal(exact.label, "0.0 dB");

    // Extreme quiet is clamped to +24 dB
    const extreme = computeLufsAdjustment({ lufsIntegrated: -60.0, truePeakDb: -30.0 });
    assert.equal(extreme.gainDb, 24.0);
    assert.equal(extreme.label, "+24.0 dB");

    // Missing measurement fallback
    const missing = computeLufsAdjustment({ lufsIntegrated: null, truePeakDb: null });
    assert.equal(missing.hasMeasurement, false);
    assert.equal(missing.linearGain, 1);
    assert.equal(missing.needsLimiter, false);
    assert.equal(missing.label, "AUTO");

    assert.equal(formatGainDb(-0.02), "0.0 dB");
    assert.equal(formatGainDb(5.24), "+5.2 dB");
    assert.equal(formatGainDb(-3.16), "-3.2 dB");
});

test("transformPeaksForLufs scales raw vs normalized waveforms and enforces -1 dBTP ceiling", () => {
    // Quiet track (-27.4 LUFS, -6.0 dBTP) boosted to -14 LUFS hits -1.0 dBTP limiter
    const peaks = [0.25, 0.5, 1.0, -0.5];
    const rawPeaks = transformPeaksForLufs(peaks, {
        lufsIntegrated: -27.4,
        truePeakDb: -6.0,
        enabled: false,
    });
    const normPeaks = transformPeaksForLufs(peaks, {
        lufsIntegrated: -27.4,
        truePeakDb: -6.0,
        enabled: true,
    });

    const expectedRawMax = Math.pow(10, -6.0 / 20);
    assert.ok(Math.abs(rawPeaks[2] - expectedRawMax) < 1e-4);
    assert.ok(rawPeaks[0] < normPeaks[0], "Normalized quiet bar should be visibly taller than raw bar");
    assert.ok(Math.abs(normPeaks[2] - LIMITER_CEILING_LINEAR) < 1e-5, "Limiter ceiling clamps max bar to -1 dBTP");
    assert.ok(normPeaks[3] < 0, "Sign of negative peaks is preserved");

    // Quiet body + hot transient: body gets full linear boost while spike clamps at ceiling
    const dynamicNorm = transformPeaksForLufs([0.15, 1.0], {
        lufsIntegrated: -24.0,
        truePeakDb: -3.0,
        enabled: true,
    });
    const dynamicRaw = transformPeaksForLufs([0.15, 1.0], {
        lufsIntegrated: -24.0,
        truePeakDb: -3.0,
        enabled: false,
    });
    assert.ok(dynamicNorm[0] > dynamicRaw[0]);
    assert.ok(Math.abs(dynamicNorm[1] - LIMITER_CEILING_LINEAR) < 1e-5);

    // Loud track (-10.0 LUFS, -0.5 dBTP) attenuates by -4.0 dB when LUFS is ON
    const loudRaw = transformPeaksForLufs([0.5, 1.0], {
        lufsIntegrated: -10.0,
        truePeakDb: -0.5,
        enabled: false,
    });
    const loudNorm = transformPeaksForLufs([0.5, 1.0], {
        lufsIntegrated: -10.0,
        truePeakDb: -0.5,
        enabled: true,
    });
    assert.ok(loudNorm[1] < loudRaw[1], "Loud track should visibly attenuate when LUFS normalization is ON");

    // Missing LUFS returns copy untouched
    const untouched = transformPeaksForLufs(peaks, { lufsIntegrated: null, enabled: true });
    assert.deepEqual(untouched, peaks);
    assert.notEqual(untouched, peaks);
});
