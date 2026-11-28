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

/**
 * Attach event listeners to a wavesurfer instance.
 */
function attachPlayerEvents(ws, song) {
    const timeEl = document.getElementById(`time-${song.id}`);
    const durationEl = document.getElementById(`duration-${song.id}`);

    if (durationEl && Number.isFinite(song.duration) && song.duration > 0) {
        durationEl.textContent = formatTime(song.duration);
    }

    ws.on("decode", (duration) => {
        if (durationEl && Number.isFinite(duration) && duration > 0) {
            durationEl.textContent = formatTime(duration);
        }
    });

    ws.on("ready", (duration) => {
        if (durationEl && Number.isFinite(duration) && duration > 0) {
            durationEl.textContent = formatTime(duration);
        }
    });

    ws.on("timeupdate", (currentTime) => {
        if (timeEl) timeEl.textContent = formatTime(currentTime);
    });

    const playBtn = document.querySelector(`[data-play-id="${song.id}"]`);
    const songCard = document.querySelector(`.song-card[data-song-id="${song.id}"]`);

    ws.on("play", () => {
        pauseOthers(song.id);
        document.querySelectorAll(".song-card.active").forEach((card) => {
            if (card.dataset.songId !== String(song.id)) {
                card.classList.remove("active");
            }
        });
        if (songCard) songCard.classList.add("active");
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "pause";
        }
    });

    ws.on("pause", () => {
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "play_arrow";
        }
    });

    ws.on("finish", () => {
        if (songCard) songCard.classList.remove("active");
        if (playBtn) {
            playBtn.querySelector(".material-symbols-outlined").textContent = "play_arrow";
        }
    });
}

function showError(songId, message, container) {
    const errorEl = document.getElementById(`error-${songId}`);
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

    const baseOpts = buildWsOptions(container, waveGradient, progressGradient, song, hasPrecomputedPeaks ? audio : undefined);
    if (!hasPrecomputedPeaks) {
        delete baseOpts.media;
        baseOpts.url = audioUrl;
    }

    const ws = WaveSurfer.create(baseOpts);

    const playerData = {
        ws,
        audioUrl,
        spectrogramPlugin: null,
        spectrogramVisible: false,
        spectrogramCreating: false,
        hasRealDecodedAudio: !hasPrecomputedPeaks,
    };
    players.set(song.id, playerData);

    attachPlayerEvents(ws, song);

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

    const { ws } = playerData;
    const toggleBtn = document.querySelector(`[data-toggle-id="${songId}"]`);
    const waveformContainer = document.getElementById(`waveform-${songId}`);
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
                const spectrogramContainer = document.getElementById(`spectrogram-${songId}`);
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
    try {
        playerData.ws.destroy();
    } catch {
        // ignore destroy cleanup errors
    }
    players.delete(songId);
}

export function destroyAllPlayers() {
    players.forEach((player) => {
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
