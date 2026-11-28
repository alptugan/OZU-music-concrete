import WaveSurfer from "wavesurfer.js";
import Spectrogram from "wavesurfer.js/dist/plugins/spectrogram.esm.js";
import Hover from "wavesurfer.js/dist/plugins/hover.esm.js";

// Store all active wavesurfer instances keyed by song id
const players = new Map();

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
        if (!playheadEl) return;
        if (!visible) {
            playheadEl.classList.add("hidden");
            return;
        }
        playheadEl.classList.remove("hidden");
        const width = container.clientWidth || 0;
        if (width <= 0) return;
        const clampedX = Math.max(0, Math.min(width - 2, ratio * width));
        playheadEl.style.transform = `translate3d(${clampedX}px, 0, 0)`;
        if (playheadLabel) {
            const labelWidth = playheadLabel.offsetWidth || 36;
            playheadEl.classList.toggle("flip-left", clampedX + labelWidth + 6 > width);
        }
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

            // Reconcile smoothly with HTML5 audio clock without ever jittering backward on coarse ticks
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

function buildWsOptions(container, waveGradient, progressGradient, song, mediaEl) {
    const opts = {
        container,
        waveColor: waveGradient,
        progressColor: progressGradient,
        barWidth: 2,
        barGap: 1,
        barRadius: 2,
        height: 80,
        cursorWidth: 0,
        dragToSeek: true,
        normalize: true,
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

    if (Array.isArray(song.peaks) && song.peaks.length > 0) {
        opts.peaks = [song.peaks];
        if (Number.isFinite(song.duration) && song.duration > 0) {
            opts.duration = song.duration;
        }
    }

    return opts;
}

/**
 * Initialize a WaveSurfer player for a song.
 * Uses precomputed peaks + HTML5 <audio> streaming for instant playback without full-file download.
 */
export function initPlayer(song, waveformSelector) {
    const container = document.querySelector(waveformSelector);
    if (!container) return null;

    if (players.has(song.id)) {
        destroyPlayer(song.id);
    }

    const audioUrl = song.streamUrl || song.url;
    if (!audioUrl) return null;

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const { waveGradient, progressGradient } = createGradients(ctx, 150);

    const hasPrecomputedPeaks = Array.isArray(song.peaks) && song.peaks.length > 0;

    // Stream-only HTML5 audio element
    const audio = new Audio();
    audio.preload = hasPrecomputedPeaks ? "metadata" : "auto";
    audio.controlsList = "nodownload";
    audio.addEventListener("contextmenu", (e) => e.preventDefault());
    audio.src = audioUrl;

    const baseOpts = buildWsOptions(
        container,
        waveGradient,
        progressGradient,
        song,
        hasPrecomputedPeaks ? audio : undefined,
    );
    if (!hasPrecomputedPeaks) {
        delete baseOpts.media;
        baseOpts.url = audioUrl;
    }

    const ws = WaveSurfer.create(baseOpts);

    const playerData = {
        ws,
        audioEl: hasPrecomputedPeaks ? audio : ws.getMediaElement?.() || null,
        audioUrl,
        container,
        card: container.closest(".song-card") || document,
        spectrogramPlugin: null,
        spectrogramVisible: false,
        spectrogramCreating: false,
        spectrogramScale: "logarithmic",
        hasRealDecodedAudio: !hasPrecomputedPeaks,
        smoothRafId: null,
        renderedTime: 0,
        lastMediaTime: 0,
        lastPerfNow: 0,
        isBuffering: false,
    };
    players.set(song.id, playerData);

    attachPlayerEvents(playerData, song, container, playerData.audioEl);

    ws.on("error", (err) => {
        console.error(`Error loading song ${song.id}:`, err);
        showError(song.id, "Failed to load audio stream. Please try again.", container);
    });

    return ws;
}

async function ensureRealDecodedAudio(playerData) {
    if (playerData.hasRealDecodedAudio) return;

    const res = await fetch(playerData.audioUrl, { credentials: "same-origin" });
    if (!res.ok) {
        throw new Error(`Failed to fetch audio for spectrogram (${res.status})`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const audioCtx = new AudioCtx({ sampleRate: 44100 });
    try {
        const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
        playerData.ws.decodedData = decodedBuffer;
        playerData.hasRealDecodedAudio = true;
    } finally {
        await audioCtx.close().catch(() => {});
    }
}

function createSpectrogramPlugin(playerData, songId) {
    const scope = playerData.card || document;
    const spectrogramContainer = scope.querySelector(`#spectrogram-${songId}`);
    const scale = playerData.spectrogramScale === "linear" ? "linear" : "logarithmic";
    const plugin = playerData.ws.registerPlugin(
        Spectrogram.create({
            container: spectrogramContainer || undefined,
            labels: true,
            height: 256,
            splitChannels: false,
            scale,
            frequencyMin: scale === "logarithmic" ? 20 : 0,
            frequencyMax: 20000,
            fftSamples: 1024,
            labelsColor: "#a0a0a0",
            labelsBackground: "#0a0a0abb",
            sampleRate: 44100,
        }),
    );
    if (plugin.wrapper) {
        plugin.wrapper.style.display = "";
    }
    return plugin;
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
 * Lazily decodes full audio only when the user requests the spectrogram.
 */
export async function toggleSpectrogram(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;

    const { card, container: waveformContainer } = playerData;
    const scope = card || document;
    const toggleBtn = scope.querySelector(`[data-toggle-id="${songId}"]`);
    const scaleGroup = scope.querySelector(`[data-spec-scale-group="${songId}"]`);
    if (!waveformContainer) return;

    if (!playerData.spectrogramVisible) {
        if (playerData.spectrogramCreating) return;

        if (!playerData.spectrogramPlugin) {
            playerData.spectrogramCreating = true;

            const loader = document.createElement("div");
            loader.className = "spectrogram-loading";
            loader.innerHTML = '<div class="spinner"></div><span>Generating spectrogram…</span>';
            waveformContainer.parentNode.insertBefore(loader, waveformContainer.nextSibling);

            try {
                await ensureRealDecodedAudio(playerData);
                playerData.spectrogramPlugin = createSpectrogramPlugin(playerData, songId);

                const existingLoader = waveformContainer.parentNode.querySelector(".spectrogram-loading");
                if (existingLoader) existingLoader.remove();
                playerData.spectrogramCreating = false;
            } catch (err) {
                console.error("Spectrogram creation failed:", err);
                const existingLoader = waveformContainer.parentNode.querySelector(".spectrogram-loading");
                if (existingLoader) existingLoader.remove();
                playerData.spectrogramCreating = false;
                return;
            }
        } else if (playerData.spectrogramPlugin.wrapper) {
            playerData.spectrogramPlugin.wrapper.style.display = "";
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
        if (playerData.spectrogramPlugin && playerData.spectrogramPlugin.wrapper) {
            playerData.spectrogramPlugin.wrapper.style.display = "none";
        }
        if (playerData.spectrogramCreating) {
            playerData.spectrogramCreating = false;
            const loader = waveformContainer.parentNode.querySelector(".spectrogram-loading");
            if (loader) loader.remove();
        }
        playerData.spectrogramVisible = false;
        scaleGroup?.classList.add("hidden");
        if (toggleBtn) {
            toggleBtn.classList.remove("active");
            toggleBtn.querySelector(".view-label").textContent = "Spectrogram";
            toggleBtn.querySelector(".material-symbols-outlined").textContent = "equalizer";
        }
    }
}

export async function setSpectrogramScale(songId, scale) {
    const nextScale = scale === "linear" ? "linear" : "logarithmic";
    const playerData = players.get(songId);
    if (!playerData || playerData.spectrogramCreating || playerData.spectrogramScale === nextScale) return;

    const scope = playerData.card || document;
    playerData.spectrogramScale = nextScale;
    updateScaleButtonsUi(scope, songId, nextScale);

    if (!playerData.spectrogramVisible) return;

    playerData.spectrogramCreating = true;
    try {
        await ensureRealDecodedAudio(playerData);
        if (playerData.spectrogramPlugin) {
            try {
                playerData.spectrogramPlugin.destroy();
            } catch {
                // ignore
            }
            playerData.spectrogramPlugin = null;
        }
        const spectrogramContainer = scope.querySelector(`#spectrogram-${songId}`);
        if (spectrogramContainer) spectrogramContainer.innerHTML = "";
        playerData.spectrogramPlugin = createSpectrogramPlugin(playerData, songId);
    } catch (err) {
        console.error("Failed to switch spectrogram scale:", err);
    } finally {
        playerData.spectrogramCreating = false;
    }
}

export function togglePlay(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;
    playerData.ws.playPause();
}

export function getPlayer(songId) {
    return players.get(songId);
}

export function destroyPlayer(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;
    if (playerData.smoothRafId !== null) {
        cancelAnimationFrame(playerData.smoothRafId);
        playerData.smoothRafId = null;
    }
    try {
        playerData.ws.destroy();
    } catch {
        // ignore destroy cleanup errors
    }
    players.delete(songId);
}

export function destroyAllPlayers() {
    players.forEach((player) => {
        if (player.smoothRafId !== null) {
            cancelAnimationFrame(player.smoothRafId);
            player.smoothRafId = null;
        }
        try {
            player.ws.destroy();
        } catch {
            // ignore
        }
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
