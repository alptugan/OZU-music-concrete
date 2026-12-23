import { apiGet } from "./api.js";
import { computeLufsAdjustment } from "./loudness.js";
import { destroyAllPlayers, formatTime, getPlayer, initPlayer, toggleLufsNormalization } from "./player.js";
import { formatDurationSummary } from "./playlistEditor.js";
import { escapeHtml } from "./songRenderer.js";

const COUNTDOWN_SECONDS = 10;

export function initKioskView({ onExit, onSelectPlaylist } = {}) {
    const section = document.getElementById("kiosk-section");

    let activePlaylist = null;
    let currentIndex = 0;
    let phase = "picker"; // "picker" | "countdown" | "tap-to-start" | "playing" | "transition"
    let countdownTimer = null;
    let transitionTimer = null;
    let controlsHideTimer = null;
    let creditsTimers = [];
    let preloadEl = null;
    let lufsEnabled = true;
    let isMuted = false;
    let currentVolume = 1;
    let keydownBound = false;
    let hasUserGesture = false;
    let currentMediaEl = null;
    let renderToken = 0;

    function clearTimers() {
        if (countdownTimer) {
            clearInterval(countdownTimer);
            countdownTimer = null;
        }
        if (transitionTimer) {
            clearTimeout(transitionTimer);
            transitionTimer = null;
        }
        if (controlsHideTimer) {
            clearTimeout(controlsHideTimer);
            controlsHideTimer = null;
        }
        creditsTimers.forEach((id) => clearTimeout(id));
        creditsTimers = [];
    }

    function destroyPreload() {
        if (!preloadEl) return;
        try {
            preloadEl.pause();
            preloadEl.removeAttribute("src");
            preloadEl.load();
        } catch {
            // ignore cleanup errors
        }
        preloadEl = null;
    }

    function onKeyDown(e) {
        if (document.getElementById("kiosk-section")?.classList.contains("hidden")) return;
        if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;

        if (e.key === "Escape") {
            if (document.fullscreenElement) {
                document.exitFullscreen?.().catch(() => {});
            } else if (phase !== "picker") {
                onSelectPlaylist?.(null);
            } else {
                onExit?.();
            }
            return;
        }
        if (e.key === "f" || e.key === "F") {
            toggleFullscreen();
            return;
        }
        if (phase === "playing") {
            if (e.key === " ") {
                e.preventDefault();
                togglePlayPause();
            } else if (e.key === "ArrowRight") {
                e.preventDefault();
                skipTrack(1);
            } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                skipTrack(-1);
            } else if (e.key === "m" || e.key === "M") {
                toggleMute();
            }
        }
    }

    function ensureKeyListener() {
        if (keydownBound) return;
        document.addEventListener("keydown", onKeyDown);
        keydownBound = true;
    }

    function toggleFullscreen() {
        if (document.fullscreenElement) {
            document.exitFullscreen?.().catch(() => {});
        } else {
            const target = section || document.documentElement;
            target.requestFullscreen?.().catch(() => {});
        }
    }

    function setCreditsVisible(visible) {
        const el = section?.querySelector(".kiosk-credits-overlay");
        if (el) el.classList.toggle("is-visible", visible);
    }

    function showControlsTemporarily({ showCredits = true } = {}) {
        const topBar = section?.querySelector(".kiosk-top-bar");
        const bottomBar = section?.querySelector(".kiosk-controls-bar");
        topBar?.classList.add("is-visible");
        bottomBar?.classList.add("is-visible");
        if (showCredits) setCreditsVisible(true);

        if (controlsHideTimer) clearTimeout(controlsHideTimer);
        controlsHideTimer = setTimeout(() => {
            topBar?.classList.remove("is-visible");
            bottomBar?.classList.remove("is-visible");
            if (phase === "playing" && currentMediaEl && !currentMediaEl.paused) {
                const dur = Number(currentMediaEl.duration) || 0;
                const ct = Number(currentMediaEl.currentTime) || 0;
                const inIntro = ct < 8;
                const inOutro = dur > 18 && ct > dur - 8;
                if (dur > 18 && !inIntro && !inOutro) {
                    setCreditsVisible(false);
                }
            }
        }, 4200);
    }

    function scheduleCreditsFades(durationSec) {
        creditsTimers.forEach((id) => clearTimeout(id));
        creditsTimers = [];

        const introShow = setTimeout(() => setCreditsVisible(true), 180);
        creditsTimers.push(introShow);

        if (Number.isFinite(durationSec) && durationSec > 18) {
            const hideTimer = setTimeout(() => setCreditsVisible(false), 8200);
            const outroMs = Math.max(9500, (durationSec - 8) * 1000);
            const outroShow = setTimeout(() => setCreditsVisible(true), outroMs);
            creditsTimers.push(hideTimer, outroShow);
        }
    }

    function startPreloading(track) {
        destroyPreload();
        if (!track?.streamUrl) return;
        const el = track.mediaType === "video" ? document.createElement("video") : document.createElement("audio");
        el.preload = "auto";
        el.muted = true;
        el.crossOrigin = "anonymous";
        el.src = track.streamUrl;
        el.load();
        preloadEl = el;
    }

    function toggleMute() {
        isMuted = !isMuted;
        if (currentMediaEl) {
            currentMediaEl.muted = isMuted;
        }
        const muteIcon = section?.querySelector("[data-kiosk-mute-icon]");
        if (muteIcon) muteIcon.textContent = isMuted ? "volume_off" : "volume_up";
    }

    function togglePlayPause() {
        if (!currentMediaEl) return;
        const icon = section?.querySelector("[data-kiosk-play-icon]");
        if (currentMediaEl.paused) {
            currentMediaEl.play().catch(() => {});
            if (icon) icon.textContent = "pause";
        } else {
            currentMediaEl.pause();
            if (icon) icon.textContent = "play_arrow";
            showControlsTemporarily({ showCredits: true });
        }
    }

    function skipTrack(delta) {
        if (!activePlaylist?.tracks?.length) return;
        const len = activePlaylist.tracks.length;
        currentIndex = (currentIndex + delta + len) % len;
        playCurrentTrack();
    }

    async function renderPicker() {
        if (!section) return;
        const myToken = ++renderToken;
        clearTimers();
        destroyPreload();
        destroyAllPlayers();
        currentMediaEl = null;
        activePlaylist = null;
        phase = "picker";

        section.classList.add("kiosk-picker-mode");
        section.innerHTML = `
            <div class="min-h-[100dvh] w-full flex flex-col px-5 sm:px-8 lg:px-14 py-6 sm:py-10 max-w-[1600px] mx-auto">
                <header class="flex items-center justify-between gap-4 pb-6 border-b border-white/10">
                    <div class="flex items-center gap-3 min-w-0">
                        <img src="/logos/codsonic-mark.svg" alt="" aria-hidden="true" class="h-8 sm:h-10 w-auto flex-shrink-0" />
                        <div class="min-w-0">
                            <span class="block text-[10px] font-bold uppercase tracking-[0.22em] text-primary">Exhibition Mode</span>
                            <h1 class="font-headline text-2xl sm:text-4xl font-black uppercase tracking-tight text-white truncate">Select Kiosk Playlist</h1>
                        </div>
                    </div>
                    <div class="flex items-center gap-2.5 flex-shrink-0">
                        <button type="button" data-kiosk-fullscreen
                            class="kiosk-touch-btn inline-flex items-center gap-2 px-4 rounded-xl bg-white/5 hover:bg-white/15 border border-white/10 text-xs font-bold uppercase tracking-wider text-white/85 cursor-pointer">
                            <span class="material-symbols-outlined text-xl">fullscreen</span>
                            <span class="hidden sm:inline">Fullscreen</span>
                        </button>
                        <button type="button" data-kiosk-exit
                            class="kiosk-touch-btn inline-flex items-center gap-2 px-4 rounded-xl bg-white/5 hover:bg-white/15 border border-white/10 text-xs font-bold uppercase tracking-wider text-white/85 cursor-pointer">
                            <span class="material-symbols-outlined text-xl">close</span>
                            <span class="hidden sm:inline">Exit</span>
                        </button>
                    </div>
                </header>

                <div id="kiosk-picker-body" class="flex-1 flex items-center justify-center py-10">
                    <div class="text-center">
                        <span class="material-symbols-outlined text-4xl text-primary animate-spin">progress_activity</span>
                        <p class="text-white/60 mt-3 text-sm">Loading kiosk playlists...</p>
                    </div>
                </div>
            </div>
        `;

        bindCommonShellClicks();

        try {
            const data = await apiGet("/api/playlists");
            if (myToken !== renderToken) return;
            const playlists = data.playlists || [];
            const body = section.querySelector("#kiosk-picker-body");
            if (!body) return;

            if (playlists.length === 0) {
                body.innerHTML = `
                    <div class="text-center py-16 px-6 max-w-md bg-white/[0.03] rounded-2xl border border-white/10">
                        <span class="material-symbols-outlined text-5xl text-white/35">playlist_play</span>
                        <h2 class="font-headline text-xl font-bold uppercase text-white mt-4">No Playlists Ready</h2>
                        <p class="text-sm text-white/55 mt-2">Create and publish a playlist from Admin -> Playlists to display it here.</p>
                        <button type="button" data-kiosk-exit
                            class="kiosk-touch-btn mt-6 px-6 rounded-xl bg-primary text-black text-xs font-bold uppercase tracking-wider cursor-pointer">
                            Return to Archive
                        </button>
                    </div>
                `;
                return;
            }

            body.className = "flex-1 py-8 sm:py-10";
            body.innerHTML = `
                <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-6 sm:gap-8">
                    ${playlists
                        .map((pl) => {
                            const coverHtml = pl.coverUrl
                                ? `<img src="${escapeHtml(pl.coverUrl)}" alt="${escapeHtml(pl.title)}" class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105" />`
                                : `<div class="w-full h-full bg-gradient-to-br from-primary/20 via-neutral-900 to-black flex items-center justify-center">
                                       <span class="material-symbols-outlined text-6xl text-primary/60">playlist_play</span>
                                   </div>`;
                            const breakdown = [
                                pl.videoCount > 0 ? `${pl.videoCount} video` : "",
                                pl.audioCount > 0 ? `${pl.audioCount} audio` : "",
                            ]
                                .filter(Boolean)
                                .join(" · ");
                            return `
                                <button type="button" data-kiosk-pick="${pl.id}"
                                    class="kiosk-playlist-card group text-left rounded-2xl bg-neutral-900/90 border border-white/10 overflow-hidden flex flex-col cursor-pointer shadow-2xl">
                                    <div class="relative w-full aspect-video overflow-hidden bg-black">
                                        ${coverHtml}
                                        <div class="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent flex items-end justify-between p-4">
                                            <span class="px-2.5 py-1 rounded-full bg-black/75 border border-white/15 text-[11px] font-mono tabular-nums text-white">
                                                ${formatDurationSummary(pl.totalDuration)}
                                            </span>
                                            <span class="w-12 h-12 rounded-full bg-primary text-black flex items-center justify-center shadow-xl group-hover:scale-105 transition-transform">
                                                <span class="material-symbols-outlined text-2xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                                            </span>
                                        </div>
                                    </div>
                                    <div class="p-5 sm:p-6 flex flex-col gap-2 flex-1">
                                        <h2 class="font-headline text-xl sm:text-2xl font-black uppercase tracking-tight text-white group-hover:text-primary transition-colors line-clamp-2">
                                            ${escapeHtml(pl.title)}
                                        </h2>
                                        ${pl.description ? `<p class="text-sm text-white/60 line-clamp-2">${escapeHtml(pl.description)}</p>` : ""}
                                        <div class="mt-auto pt-3 flex items-center flex-wrap gap-2 text-xs font-bold uppercase tracking-wider text-primary/90">
                                            <span>${pl.trackCount} ${pl.trackCount === 1 ? "Track" : "Tracks"}</span>
                                            ${breakdown ? `<span class="text-white/30">·</span><span class="text-white/55 font-normal">${breakdown}</span>` : ""}
                                            <span class="text-white/30">·</span>
                                            <span class="font-mono tabular-nums text-white/80 font-normal">Total ${formatDurationSummary(pl.totalDuration)}</span>
                                        </div>
                                    </div>
                                </button>
                            `;
                        })
                        .join("")}
                </div>
            `;
        } catch (err) {
            if (myToken !== renderToken) return;
            const body = section.querySelector("#kiosk-picker-body");
            if (body) {
                body.innerHTML = `<p class="text-red-300 text-sm">${escapeHtml(err.message || "Failed to load playlists.")}</p>`;
            }
        }
    }

    function renderCountdown() {
        if (!section || !activePlaylist) return;
        clearTimers();
        destroyPreload();
        destroyAllPlayers();
        currentMediaEl = null;
        phase = "countdown";

        section.classList.remove("kiosk-picker-mode");
        const firstTrack = activePlaylist.tracks[0];
        let remaining = COUNTDOWN_SECONDS;
        startPreloading(firstTrack);

        section.innerHTML = `
            <div class="kiosk-stage flex flex-col items-center justify-center p-6 sm:p-10 text-center">
                ${
                    firstTrack?.coverUrl
                        ? `<div class="kiosk-audio-backdrop" style="background-image: url('${escapeHtml(firstTrack.coverUrl)}');"></div>`
                        : ""
                }
                <div class="relative z-10 max-w-2xl flex flex-col items-center gap-6">
                    <div class="flex flex-col items-center gap-2">
                        <span class="px-3 py-1 rounded-full bg-primary/15 border border-primary/40 text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
                            ${escapeHtml(activePlaylist.title)}
                        </span>
                        <span class="text-xs font-mono tabular-nums text-white/65">
                            ${activePlaylist.trackCount} ${activePlaylist.trackCount === 1 ? "track" : "tracks"} · Total ${formatDurationSummary(activePlaylist.totalDuration)}
                        </span>
                    </div>

                    <div class="kiosk-countdown-ring rounded-full border-2 border-primary/30 bg-black/55 backdrop-blur-md flex flex-col items-center justify-center shadow-2xl">
                        <span id="kiosk-countdown-num" class="font-headline text-6xl sm:text-8xl font-black text-white tabular-nums leading-none">${remaining}</span>
                        <span class="text-[11px] font-bold uppercase tracking-[0.2em] text-white/50 mt-2">Starting</span>
                    </div>

                    <div>
                        <p class="text-xs uppercase tracking-widest text-white/45 font-bold">Up First</p>
                        <h2 class="font-headline text-2xl sm:text-4xl font-black text-white mt-1">${escapeHtml(firstTrack.title)}</h2>
                        <p class="text-base text-white/70 mt-1">${escapeHtml(firstTrack.artist)}${firstTrack.year ? ` · ${firstTrack.year}` : ""}</p>
                    </div>

                    <div class="flex flex-wrap items-center justify-center gap-3 pt-2">
                        <button type="button" data-kiosk-start-now
                            class="kiosk-touch-btn inline-flex items-center gap-2 px-7 py-3 rounded-xl bg-primary text-black text-sm font-black uppercase tracking-wider cursor-pointer hover:brightness-110">
                            <span class="material-symbols-outlined text-xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                            <span>Start Now</span>
                        </button>
                        <button type="button" data-kiosk-back
                            class="kiosk-touch-btn inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-sm font-bold uppercase tracking-wider text-white cursor-pointer">
                            <span>Back</span>
                        </button>
                    </div>
                </div>
            </div>
        `;

        countdownTimer = setInterval(() => {
            remaining--;
            const numEl = section.querySelector("#kiosk-countdown-num");
            if (numEl) numEl.textContent = String(Math.max(0, remaining));
            if (remaining <= 0) {
                clearInterval(countdownTimer);
                countdownTimer = null;
                playCurrentTrack();
            }
        }, 1000);
    }

    function renderTapToStartOverlay(track) {
        if (!section) return;
        phase = "tap-to-start";
        const stage = section.querySelector(".kiosk-stage");
        if (!stage) return;
        const overlay = document.createElement("div");
        overlay.dataset.kioskUnlock = "true";
        overlay.className = "fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex flex-col items-center justify-center p-6 text-center";
        overlay.innerHTML = `
            <span class="text-xs font-bold uppercase tracking-[0.2em] text-primary mb-2">${escapeHtml(activePlaylist?.title || "Kiosk Mode")}</span>
            <h2 class="font-headline text-2xl sm:text-4xl font-black text-white max-w-xl">${escapeHtml(track?.title || "")}</h2>
            <p class="text-white/65 mt-2 mb-8">${escapeHtml(track?.artist || "")}</p>
            <button type="button" data-kiosk-unlock-btn
                class="kiosk-touch-btn inline-flex items-center gap-3 px-10 py-5 rounded-2xl bg-primary text-black text-lg font-black uppercase tracking-wider cursor-pointer shadow-2xl hover:brightness-110">
                <span class="material-symbols-outlined text-3xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                <span>Tap to Start</span>
            </button>
        `;
        stage.appendChild(overlay);
    }

    function renderTransitionToNext() {
        if (!section || !activePlaylist?.tracks?.length) return;
        clearTimers();
        destroyAllPlayers();
        currentMediaEl = null;
        phase = "transition";

        const nextIdx = (currentIndex + 1) % activePlaylist.tracks.length;
        const nextTrack = activePlaylist.tracks[nextIdx];
        const gapSec = Math.min(10, Math.max(2, Number(activePlaylist.preloadGapSec) || 4));
        const isLooping = nextIdx === 0;
        startPreloading(nextTrack);

        section.innerHTML = `
            <div class="kiosk-stage flex flex-col items-center justify-center p-6 sm:p-10 text-center">
                ${
                    nextTrack.coverUrl
                        ? `<div class="kiosk-audio-backdrop" style="background-image: url('${escapeHtml(nextTrack.coverUrl)}');"></div>`
                        : ""
                }
                <div class="relative z-10 w-full max-w-xl flex flex-col items-center gap-5">
                    <span class="px-3 py-1 rounded-full bg-white/10 border border-white/15 text-[11px] font-bold uppercase tracking-[0.2em] text-primary">
                        ${isLooping ? "Looping to Start" : "Up Next"}
                    </span>
                    ${
                        nextTrack.coverUrl
                            ? `<img src="${escapeHtml(nextTrack.coverUrl)}" alt="${escapeHtml(nextTrack.title)}" class="w-48 sm:w-64 ${
                                  nextTrack.mediaType === "video" ? "aspect-video" : "aspect-square"
                              } object-cover rounded-2xl border border-white/15 shadow-2xl" />`
                            : ""
                    }
                    <div>
                        <div class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-white/10 text-[10px] font-bold uppercase tracking-wider text-white/80 mb-2">
                            <span class="material-symbols-outlined text-sm">${nextTrack.mediaType === "video" ? "movie" : "graphic_eq"}</span>
                            <span>${nextTrack.mediaType === "video" ? "Video" : "Audio"}</span>
                        </div>
                        <h2 class="font-headline text-2xl sm:text-4xl font-black text-white">${escapeHtml(nextTrack.title)}</h2>
                        <p class="text-base text-white/70 mt-1">${escapeHtml(nextTrack.artist)}${nextTrack.year ? ` · ${nextTrack.year}` : ""}</p>
                    </div>
                    <div class="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                        <div id="kiosk-gap-bar" class="h-full bg-primary rounded-full" style="width: 0%; transition: width ${gapSec}s linear;"></div>
                    </div>
                    <div class="flex items-center gap-3">
                        <button type="button" data-kiosk-skip-gap
                            class="kiosk-touch-btn px-6 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold uppercase tracking-wider text-white cursor-pointer">
                            Play Now
                        </button>
                        <button type="button" data-kiosk-back
                            class="kiosk-touch-btn px-5 rounded-xl bg-transparent hover:bg-white/10 border border-white/10 text-xs font-bold uppercase tracking-wider text-white/70 cursor-pointer">
                            Playlists
                        </button>
                    </div>
                </div>
            </div>
        `;

        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                const bar = section.querySelector("#kiosk-gap-bar");
                if (bar) bar.style.width = "100%";
            });
        });

        transitionTimer = setTimeout(() => {
            transitionTimer = null;
            currentIndex = nextIdx;
            playCurrentTrack();
        }, gapSec * 1000);
    }

    function playCurrentTrack() {
        if (!section || !activePlaylist?.tracks?.length) return;
        clearTimers();
        destroyPreload();
        destroyAllPlayers();
        currentMediaEl = null;
        phase = "playing";

        const track = activePlaylist.tracks[currentIndex];
        const totalTracks = activePlaylist.tracks.length;
        const isVideo = track.mediaType === "video";
        const tagsHtml = (track.tags || [])
            .map(
                (t) =>
                    `<span class="px-2.5 py-1 rounded bg-white/12 border border-white/15 text-primary text-[11px] font-bold uppercase tracking-wider">${escapeHtml(t)}</span>`,
            )
            .join("");
        const lufsAdj = computeLufsAdjustment(track.lufs);
        const durationText = Number.isFinite(track.duration) && track.duration > 0 ? formatTime(track.duration) : "—";

        const stageVisual = isVideo
            ? `<video id="kiosk-video-${track.id}" src="${escapeHtml(track.streamUrl)}" poster="${escapeHtml(
                  track.coverUrl || "",
              )}" playsinline preload="auto" crossorigin="anonymous" class="w-full h-full object-contain bg-black"></video>
               <div class="hidden"><div id="waveform-${track.id}"></div></div>`
            : `<div class="kiosk-audio-backdrop" ${
                  track.coverUrl ? `style="background-image: url('${escapeHtml(track.coverUrl)}');"` : ""
              }></div>
               <div class="relative z-10 w-full h-full flex flex-col items-center justify-center px-6 sm:px-12 pb-28 pt-16 gap-6">
                   ${
                       track.coverUrl
                           ? `<img src="${escapeHtml(track.coverUrl)}" alt="${escapeHtml(track.title)}"
                                  class="w-48 sm:w-64 md:w-72 aspect-square object-cover rounded-2xl border border-white/15 shadow-2xl" />`
                           : `<div class="w-48 sm:w-64 md:w-72 aspect-square rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center">
                                  <span class="material-symbols-outlined text-7xl text-primary/70">graphic_eq</span>
                              </div>`
                   }
                   <div class="kiosk-waveform w-full max-w-4xl">
                       <div id="waveform-${track.id}" class="waveform-container w-full"></div>
                   </div>
               </div>`;

        section.classList.remove("kiosk-picker-mode");
        section.innerHTML = `
            <div class="kiosk-stage song-card" data-song-id="${track.id}">
                ${stageVisual}

                <!-- Auto-hiding Top Bar -->
                <div class="kiosk-top-bar flex items-center justify-between gap-3">
                    <button type="button" data-kiosk-back
                        class="kiosk-touch-btn inline-flex items-center gap-1.5 px-4 rounded-xl bg-black/60 hover:bg-black/80 border border-white/15 text-xs font-bold uppercase tracking-wider text-white cursor-pointer">
                        <span class="material-symbols-outlined text-lg">arrow_back</span>
                        <span>Playlists</span>
                    </button>
                    <div class="text-center min-w-0 px-2">
                        <div class="text-xs font-bold uppercase tracking-widest text-white/80 truncate">${escapeHtml(activePlaylist.title)}</div>
                        <div class="text-[11px] font-mono text-primary tabular-nums">${currentIndex + 1} / ${totalTracks} <span class="text-white/35 mx-1">·</span> <span class="text-white/75">Total ${formatDurationSummary(activePlaylist.totalDuration)}</span></div>
                    </div>
                    <button type="button" data-kiosk-fullscreen aria-label="Toggle fullscreen"
                        class="kiosk-touch-btn inline-flex items-center justify-center px-3 rounded-xl bg-black/60 hover:bg-black/80 border border-white/15 text-white cursor-pointer">
                        <span class="material-symbols-outlined text-xl">fullscreen</span>
                    </button>
                </div>

                <!-- Cinematic Credits Overlay (fade in -> hold -> fade out -> outro fade in) -->
                <div class="kiosk-credits-overlay">
                    <div class="max-w-4xl flex flex-col gap-2.5">
                        <div class="flex flex-wrap items-center gap-2">
                            <span class="px-2 py-0.5 rounded bg-primary text-black text-[10px] font-black uppercase tracking-wider">${isVideo ? "Video" : "Audio"}</span>
                            ${track.year ? `<span class="text-xs font-mono text-white/75 tabular-nums">${escapeHtml(String(track.year))}</span>` : ""}
                            ${tagsHtml}
                        </div>
                        <h1 class="font-headline text-3xl sm:text-5xl lg:text-6xl font-black tracking-tight text-white leading-[1.05]">
                            ${escapeHtml(track.title)}
                        </h1>
                        <p class="text-lg sm:text-2xl font-medium text-primary">${escapeHtml(track.artist)}</p>
                        ${
                            track.description
                                ? `<p class="text-sm sm:text-base text-white/80 max-w-2xl leading-relaxed line-clamp-3 mt-1">${escapeHtml(track.description)}</p>`
                                : ""
                        }
                    </div>
                </div>

                <!-- Auto-hiding Touch Controls Bar -->
                <div class="kiosk-controls-bar">
                    <div class="flex flex-wrap items-center justify-between gap-2 max-w-[1600px] mx-auto">
                        <div class="flex items-center gap-2">
                            <button type="button" data-kiosk-prev aria-label="Previous track"
                                class="kiosk-touch-btn inline-flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer">
                                <span class="material-symbols-outlined text-2xl">skip_previous</span>
                            </button>
                            <button type="button" data-kiosk-toggle-play aria-label="Play or pause"
                                class="kiosk-touch-btn inline-flex items-center justify-center rounded-xl bg-primary text-black cursor-pointer hover:brightness-110">
                                <span data-kiosk-play-icon class="material-symbols-outlined text-2xl" style="font-variation-settings: 'FILL' 1;">pause</span>
                            </button>
                            <button type="button" data-kiosk-next aria-label="Next track"
                                class="kiosk-touch-btn inline-flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer">
                                <span class="material-symbols-outlined text-2xl">skip_next</span>
                            </button>
                            <div class="ml-1 font-mono text-xs sm:text-sm tabular-nums text-white/80 whitespace-nowrap">
                                <span id="time-${track.id}">0:00</span>
                                <span class="text-white/35 mx-1">/</span>
                                <span id="duration-${track.id}">${durationText}</span>
                            </div>
                        </div>

                        <div class="flex items-center gap-2">
                            <button type="button" data-lufs-toggle="${track.id}" aria-pressed="${lufsEnabled}"
                                class="lufs-toggle-btn kiosk-touch-btn inline-flex items-center gap-1.5 px-3 rounded-xl border border-white/15 bg-white/10 text-xs font-bold uppercase tracking-wider text-white cursor-pointer ${
                                    lufsEnabled ? "active" : ""
                                }">
                                <span class="material-symbols-outlined text-base">tune</span>
                                <span class="hidden sm:inline">LUFS</span>
                                <span class="lufs-gain-readout font-mono text-[11px]">${escapeHtml(lufsAdj.label)}</span>
                            </button>
                            <button type="button" data-kiosk-mute aria-label="Toggle mute"
                                class="kiosk-touch-btn inline-flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer">
                                <span data-kiosk-mute-icon class="material-symbols-outlined text-xl">${isMuted ? "volume_off" : "volume_up"}</span>
                            </button>
                            <input type="range" min="0" max="1" step="0.05" value="${currentVolume}" data-kiosk-volume
                                aria-label="Volume" class="hidden sm:block w-20 accent-primary cursor-pointer" />
                        </div>
                    </div>
                </div>
            </div>
        `;

        const videoEl = isVideo ? section.querySelector(`#kiosk-video-${track.id}`) : null;
        const playerData = initPlayer(track, `#kiosk-section #waveform-${track.id}`, {
            height: isVideo ? 40 : 76,
            mediaElement: videoEl,
        });
        currentMediaEl = playerData?.audioEl || videoEl || null;

        if (currentMediaEl) {
            currentMediaEl.muted = isMuted;
            currentMediaEl.volume = currentVolume;
            if (!lufsEnabled && getPlayer(track.id)) {
                toggleLufsNormalization(track.id);
            }
            currentMediaEl.addEventListener("ended", () => {
                if (phase !== "playing") return;
                renderTransitionToNext();
            });
            currentMediaEl.addEventListener("playing", () => {
                const icon = section.querySelector("[data-kiosk-play-icon]");
                if (icon) icon.textContent = "pause";
            });
            currentMediaEl.addEventListener("pause", () => {
                const icon = section.querySelector("[data-kiosk-play-icon]");
                if (icon) icon.textContent = "play_arrow";
            });

            const playPromise = currentMediaEl.play();
            if (playPromise && typeof playPromise.catch === "function") {
                playPromise.catch((err) => {
                    if (err?.name === "NotAllowedError" && !hasUserGesture) {
                        renderTapToStartOverlay(track);
                    }
                });
            }
        }

        scheduleCreditsFades(Number(track.duration) || 0);
        showControlsTemporarily({ showCredits: true });
    }

    function bindCommonShellClicks() {
        // Delegated handler installed once below
    }

    section?.addEventListener("click", (e) => {
        const exitBtn = e.target.closest("[data-kiosk-exit]");
        if (exitBtn) {
            hasUserGesture = true;
            onExit?.();
            return;
        }
        const fsBtn = e.target.closest("[data-kiosk-fullscreen]");
        if (fsBtn) {
            toggleFullscreen();
            return;
        }
        const pickBtn = e.target.closest("[data-kiosk-pick]");
        if (pickBtn) {
            hasUserGesture = true;
            onSelectPlaylist?.(Number(pickBtn.dataset.kioskPick));
            return;
        }
        const backBtn = e.target.closest("[data-kiosk-back]");
        if (backBtn) {
            onSelectPlaylist?.(null);
            return;
        }
        const startNowBtn = e.target.closest("[data-kiosk-start-now]");
        if (startNowBtn) {
            hasUserGesture = true;
            clearTimers();
            playCurrentTrack();
            return;
        }
        const unlockBtn = e.target.closest("[data-kiosk-unlock-btn]");
        if (unlockBtn) {
            hasUserGesture = true;
            section.querySelector("[data-kiosk-unlock]")?.remove();
            phase = "playing";
            if (currentMediaEl) {
                currentMediaEl.play().catch(() => {});
            }
            scheduleCreditsFades(Number(activePlaylist?.tracks?.[currentIndex]?.duration) || 0);
            showControlsTemporarily({ showCredits: true });
            return;
        }
        const skipGapBtn = e.target.closest("[data-kiosk-skip-gap]");
        if (skipGapBtn) {
            hasUserGesture = true;
            clearTimers();
            currentIndex = (currentIndex + 1) % activePlaylist.tracks.length;
            playCurrentTrack();
            return;
        }
        const prevBtn = e.target.closest("[data-kiosk-prev]");
        if (prevBtn) {
            hasUserGesture = true;
            skipTrack(-1);
            return;
        }
        const nextBtn = e.target.closest("[data-kiosk-next]");
        if (nextBtn) {
            hasUserGesture = true;
            skipTrack(1);
            return;
        }
        const playBtn = e.target.closest("[data-kiosk-toggle-play]");
        if (playBtn) {
            hasUserGesture = true;
            togglePlayPause();
            return;
        }
        const muteBtn = e.target.closest("[data-kiosk-mute]");
        if (muteBtn) {
            toggleMute();
            return;
        }
        const lufsBtn = e.target.closest("[data-lufs-toggle]");
        if (lufsBtn) {
            lufsEnabled = toggleLufsNormalization(Number(lufsBtn.dataset.lufsToggle));
            lufsBtn.classList.toggle("active", lufsEnabled);
            lufsBtn.setAttribute("aria-pressed", String(lufsEnabled));
            return;
        }
        if (phase === "playing") {
            showControlsTemporarily({ showCredits: true });
        }
    });

    section?.addEventListener("input", (e) => {
        const vol = e.target.closest("[data-kiosk-volume]");
        if (!vol) return;
        currentVolume = Number(vol.value);
        if (currentMediaEl) {
            currentMediaEl.volume = currentVolume;
            if (currentVolume > 0 && isMuted) {
                isMuted = false;
                currentMediaEl.muted = false;
            }
        }
    });

    section?.addEventListener("mousemove", () => {
        if (phase === "playing") {
            showControlsTemporarily({ showCredits: true });
        }
    });

    async function load(playlistId = null) {
        if (!section) return;
        document.body.classList.add("kiosk-active");
        ensureKeyListener();

        if (!playlistId) {
            await renderPicker();
            return;
        }

        const myToken = ++renderToken;
        clearTimers();
        destroyPreload();
        destroyAllPlayers();
        currentMediaEl = null;

        section.classList.remove("kiosk-picker-mode");
        section.innerHTML = `
            <div class="kiosk-stage flex items-center justify-center">
                <div class="text-center">
                    <span class="material-symbols-outlined text-4xl text-primary animate-spin">progress_activity</span>
                    <p class="text-white/60 mt-3 text-sm">Loading playlist...</p>
                </div>
            </div>
        `;

        try {
            const data = await apiGet(`/api/playlists/${playlistId}`);
            if (myToken !== renderToken) return;
            activePlaylist = data.playlist;
            currentIndex = 0;

            if (!activePlaylist?.tracks?.length) {
                section.innerHTML = `
                    <div class="kiosk-stage flex flex-col items-center justify-center p-6 text-center">
                        <span class="material-symbols-outlined text-5xl text-white/35">playlist_remove</span>
                        <h2 class="font-headline text-2xl font-bold uppercase text-white mt-4">${escapeHtml(activePlaylist?.title || "Empty Playlist")}</h2>
                        <p class="text-sm text-white/60 mt-2">This playlist has no approved playable tracks yet.</p>
                        <button type="button" data-kiosk-back
                            class="kiosk-touch-btn mt-6 px-6 rounded-xl bg-primary text-black text-xs font-bold uppercase tracking-wider cursor-pointer">
                            Back to Playlists
                        </button>
                    </div>
                `;
                return;
            }

            renderCountdown();
        } catch (err) {
            if (myToken !== renderToken) return;
            section.innerHTML = `
                <div class="kiosk-stage flex flex-col items-center justify-center p-6 text-center">
                    <span class="material-symbols-outlined text-5xl text-red-400">error</span>
                    <h2 class="font-headline text-2xl font-bold uppercase text-white mt-4">Playlist Unavailable</h2>
                    <p class="text-sm text-white/60 mt-2">${escapeHtml(err.message || "Could not load this playlist.")}</p>
                    <button type="button" data-kiosk-back
                        class="kiosk-touch-btn mt-6 px-6 rounded-xl bg-primary text-black text-xs font-bold uppercase tracking-wider cursor-pointer">
                        Back to Playlists
                    </button>
                </div>
            `;
        }
    }

    function destroy() {
        renderToken++;
        clearTimers();
        destroyPreload();
        destroyAllPlayers();
        currentMediaEl = null;
        activePlaylist = null;
        phase = "picker";
        document.body.classList.remove("kiosk-active");
        if (section) {
            section.classList.remove("kiosk-picker-mode");
            section.innerHTML = "";
        }
    }

    return { load, destroy };
}
