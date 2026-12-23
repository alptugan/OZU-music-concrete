import WaveSurfer from "wavesurfer.js";
import Hover from "wavesurfer.js/dist/plugins/hover.esm.js";
import {
    computeLufsAdjustment,
    LIMITER_CEILING_DB,
    measureBlobLoudness,
    TARGET_LUFS,
    transformPeaksForLufs,
} from "./loudness.js";

// Store all active wavesurfer instances keyed by song id
const players = new Map();
let sharedAudioCtx = null;

function getSharedAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
        sharedAudioCtx = new AudioCtx();
    }
    return sharedAudioCtx;
}

const LOG_TICKS = [20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 20];
const LIN_TICKS = [20000, 16000, 12000, 8000, 4000, 0];

/**
 * Create canvas gradient for waveform (SoundCloud style).
 */
function createGradients(ctx, height) {
    const isLight = document.documentElement.classList.contains("light");

    const waveGradient = ctx.createLinearGradient(0, 0, 0, height);
    if (isLight) {
        waveGradient.addColorStop(1, "#888888");
        waveGradient.addColorStop(0.9, "#999999");
        waveGradient.addColorStop(0.5, "#333333");
        waveGradient.addColorStop(0.1, "#555555");
        waveGradient.addColorStop(0, "#777777");
    } else {
        waveGradient.addColorStop(1, "#4c4c4c");
        waveGradient.addColorStop(0.9, "#656666");
        waveGradient.addColorStop(0.5, "#ffffff");
        waveGradient.addColorStop(0.1, "#B1B1B1");
        waveGradient.addColorStop(0, "#f4f4f4");
    }

    const progressGradient = ctx.createLinearGradient(0, 0, 0, height);
    progressGradient.addColorStop(0, "#ffcb3d");
    progressGradient.addColorStop(0.2, "#ffbb00");
    progressGradient.addColorStop(0.5, "#ffea98");
    progressGradient.addColorStop(0.8, "#c49200");
    progressGradient.addColorStop(1, "#735600");

    return { waveGradient, progressGradient };
}

/**
 * Format seconds to mm:ss string.
 */
export function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const min = Math.floor(seconds / 60);
    const sec = Math.floor(seconds % 60);
    return `${min}:${sec.toString().padStart(2, "0")}`;
}

function formatFrequency(hz) {
    if (hz >= 1000) {
        const khz = hz / 1000;
        return Number.isInteger(khz) || khz >= 10 ? `${Math.round(khz)} kHz` : `${khz.toFixed(1)} kHz`;
    }
    return `${Math.round(hz)} Hz`;
}

/**
 * Pause all other players except the given songId.
 */
function pauseOthers(songId) {
    players.forEach((player, id) => {
        if (id !== songId && player.ws.isPlaying()) {
            player.ws.pause();
        }
    });
}

function getEffectiveDuration(song, ws) {
    if (Number.isFinite(song.duration) && song.duration > 0) {
        return song.duration;
    }
    const wsDur = ws.getDuration();
    return Number.isFinite(wsDur) && wsDur > 0 ? wsDur : 0;
}

function ensurePlayheadElement(container) {
    let head = container.querySelector(".playback-head");
    if (!head) {
        head = document.createElement("div");
        head.className = "playback-head hidden";
        const label = document.createElement("span");
        label.className = "playback-head-label";
        label.textContent = "0:00";
        head.appendChild(label);
        container.appendChild(head);
    }
    return {
        head,
        label: head.querySelector(".playback-head-label"),
    };
}

function updateLufsButtonUi(playerData, adj) {
    const scope = playerData.card || document;
    const btn = scope.querySelector(`[data-lufs-toggle="${playerData.song.id}"]`);
    if (!btn) return;

    const enabled = playerData.lufsEnabled;
    btn.classList.toggle("active", enabled);
    btn.setAttribute("aria-pressed", String(enabled));

    const labelEl = btn.querySelector(".lufs-label");
    if (labelEl) {
        labelEl.textContent = enabled ? "LUFS" : "LUFS OFF";
    }

    const readoutEl = btn.querySelector(".lufs-gain-readout");
    if (readoutEl) {
        if (playerData.lufsMeasuring && !adj.hasMeasurement) {
            readoutEl.textContent = "...";
        } else if (!enabled) {
            readoutEl.textContent = "0.0 dB";
        } else {
            readoutEl.textContent = adj.label;
        }
    }

    if (!enabled) {
        btn.title = "Loudness normalization OFF (raw audio). Click to normalize to -14.0 LUFS.";
    } else if (adj.hasMeasurement) {
        const limiterNote = adj.needsLimiter ? ` with ${LIMITER_CEILING_DB.toFixed(1)} dBTP limiter` : "";
        btn.title = `Loudness normalization ON (${TARGET_LUFS.toFixed(1)} LUFS target, ${adj.label}${limiterNote}). Click to bypass.`;
    } else {
        btn.title = `Loudness normalization ON (${TARGET_LUFS.toFixed(1)} LUFS target). Click to bypass.`;
    }
}

function rampParam(param, value, ctx, immediate) {
    const now = ctx.currentTime;
    param.cancelScheduledValues(now);
    if (immediate) {
        param.setValueAtTime(value, now);
    } else {
        param.setValueAtTime(param.value, now);
        param.linearRampToValueAtTime(value, now + 0.015);
    }
}

function applyLufsGain(playerData, { immediate = false } = {}) {
    const adj = computeLufsAdjustment({
        lufsIntegrated: playerData.lufsMeasured,
        truePeakDb: playerData.truePeakMeasured,
    });
    updateLufsButtonUi(playerData, adj);

    const graph = playerData.audioGraph;
    if (!graph) return;

    const { ctx, dryGain, boostGain, limitedOutGain } = graph;
    if (!playerData.lufsEnabled) {
        rampParam(dryGain.gain, 1.0, ctx, immediate);
        rampParam(limitedOutGain.gain, 0.0, ctx, immediate);
        return;
    }

    if (adj.needsLimiter) {
        rampParam(boostGain.gain, adj.linearGain, ctx, immediate);
        rampParam(dryGain.gain, 0.0, ctx, immediate);
        rampParam(limitedOutGain.gain, 1.0, ctx, immediate);
    } else {
        rampParam(dryGain.gain, adj.linearGain, ctx, immediate);
        rampParam(limitedOutGain.gain, 0.0, ctx, immediate);
    }
}

function ensureAudioGraph(playerData) {
    if (playerData.audioGraph) return playerData.audioGraph;

    const audioEl = playerData.audioEl || playerData.ws?.getMediaElement?.();
    if (!audioEl) return null;
    playerData.audioEl = audioEl;

    const ctx = getSharedAudioContext();
    if (!ctx) return null;

    try {
        const source = ctx.createMediaElementSource(audioEl);
        const dryGain = ctx.createGain();
        const boostGain = ctx.createGain();
        const limitedOutGain = ctx.createGain();

        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.setValueAtTime(LIMITER_CEILING_DB, ctx.currentTime);
        limiter.knee.setValueAtTime(0, ctx.currentTime);
        limiter.ratio.setValueAtTime(20, ctx.currentTime);
        limiter.attack.setValueAtTime(0.002, ctx.currentTime);
        limiter.release.setValueAtTime(0.08, ctx.currentTime);

        source.connect(dryGain);
        dryGain.connect(ctx.destination);

        source.connect(boostGain);
        boostGain.connect(limiter);
        limiter.connect(limitedOutGain);
        limitedOutGain.connect(ctx.destination);

        playerData.audioGraph = { ctx, source, dryGain, boostGain, limiter, limitedOutGain };
        applyLufsGain(playerData, { immediate: true });
        return playerData.audioGraph;
    } catch (err) {
        console.warn(`[player] Web Audio LUFS graph unavailable for track ${playerData.song.id}:`, err.message);
        return null;
    }
}

async function ensureClientLufsMeasurement(playerData) {
    if (playerData.lufsMeasured !== null || playerData.lufsMeasuring || !playerData.audioUrl) return;
    playerData.lufsMeasuring = true;
    applyLufsGain(playerData, { immediate: true });

    try {
        const res = await fetch(playerData.audioUrl, { credentials: "same-origin" });
        if (!res.ok) return;
        const buffer = await res.arrayBuffer();
        if (!players.has(playerData.song.id)) return;

        const metrics = await measureBlobLoudness(buffer);
        if (!players.has(playerData.song.id)) return;

        if (Number.isFinite(metrics.lufsIntegrated)) {
            playerData.lufsMeasured = metrics.lufsIntegrated;
            playerData.truePeakMeasured = Number.isFinite(metrics.truePeakDb) ? metrics.truePeakDb : null;
        }
    } catch {
        // fallback cleanly to 0 dB gain
    } finally {
        playerData.lufsMeasuring = false;
        if (players.has(playerData.song.id)) {
            applyLufsGain(playerData, { immediate: false });
            if (playerData.lufsMeasured !== null) {
                updateWaveformForLufs(playerData);
            }
        }
    }
}

function updateWaveformForLufs(playerData) {
    if (!playerData) return;
    if (playerData.container) {
        playerData.container.dataset.lufsMode = playerData.lufsEnabled ? "normalized" : "raw";
    }
    if (!playerData.ws || !Array.isArray(playerData.basePeaks) || playerData.basePeaks.length === 0) {
        return;
    }

    const transformed = transformPeaksForLufs(playerData.basePeaks, {
        lufsIntegrated: playerData.lufsMeasured,
        truePeakDb: playerData.truePeakMeasured,
        enabled: playerData.lufsEnabled,
    });
    const duration = getEffectiveDuration(playerData.song, playerData.ws) || 1;
    playerData.ws.setOptions({
        normalize: false,
        peaks: [transformed],
        duration,
    });

    // WaveSurfer v7 setOptions updates decodedData, while renderer.setOptions re-renders stale audioData.
    // Re-rendering decodedData updates renderer.audioData so resizes preserve the active LUFS waveform.
    const decoded = playerData.ws.getDecodedData?.();
    const renderer = playerData.ws.getRenderer?.() || playerData.ws.renderer;
    const syncProgress = () => {
        if (playerData.playheadVisible || playerData.currentRatio > 0) {
            renderer?.renderProgress?.(playerData.currentRatio, playerData.ws.isPlaying());
            playerData.syncPlayhead?.(playerData.currentRatio, playerData.playheadVisible);
        }
    };
    if (decoded && renderer?.render) {
        Promise.resolve(renderer.render(decoded)).then(syncProgress);
    }
    syncProgress();
}

/**
 * Attach event listeners and monotonic 60fps progress + red playhead interpolation.
 */
function attachPlayerEvents(playerData, song, container, audioEl) {
    const { ws } = playerData;
    const card = container.closest(".song-card") || document;
    playerData.card = card;

    const timeEl = card.querySelector(`#time-${song.id}`);
    const durationEl = card.querySelector(`#duration-${song.id}`);
    const playBtn = card.querySelector(`[data-play-id="${song.id}"]`);
    const { head: playheadEl, label: playheadLabel } = ensurePlayheadElement(container);

    if (durationEl && Number.isFinite(song.duration) && song.duration > 0) {
        durationEl.textContent = formatTime(song.duration);
    }

    // Prevent WaveSurfer's internal timer & coarse media timeupdate from jumping the scrubber while playing
    const origUpdateProgress = ws.updateProgress.bind(ws);
    ws.updateProgress = (t = ws.getCurrentTime()) => {
        if (ws.isPlaying()) return t;
        return origUpdateProgress(t);
    };

    let lastFormattedTime = "";
    function setDisplayedTime(seconds) {
        const formatted = formatTime(seconds);
        if (formatted !== lastFormattedTime) {
            lastFormattedTime = formatted;
            if (timeEl) timeEl.textContent = formatted;
            if (playheadLabel) playheadLabel.textContent = formatted;
        }
    }

    function stopSmoothLoop() {
        if (playerData.smoothRafId !== null) {
            cancelAnimationFrame(playerData.smoothRafId);
            playerData.smoothRafId = null;
        }
    }

    function updatePlayheadPosition(ratio, visible) {
        const clampedRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
        playerData.currentRatio = clampedRatio;
        playerData.playheadVisible = Boolean(visible);

        if (playheadEl) {
            if (!visible) {
                playheadEl.classList.add("hidden");
            } else {
                playheadEl.classList.remove("hidden");
                const width = container.clientWidth || 0;
                if (width > 0) {
                    const clampedX = Math.max(0, Math.min(width - 2, clampedRatio * width));
                    playheadEl.style.transform = `translate3d(${clampedX}px, 0, 0)`;
                    if (playheadLabel) {
                        const labelWidth = playheadLabel.offsetWidth || 36;
                        playheadEl.classList.toggle("flip-left", clampedX + labelWidth + 6 > width);
                    }
                }
            }
        }

        const specPlayhead = playerData.specPlayheadEl;
        const specViewer = playerData.specViewerEl;
        if (specPlayhead && specViewer) {
            if (!visible) {
                specPlayhead.classList.add("hidden");
            } else {
                specPlayhead.classList.remove("hidden");
                const sw = specViewer.clientWidth || 0;
                if (sw > 0) {
                    const sx = Math.max(0, Math.min(sw - 2, clampedRatio * sw));
                    specPlayhead.style.transform = `translate3d(${sx}px, 0, 0)`;
                }
            }
        }
    }

    playerData.syncPlayhead = (ratio, visible) => updatePlayheadPosition(ratio, visible);

    if (typeof ResizeObserver === "function") {
        playerData.resizeObserver = new ResizeObserver(() => {
            if (playerData.playheadVisible || playerData.currentRatio > 0) {
                ws.renderer?.renderProgress(playerData.currentRatio, ws.isPlaying());
                updatePlayheadPosition(playerData.currentRatio, playerData.playheadVisible);
            }
        });
        playerData.resizeObserver.observe(container);
    }

    function renderSmoothAt(seconds, showPlayhead) {
        const duration = getEffectiveDuration(song, ws);
        if (duration <= 0) return;
        const ratio = Math.max(0, Math.min(1, seconds / duration));
        ws.renderer?.renderProgress(ratio, ws.isPlaying());
        setDisplayedTime(seconds);
        updatePlayheadPosition(ratio, showPlayhead);
    }

    function snapClock(seconds) {
        const safe = Math.max(0, seconds || 0);
        playerData.renderedTime = safe;
        playerData.lastMediaTime = safe;
        playerData.lastPerfNow = performance.now();
    }

    function startSmoothLoop() {
        stopSmoothLoop();
        ws.timer?.stop();
        snapClock(audioEl ? audioEl.currentTime : ws.getCurrentTime());

        const step = (now) => {
            if (!ws.isPlaying()) {
                playerData.smoothRafId = null;
                return;
            }
            ws.timer?.stop();

            const dt = Math.min(0.05, Math.max(0, (now - playerData.lastPerfNow) / 1000));
            playerData.lastPerfNow = now;

            const mediaTime = audioEl ? audioEl.currentTime : ws.getCurrentTime();
            const rate = audioEl?.playbackRate || 1;
            const duration = getEffectiveDuration(song, ws);

            if (!playerData.isBuffering && !(audioEl && audioEl.seeking)) {
                playerData.renderedTime += dt * rate;
            }

            if (Math.abs(mediaTime - playerData.lastMediaTime) > 0.001) {
                playerData.lastMediaTime = mediaTime;
                const diff = mediaTime - playerData.renderedTime;
                if (Math.abs(diff) > 0.35) {
                    playerData.renderedTime = mediaTime;
                } else if (diff > 0) {
                    playerData.renderedTime += diff * 0.25;
                }
            }

            if (duration > 0) {
                playerData.renderedTime = Math.max(0, Math.min(duration, playerData.renderedTime));
            }

            renderSmoothAt(playerData.renderedTime, true);
            playerData.smoothRafId = requestAnimationFrame(step);
        };

        playerData.smoothRafId = requestAnimationFrame(step);
    }

    if (audioEl) {
        audioEl.addEventListener("waiting", () => {
            playerData.isBuffering = true;
        });
        audioEl.addEventListener("stalled", () => {
            playerData.isBuffering = true;
        });
        audioEl.addEventListener("playing", () => {
            playerData.isBuffering = false;
            snapClock(audioEl.currentTime);
        });
        audioEl.addEventListener("seeked", () => {
            snapClock(audioEl.currentTime);
            renderSmoothAt(audioEl.currentTime, ws.isPlaying() || audioEl.currentTime > 0);
        });
    }

    ws.on("decode", (duration) => {
        if (durationEl && Number.isFinite(duration) && duration > 0) {
            durationEl.textContent = formatTime(duration);
        }
    });

    ws.on("ready", (duration) => {
        if (durationEl && Number.isFinite(duration) && duration > 0 && !(song.duration > 0)) {
            durationEl.textContent = formatTime(duration);
        }
        if (!playerData.basePeaks) {
            const exported = ws.exportPeaks?.({ channels: 1, maxLength: 800, precision: 4 })?.[0];
            if (Array.isArray(exported) && exported.length > 0) {
                playerData.basePeaks = exported;
                updateWaveformForLufs(playerData);
            }
        }
    });

    ws.on("seeking", (currentTime) => {
        snapClock(currentTime);
        renderSmoothAt(currentTime, ws.isPlaying() || currentTime > 0);
    });

    ws.on("interaction", (newTime) => {
        snapClock(newTime);
        renderSmoothAt(newTime, ws.isPlaying() || newTime > 0);
    });

    ws.on("timeupdate", (currentTime) => {
        if (!ws.isPlaying()) {
            setDisplayedTime(currentTime);
        }
    });

    ws.on("play", () => {
        const graph = ensureAudioGraph(playerData);
        if (graph?.ctx?.state === "suspended") {
            graph.ctx.resume().catch(() => {});
        }
        if (playerData.lufsEnabled && playerData.lufsMeasured === null) {
            ensureClientLufsMeasurement(playerData);
        }
        pauseOthers(song.id);
        document.querySelectorAll(".song-card.active").forEach((otherCard) => {
            if (otherCard !== card) {
                otherCard.classList.remove("active");
            }
        });
        if (card && card.classList) card.classList.add("active");
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "pause";
        }
        startSmoothLoop();
    });

    ws.on("pause", () => {
        stopSmoothLoop();
        const current = audioEl ? audioEl.currentTime : ws.getCurrentTime();
        snapClock(current);
        renderSmoothAt(current, current > 0);
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "play_arrow";
        }
    });

    ws.on("finish", () => {
        stopSmoothLoop();
        snapClock(0);
        updatePlayheadPosition(0, false);
        if (card && card.classList) card.classList.remove("active");
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "play_arrow";
        }
    });
}

function showError(songId, message, container) {
    const card = container.closest(".song-card") || document;
    const errorEl = card.querySelector(`#error-${songId}`);
    if (errorEl) {
        errorEl.classList.remove("hidden");
        errorEl.textContent = message;
    }
    container.style.opacity = "0.5";
}

function buildWsOptions(container, waveGradient, progressGradient, song, mediaEl, initialPeaks = null, height = 52) {
    const opts = {
        container,
        waveColor: waveGradient,
        progressColor: progressGradient,
        barWidth: 2,
        barGap: 1,
        barRadius: 2,
        height,
        cursorWidth: 0,
        dragToSeek: true,
        normalize: false,
        sampleRate: 44100,
        media: mediaEl,
        plugins: [
            Hover.create({
                lineColor: "rgba(255, 65, 65, 0.38)",
                lineWidth: 2,
                labelBackground: "rgba(255, 65, 65, 0.35)",
                labelColor: "rgba(255, 255, 255, 0.82)",
                labelSize: "11px",
                labelPreferLeft: false,
            }),
        ],
    };

    const resolvedPeaks =
        Array.isArray(initialPeaks) && initialPeaks.length > 0
            ? initialPeaks
            : Array.isArray(song.peaks) && song.peaks.length > 0
              ? song.peaks
              : null;

    if (resolvedPeaks) {
        opts.peaks = [resolvedPeaks];
        if (Number.isFinite(song.duration) && song.duration > 0) {
            opts.duration = song.duration;
        }
    }

    return opts;
}

/**
 * Initialize a WaveSurfer player for a song or video audio track.
 * Uses precomputed peaks + HTML5 <audio>/<video> streaming for instant playback without full-file download.
 */
export function initPlayer(song, waveformSelector, { height = 52, mediaElement = null } = {}) {
    const container = document.querySelector(waveformSelector);
    if (!container) return null;

    if (players.has(song.id)) {
        destroyPlayer(song.id);
    }

    const audioUrl = song.streamUrl || song.url;
    if (!audioUrl) return null;

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const { waveGradient, progressGradient } = createGradients(ctx, Math.round(height * 1.8));

    const hasPrecomputedPeaks = Array.isArray(song.peaks) && song.peaks.length > 0;
    const initialPeaks = hasPrecomputedPeaks
        ? transformPeaksForLufs(song.peaks, {
              lufsIntegrated: song.lufs,
              truePeakDb: song.truePeak,
              enabled: true,
          })
        : null;
    container.dataset.lufsMode = "normalized";

    let mediaEl = mediaElement || null;
    if (mediaEl) {
        mediaEl.crossOrigin = "anonymous";
        mediaEl.preload = "metadata";
        mediaEl.controlsList = "nodownload";
        if (!mediaEl.dataset.boundContextMenu) {
            mediaEl.addEventListener("contextmenu", (e) => e.preventDefault());
            mediaEl.dataset.boundContextMenu = "1";
        }
        if (mediaEl.getAttribute("src") !== audioUrl) {
            mediaEl.src = audioUrl;
        }
    } else {
        // Stream-only HTML5 audio element (defer network Range reads until Play when peaks exist)
        mediaEl = new Audio();
        mediaEl.crossOrigin = "anonymous";
        mediaEl.preload = hasPrecomputedPeaks ? "none" : "metadata";
        mediaEl.controlsList = "nodownload";
        mediaEl.addEventListener("contextmenu", (e) => e.preventDefault());
        mediaEl.src = audioUrl;
    }

    const useProvidedMedia = hasPrecomputedPeaks || Boolean(mediaElement);
    const baseOpts = buildWsOptions(
        container,
        waveGradient,
        progressGradient,
        song,
        useProvidedMedia ? mediaEl : undefined,
        initialPeaks,
        height,
    );
    if (!useProvidedMedia) {
        delete baseOpts.media;
        baseOpts.url = audioUrl;
    } else if (!hasPrecomputedPeaks) {
        baseOpts.url = audioUrl;
    }

    const ws = WaveSurfer.create(baseOpts);
    const resolvedAudioEl = useProvidedMedia ? mediaEl : ws.getMediaElement?.() || null;
    if (resolvedAudioEl) {
        resolvedAudioEl.crossOrigin = "anonymous";
    }

    const playerData = {
        ws,
        song,
        audioEl: resolvedAudioEl,
        audioUrl,
        container,
        card: container.closest(".song-card") || document,
        basePeaks: hasPrecomputedPeaks ? song.peaks.slice() : null,
        spectrogramRendered: false,
        spectrogramVisible: false,
        spectrogramScale: "logarithmic",
        specViewerEl: null,
        specPlayheadEl: null,
        syncPlayhead: null,
        smoothRafId: null,
        renderedTime: 0,
        lastMediaTime: 0,
        lastPerfNow: 0,
        currentRatio: 0,
        playheadVisible: false,
        resizeObserver: null,
        isBuffering: false,
        lufsEnabled: true,
        lufsMeasured: Number.isFinite(song.lufs) ? song.lufs : null,
        truePeakMeasured: Number.isFinite(song.truePeak) ? song.truePeak : null,
        lufsMeasuring: false,
        audioGraph: null,
    };
    players.set(song.id, playerData);

    attachPlayerEvents(playerData, song, container, playerData.audioEl);
    applyLufsGain(playerData, { immediate: true });

    ws.on("error", (err) => {
        console.error(`Error loading song ${song.id}:`, err);
        showError(song.id, "Failed to load audio stream. Please try again.", container);
    });

    return ws;
}

function renderAxisTicks(axisEl, scale) {
    if (!axisEl) return;
    axisEl.innerHTML = "";
    const isLin = scale === "linear";
    const ticks = isLin ? LIN_TICKS : LOG_TICKS;
    const minLog = Math.log10(20);
    const maxLog = Math.log10(20000);

    ticks.forEach((hz) => {
        const pctFromTop = isLin
            ? ((20000 - hz) / 20000) * 100
            : ((maxLog - Math.log10(hz)) / (maxLog - minLog)) * 100;
        const clampedTop = Math.max(3.5, Math.min(96.5, pctFromTop));

        const tick = document.createElement("span");
        tick.className = "spec-axis-tick";
        tick.style.top = `${clampedTop}%`;
        tick.textContent = formatFrequency(hz);
        axisEl.appendChild(tick);
    });
}

function buildSpectrogramViewer(playerData, songId) {
    const scope = playerData.card || document;
    const specContainer = scope.querySelector(`#spectrogram-${songId}`);
    if (!specContainer) return;

    const scaleParam = playerData.spectrogramScale === "linear" ? "lin" : "log";

    specContainer.innerHTML = `
        <div class="spec-viewer">
            <img class="spec-image" src="/api/tracks/${songId}/spectrogram?scale=${scaleParam}" alt="Frequency spectrogram" draggable="false" />
            <div class="spec-axis"></div>
            <div class="spec-playhead hidden"></div>
            <div class="spec-hover-line hidden"></div>
            <div class="spec-hover-label hidden"></div>
            <div class="spec-loading">
                <div class="spinner"></div>
                <span>Loading spectrogram…</span>
            </div>
        </div>
    `;

    const viewer = specContainer.querySelector(".spec-viewer");
    const img = specContainer.querySelector(".spec-image");
    const axis = specContainer.querySelector(".spec-axis");
    const playhead = specContainer.querySelector(".spec-playhead");
    const hoverLine = specContainer.querySelector(".spec-hover-line");
    const hoverLabel = specContainer.querySelector(".spec-hover-label");
    const loader = specContainer.querySelector(".spec-loading");

    playerData.specViewerEl = viewer;
    playerData.specPlayheadEl = playhead;
    if (viewer) {
        playerData.resizeObserver?.observe(viewer);
    }
    renderAxisTicks(axis, playerData.spectrogramScale);

    img.addEventListener("load", () => {
        loader?.classList.add("hidden");
    });

    img.addEventListener("error", () => {
        if (loader) {
            loader.innerHTML = `<span class="text-red-300 text-xs">Failed to load spectrogram.</span>`;
        }
    });

    viewer.addEventListener("pointermove", (e) => {
        const rect = viewer.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const x = Math.max(0, Math.min(rect.width - 1, e.clientX - rect.left));
        const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
        const xRatio = x / rect.width;
        const yFracFromBottom = 1 - y / rect.height;

        const isLin = playerData.spectrogramScale === "linear";
        const hz = isLin
            ? yFracFromBottom * 20000
            : Math.pow(10, Math.log10(20) + yFracFromBottom * (Math.log10(20000) - Math.log10(20)));

        const dur = getEffectiveDuration(playerData.song, playerData.ws);
        const timeStr = dur > 0 ? formatTime(xRatio * dur) : "";
        const freqStr = formatFrequency(hz);

        hoverLine.classList.remove("hidden");
        hoverLine.style.transform = `translate3d(${x}px, 0, 0)`;

        hoverLabel.classList.remove("hidden");
        hoverLabel.textContent = timeStr ? `${freqStr} · ${timeStr}` : freqStr;

        const lw = hoverLabel.offsetWidth || 84;
        const lh = hoverLabel.offsetHeight || 20;
        const labelX = x + lw + 10 > rect.width ? Math.max(4, x - lw - 6) : x + 6;
        const labelY = Math.max(4, Math.min(rect.height - lh - 4, y - lh - 4));
        hoverLabel.style.transform = `translate3d(${labelX}px, ${labelY}px, 0)`;
    });

    viewer.addEventListener("pointerleave", () => {
        hoverLine.classList.add("hidden");
        hoverLabel.classList.add("hidden");
    });

    viewer.addEventListener("click", (e) => {
        const rect = viewer.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        playerData.ws.seekTo(ratio);
        playerData.syncPlayhead?.(ratio, true);
    });

    playerData.spectrogramRendered = true;
}

function updateScaleButtonsUi(scope, songId, scale) {
    scope.querySelectorAll(`[data-spec-scale-group="${songId}"] [data-spec-scale]`).forEach((btn) => {
        const active = btn.dataset.specScale === scale;
        btn.classList.toggle("bg-primary", active);
        btn.classList.toggle("text-black", active);
        btn.classList.toggle("text-white/60", !active);
        btn.classList.toggle("hover:text-white", !active);
    });
}

/**
 * Toggle spectrogram visibility below the waveform.
 * Uses server-cached 1200x256 PNGs so display is instant.
 */
export function toggleSpectrogram(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;

    const scope = playerData.card || document;
    const toggleBtn = scope.querySelector(`[data-toggle-id="${songId}"]`);
    const scaleGroup = scope.querySelector(`[data-spec-scale-group="${songId}"]`);
    const wrapper = scope.querySelector(`#spectrogram-wrapper-${songId}`);
    if (!wrapper) return;

    if (!playerData.spectrogramVisible) {
        wrapper.style.display = "block";
        if (!playerData.spectrogramRendered) {
            buildSpectrogramViewer(playerData, songId);
        }

        const dur = getEffectiveDuration(playerData.song, playerData.ws);
        if (dur > 0 && (playerData.ws.isPlaying() || playerData.renderedTime > 0)) {
            playerData.syncPlayhead?.(Math.min(1, playerData.renderedTime / dur), true);
        }

        playerData.spectrogramVisible = true;
        scaleGroup?.classList.remove("hidden");
        updateScaleButtonsUi(scope, songId, playerData.spectrogramScale);
        if (toggleBtn) {
            toggleBtn.classList.add("active");
            toggleBtn.querySelector(".view-label").textContent = "Hide";
            toggleBtn.querySelector(".material-symbols-outlined").textContent = "graphic_eq";
        }
    } else {
        wrapper.style.display = "none";
        playerData.spectrogramVisible = false;
        scaleGroup?.classList.add("hidden");
        if (toggleBtn) {
            toggleBtn.classList.remove("active");
            toggleBtn.querySelector(".view-label").textContent = "Spectrogram";
            toggleBtn.querySelector(".material-symbols-outlined").textContent = "equalizer";
        }
    }
}

export function setSpectrogramScale(songId, scale) {
    const nextScale = scale === "linear" ? "linear" : "logarithmic";
    const playerData = players.get(songId);
    if (!playerData || playerData.spectrogramScale === nextScale) return;

    const scope = playerData.card || document;
    playerData.spectrogramScale = nextScale;
    updateScaleButtonsUi(scope, songId, nextScale);

    if (!playerData.spectrogramRendered) return;

    const viewer = playerData.specViewerEl;
    const img = viewer?.querySelector(".spec-image");
    const axis = viewer?.querySelector(".spec-axis");
    const loader = viewer?.querySelector(".spec-loading");

    if (axis) renderAxisTicks(axis, nextScale);
    if (img) {
        loader?.classList.remove("hidden");
        const scaleParam = nextScale === "linear" ? "lin" : "log";
        img.src = `/api/tracks/${songId}/spectrogram?scale=${scaleParam}`;
    }
}

export function togglePlay(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;
    const graph = ensureAudioGraph(playerData);
    if (graph?.ctx?.state === "suspended") {
        graph.ctx.resume().catch(() => {});
    }
    playerData.ws.playPause();
}

export function toggleLufsNormalization(songId) {
    const playerData = players.get(songId);
    if (!playerData) return false;
    playerData.lufsEnabled = !playerData.lufsEnabled;

    if (playerData.audioGraph?.ctx?.state === "suspended") {
        playerData.audioGraph.ctx.resume().catch(() => {});
    }
    if (playerData.lufsEnabled && playerData.lufsMeasured === null) {
        ensureClientLufsMeasurement(playerData);
    }
    applyLufsGain(playerData, { immediate: false });
    updateWaveformForLufs(playerData);
    return playerData.lufsEnabled;
}

export function getPlayer(songId) {
    return players.get(songId);
}

function cleanupPlayerInstance(playerData) {
    if (!playerData) return;
    if (playerData.smoothRafId !== null) {
        cancelAnimationFrame(playerData.smoothRafId);
        playerData.smoothRafId = null;
    }
    if (playerData.resizeObserver) {
        try {
            playerData.resizeObserver.disconnect();
        } catch {
            // ignore resizeObserver disconnect errors
        }
        playerData.resizeObserver = null;
    }
    if (playerData.audioGraph) {
        const { source, dryGain, boostGain, limiter, limitedOutGain } = playerData.audioGraph;
        for (const node of [source, dryGain, boostGain, limiter, limitedOutGain]) {
            try {
                node?.disconnect();
            } catch {
                // ignore node disconnect errors
            }
        }
        playerData.audioGraph = null;
    }
    const audioEl = playerData.audioEl || playerData.ws?.getMediaElement?.();
    if (audioEl) {
        try {
            audioEl.pause();
            audioEl.removeAttribute("src");
            audioEl.load();
        } catch {
            // ignore media cleanup errors
        }
    }
    try {
        playerData.ws?.destroy();
    } catch {
        // ignore destroy cleanup errors
    }
}

export function destroyPlayer(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;
    cleanupPlayerInstance(playerData);
    players.delete(songId);
}

export function destroyAllPlayers() {
    players.forEach((player) => {
        cleanupPlayerInstance(player);
    });
    players.clear();
}

export function updateAllWaveformColors() {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const { waveGradient, progressGradient } = createGradients(ctx, 150);
    players.forEach((playerData) => {
        if (playerData.ws) {
            playerData.ws.setOptions({ waveColor: waveGradient, progressColor: progressGradient });
        }
    });
}
