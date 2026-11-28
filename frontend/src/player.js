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

/**
 * Attach event listeners and smooth 60fps progress interpolation to a wavesurfer instance.
 */
function attachPlayerEvents(playerData, song, container, audioEl) {
    const { ws } = playerData;
    const card = container.closest(".song-card") || document;
    playerData.card = card;

    const timeEl = card.querySelector(`#time-${song.id}`);
    const durationEl = card.querySelector(`#duration-${song.id}`);
    const playBtn = card.querySelector(`[data-play-id="${song.id}"]`);

    if (durationEl && Number.isFinite(song.duration) && song.duration > 0) {
        durationEl.textContent = formatTime(song.duration);
    }

    let lastFormattedTime = "";
    function setDisplayedTime(seconds) {
        if (!timeEl) return;
        const formatted = formatTime(seconds);
        if (formatted !== lastFormattedTime) {
            lastFormattedTime = formatted;
            timeEl.textContent = formatted;
        }
    }

    function stopSmoothLoop() {
        if (playerData.smoothRafId !== null) {
            cancelAnimationFrame(playerData.smoothRafId);
            playerData.smoothRafId = null;
        }
    }

    function renderSmoothAt(seconds) {
        const duration = getEffectiveDuration(song, ws);
        if (duration <= 0) return;
        const ratio = Math.max(0, Math.min(1, seconds / duration));
        ws.renderer?.renderProgress(ratio, ws.isPlaying());
        setDisplayedTime(seconds);
    }

    function anchorClock(seconds) {
        playerData.lastMediaTime = seconds;
        playerData.lastPerfNow = performance.now();
    }

    function startSmoothLoop() {
        stopSmoothLoop();
        // Disable WaveSurfer's internal rAF timer while playing so our smooth interpolator owns progress
        ws.timer?.stop();
        anchorClock(audioEl ? audioEl.currentTime : ws.getCurrentTime());

        const step = (now) => {
            if (!ws.isPlaying()) {
                playerData.smoothRafId = null;
                return;
            }
            const mediaTime = audioEl ? audioEl.currentTime : ws.getCurrentTime();
            const rate = audioEl?.playbackRate || 1;
            const duration = getEffectiveDuration(song, ws);

            if (Math.abs(mediaTime - playerData.lastMediaTime) > 0.002) {
                playerData.lastMediaTime = mediaTime;
                playerData.lastPerfNow = now;
            }

            const elapsed = playerData.isBuffering
                ? 0
                : Math.min(0.35, ((now - playerData.lastPerfNow) / 1000) * rate);
            const smoothTime = duration > 0 ? Math.min(duration, playerData.lastMediaTime + elapsed) : mediaTime;

            renderSmoothAt(smoothTime);
            playerData.smoothRafId = requestAnimationFrame(step);
        };

        playerData.smoothRafId = requestAnimationFrame(step);
    }

    if (audioEl) {
        audioEl.addEventListener("waiting", () => {
            playerData.isBuffering = true;
            anchorClock(audioEl.currentTime);
        });
        audioEl.addEventListener("stalled", () => {
            playerData.isBuffering = true;
        });
        audioEl.addEventListener("playing", () => {
            playerData.isBuffering = false;
            anchorClock(audioEl.currentTime);
        });
        audioEl.addEventListener("seeked", () => {
            anchorClock(audioEl.currentTime);
            renderSmoothAt(audioEl.currentTime);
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
        anchorClock(currentTime);
        renderSmoothAt(currentTime);
    });

    ws.on("interaction", (newTime) => {
        anchorClock(newTime);
        renderSmoothAt(newTime);
    });

    ws.on("timeupdate", (currentTime) => {
        // When paused, allow seek/reset updates; while playing, the 60fps loop drives rendering smoothly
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
        anchorClock(current);
        renderSmoothAt(current);
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "play_arrow";
        }
    });

    ws.on("finish", () => {
        stopSmoothLoop();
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
        dragToSeek: true,
        normalize: true,
        sampleRate: 12000,
        media: mediaEl,
        plugins: [
            Hover.create({
                lineColor: "#ff4141",
                lineWidth: 1,
                labelBackground: "#333333aa",
                labelColor: "#fff",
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
        hasRealDecodedAudio: !hasPrecomputedPeaks,
        smoothRafId: null,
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
    const audioCtx = new AudioCtx({ sampleRate: 12000 });
    try {
        const decodedBuffer = await audioCtx.decodeAudioData(arrayBuffer);
        playerData.ws.decodedData = decodedBuffer;
        playerData.hasRealDecodedAudio = true;
    } finally {
        await audioCtx.close().catch(() => {});
    }
}

/**
 * Toggle spectrogram visibility below the waveform.
 * Lazily decodes full audio only when the user requests the spectrogram.
 */
export async function toggleSpectrogram(songId) {
    const playerData = players.get(songId);
    if (!playerData) return;

    const { ws, card, container: waveformContainer } = playerData;
    const scope = card || document;
    const toggleBtn = scope.querySelector(`[data-toggle-id="${songId}"]`);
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
                const spectrogramContainer = scope.querySelector(`#spectrogram-${songId}`);
                playerData.spectrogramPlugin = ws.registerPlugin(
                    Spectrogram.create({
                        container: spectrogramContainer || undefined,
                        labels: true,
                        height: 200,
                        splitChannels: false,
                        scale: "linear",
                        frequencyMax: 6000,
                        frequencyMin: 0,
                        fftSamples: 512,
                        labelsColor: "#a0a0a0",
                        labelsBackground: "#0a0a0abb",
                        sampleRate: 44100,
                    }),
                );

                const existingLoader = waveformContainer.parentNode.querySelector(".spectrogram-loading");
                if (existingLoader) existingLoader.remove();
                playerData.spectrogramCreating = false;

                if (playerData.spectrogramPlugin.wrapper) {
                    playerData.spectrogramPlugin.wrapper.style.display = "";
                }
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
        if (toggleBtn) {
            toggleBtn.classList.remove("active");
            toggleBtn.querySelector(".view-label").textContent = "Spectrogram";
            toggleBtn.querySelector(".material-symbols-outlined").textContent = "equalizer";
        }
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
