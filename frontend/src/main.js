/**
 * Main Entry Point
 * Orchestrates view navigation (Feed / Student Profile / My Tracks / Admin Queue),
 * track rendering, WaveSurfer playback, search, and tag filtering.
 */
import "./style.css";
import { apiDelete, apiGet } from "./api.js";
import { fetchAuthState, initAuthUi, showToast } from "./auth.js";
import { initUploadModal } from "./upload.js";
import { initAdminView } from "./admin.js";
import { fetchPublicTracks, renderSongCard, extractAllTags, renderTagFilters, updateSongCardMeta } from "./songRenderer.js";
import { parseRouteHash, buildRouteHash } from "./router.js";
import { initPlayer, toggleSpectrogram, setSpectrogramScale, togglePlay, toggleLufsNormalization, destroyAllPlayers, updateAllWaveformColors } from "./player.js";

let authState = { user: null, authEnabled: false, devAuthEnabled: false, allowedDomains: [] };
let allSongs = [];
let myTracksCache = [];
let activeTags = new Set();
let searchQuery = "";
let currentView = "feed"; // "feed" | "mine" | "admin"
let profileUserId = null;
let myTracksPollTimer = null;

function setupLazyPlayers(tracks, containerSelector) {
    const initialized = new Set();
    const observer = new IntersectionObserver(
        (entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                const songId = parseInt(entry.target.id.replace("waveform-", ""), 10);
                if (!initialized.has(songId)) {
                    const song = tracks.find((s) => s.id === songId);
                    if (song) {
                        initPlayer(song, `${containerSelector} #waveform-${songId}`);
                        initialized.add(songId);
                    }
                }
            });
        },
        { rootMargin: "250px" },
    );

    tracks.forEach((song) => {
        if (!song.streamUrl || song.status === "processing" || song.status === "failed") return;
        const el = document.querySelector(`${containerSelector} #waveform-${song.id}`);
        if (el) observer.observe(el);
    });
}

function filterFeedSongs() {
    const songList = document.getElementById("song-list");
    const noResults = document.getElementById("song-list-no-results");
    if (!songList) return;

    let visibleCount = 0;
    const cards = songList.querySelectorAll(".song-card");
    cards.forEach((card) => {
        const title = card.dataset.title || "";
        const artist = card.dataset.artist || "";
        const tags = card.dataset.tags || "";

        const matchesSearch =
            !searchQuery || title.includes(searchQuery) || artist.includes(searchQuery) || tags.includes(searchQuery);

        let matchesTags = true;
        if (activeTags.size > 0) {
            const cardTags = tags.split(",").filter(Boolean);
            matchesTags = Array.from(activeTags).some((tag) => cardTags.includes(tag.toLowerCase()));
        }

        if (matchesSearch && matchesTags) {
            card.classList.remove("hidden");
            visibleCount++;
        } else {
            card.classList.add("hidden");
        }
    });

    if (noResults) {
        noResults.classList.toggle("hidden", visibleCount > 0 || cards.length === 0);
    }
}

async function loadFeed() {
    const songListEl = document.getElementById("song-list");
    const loadingEl = document.getElementById("song-list-loading");
    const emptyEl = document.getElementById("song-list-empty");
    const noResultsEl = document.getElementById("song-list-no-results");
    const tagFiltersEl = document.getElementById("tag-filters");
    const statTracks = document.getElementById("stat-tracks");
    const statTags = document.getElementById("stat-tags");
    const profileBanner = document.getElementById("student-profile-banner");

    if (!songListEl) return;

    destroyAllPlayers();
    songListEl.innerHTML = "";
    activeTags.clear();
    emptyEl?.classList.add("hidden");
    noResultsEl?.classList.add("hidden");
    loadingEl?.classList.remove("hidden");

    try {
        if (profileUserId) {
            const profileData = await apiGet(`/api/users/${profileUserId}`);
            const u = profileData.user;
            if (profileBanner && u) {
                profileBanner.classList.remove("hidden");
                const avatarSlot = document.getElementById("student-profile-avatar-slot");
                const initialsEl = document.getElementById("student-profile-initials");
                document.getElementById("student-profile-name").textContent = u.name;
                document.getElementById("student-profile-bio").textContent = u.bio || "Communication Design Sound Archive contributor.";
                if (u.avatarUrl) {
                    avatarSlot.innerHTML = "";
                    const img = document.createElement("img");
                    img.src = u.avatarUrl;
                    img.alt = u.name || "Student avatar";
                    img.className = "w-full h-full object-cover";
                    avatarSlot.appendChild(img);
                    avatarSlot.classList.remove("hidden");
                    initialsEl.classList.add("hidden");
                } else {
                    avatarSlot.innerHTML = "";
                    avatarSlot.classList.add("hidden");
                    initialsEl.classList.remove("hidden");
                    initialsEl.textContent = (u.name || "S").slice(0, 1).toUpperCase();
                }
            }
        } else {
            profileBanner?.classList.add("hidden");
        }

        allSongs = await fetchPublicTracks(profileUserId ? { userId: profileUserId } : {});
        loadingEl?.classList.add("hidden");

        const allTags = extractAllTags(allSongs);
        if (tagFiltersEl) {
            renderTagFilters(allTags, tagFiltersEl, (tag, isActive) => {
                if (isActive) activeTags.add(tag);
                else activeTags.delete(tag);
                filterFeedSongs();
            });
        }

        if (statTracks) statTracks.textContent = String(allSongs.length);
        if (statTags) statTags.textContent = String(allTags.length);

        if (allSongs.length === 0) {
            emptyEl?.classList.remove("hidden");
            return;
        }

        allSongs.forEach((song) => {
            renderSongCard(song, songListEl);
        });

        setupLazyPlayers(allSongs, "#song-list");
        filterFeedSongs();
    } catch (err) {
        console.error("Failed to load archive:", err);
        loadingEl?.classList.add("hidden");
        if (emptyEl) {
            emptyEl.classList.remove("hidden");
            const msg = emptyEl.querySelector("p");
            if (msg) msg.textContent = "Failed to load the archive. Please try again later.";
        }
    }
}

async function loadMyTracks(uploadModal) {
    const listEl = document.getElementById("my-tracks-list");
    const emptyEl = document.getElementById("my-tracks-empty");
    if (!listEl) return;

    if (myTracksPollTimer) {
        clearTimeout(myTracksPollTimer);
        myTracksPollTimer = null;
    }

    destroyAllPlayers();
    listEl.innerHTML = "";
    emptyEl?.classList.add("hidden");

    try {
        const data = await apiGet("/api/tracks/mine");
        const tracks = data.tracks || [];
        myTracksCache = tracks;

        if (tracks.length === 0) {
            emptyEl?.classList.remove("hidden");
            return;
        }

        tracks.forEach((track) => {
            const actionsHtml = `
                <button type="button" data-my-edit="${track.id}" class="px-3 py-1.5 rounded bg-white/5 text-white/80 border border-white/10 hover:bg-white/10 text-xs font-bold uppercase tracking-wider cursor-pointer">Edit</button>
                <button type="button" data-my-delete="${track.id}" class="px-3 py-1.5 rounded bg-red-500/15 text-red-300 border border-red-500/25 hover:bg-red-500/25 text-xs font-bold uppercase tracking-wider cursor-pointer">Delete</button>
            `;
            renderSongCard(track, listEl, {
                showStatus: true,
                actionsHtml,
            });
        });

        setupLazyPlayers(tracks, "#my-tracks-list");

        listEl.onclick = async (e) => {
            const playBtn = e.target.closest("[data-play-id]");
            if (playBtn) {
                togglePlay(Number(playBtn.dataset.playId));
                return;
            }
            const toggleBtn = e.target.closest("[data-toggle-id]");
            if (toggleBtn) {
                toggleSpectrogram(Number(toggleBtn.dataset.toggleId));
                return;
            }
            const scaleBtn = e.target.closest("[data-spec-scale]");
            if (scaleBtn) {
                setSpectrogramScale(Number(scaleBtn.dataset.songId), scaleBtn.dataset.specScale);
                return;
            }
            const lufsBtn = e.target.closest("[data-lufs-toggle]");
            if (lufsBtn) {
                toggleLufsNormalization(Number(lufsBtn.dataset.lufsToggle));
                return;
            }
            const editBtn = e.target.closest("[data-my-edit]");
            if (editBtn) {
                const id = Number(editBtn.dataset.myEdit);
                const target = myTracksCache.find((t) => t.id === id);
                if (target) uploadModal.openEdit(target);
                return;
            }
            const deleteBtn = e.target.closest("[data-my-delete]");
            if (deleteBtn) {
                const id = Number(deleteBtn.dataset.myDelete);
                if (!window.confirm("Delete this track?")) return;
                try {
                    await apiDelete(`/api/tracks/${id}`);
                    showToast("Track deleted.", "info");
                    await loadMyTracks(uploadModal);
                    await loadFeedIfNeeded();
                } catch (err) {
                    showToast(err.message, "error");
                }
            }
        };

        if (tracks.some((t) => t.status === "processing") && currentView === "mine") {
            myTracksPollTimer = setTimeout(() => loadMyTracks(uploadModal), 2500);
        }
    } catch (err) {
        showToast(err.message, "error");
    }
}

async function loadFeedIfNeeded() {
    if (currentView === "feed") {
        await loadFeed();
    }
}

function updateNavStyles(view) {
    document.querySelectorAll(".nav-link").forEach((el) => {
        const isActive = el.dataset.nav === view;
        el.classList.toggle("text-primary", isActive);
        el.classList.toggle("border-b-2", isActive);
        el.classList.toggle("border-primary", isActive);
        el.classList.toggle("pb-1", isActive);
        el.classList.toggle("text-white/60", !isActive);
    });
    document.querySelectorAll(".mobile-nav-link").forEach((el) => {
        const isActive = el.dataset.nav === view;
        el.classList.toggle("text-primary", isActive);
        el.classList.toggle("text-white/60", !isActive);
    });
}

async function init() {
    const feedSection = document.getElementById("feed-section");
    const myTracksSection = document.getElementById("my-tracks-section");
    const adminSection = document.getElementById("admin-section");
    const songListEl = document.getElementById("song-list");
    const searchInput = document.getElementById("search");
    const clearProfileBtn = document.getElementById("clear-profile-filter-btn");
    const myTracksUploadBtn = document.getElementById("my-tracks-upload-btn");
    const adminPendingBadge = document.getElementById("admin-pending-badge");

    try {
        authState = await fetchAuthState();
    } catch {
        authState = { user: null, authEnabled: false, devAuthEnabled: false, allowedDomains: [] };
    }

    let uploadModal;
    let adminView;

    function syncRouteHash({ replace = false } = {}) {
        const adminState = adminView?.getState?.() || { panel: "queue", status: "pending" };
        const nextHash = buildRouteHash({
            view: currentView,
            profileUserId,
            adminPanel: adminState.panel,
            adminStatus: adminState.status,
        });
        if (window.location.hash !== nextHash) {
            if (replace) {
                history.replaceState(null, "", nextHash);
            } else {
                history.pushState(null, "", nextHash);
            }
        }
    }

    async function switchView(view, { updateHash = true, replaceHash = false } = {}) {
        if (view === "mine" && !authState.user) return;
        if (view === "admin" && authState.user?.role !== "admin") return;

        if (myTracksPollTimer) {
            clearTimeout(myTracksPollTimer);
            myTracksPollTimer = null;
        }

        // Clear players and inactive list DOM so duplicate element IDs never coexist across tabs
        destroyAllPlayers();
        if (view !== "feed" && songListEl) songListEl.innerHTML = "";
        const myListEl = document.getElementById("my-tracks-list");
        if (view !== "mine" && myListEl) myListEl.innerHTML = "";
        const adminListEl = document.getElementById("admin-track-list");
        if (view !== "admin" && adminListEl) adminListEl.innerHTML = "";

        currentView = view;
        updateNavStyles(view);

        feedSection?.classList.toggle("hidden", view !== "feed");
        myTracksSection?.classList.toggle("hidden", view !== "mine");
        adminSection?.classList.toggle("hidden", view !== "admin");

        if (updateHash) {
            syncRouteHash({ replace: replaceHash });
        }

        if (view === "feed") {
            await loadFeed();
        } else if (view === "mine") {
            await loadMyTracks(uploadModal);
        } else if (view === "admin") {
            await adminView.load();
        }
    }

    uploadModal = initUploadModal({
        getUser: () => authState.user,
        onTrackSaved: async (payload) => {
            if (authState.user?.role === "admin") {
                adminView.refreshPendingBadge();
            }
            if (payload?.action === "edit" && payload.track) {
                if (currentView === "admin" && adminView.updateTrackInPlace(payload.track)) {
                    return;
                }
                if (currentView === "mine") {
                    const idx = myTracksCache.findIndex((t) => t.id === payload.track.id);
                    const myCard = document
                        .getElementById("my-tracks-list")
                        ?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (idx !== -1 && myCard) {
                        myTracksCache[idx] = { ...myTracksCache[idx], ...payload.track };
                        updateSongCardMeta(myCard, myTracksCache[idx]);
                        return;
                    }
                }
            }
            if (currentView === "mine") {
                await loadMyTracks(uploadModal);
            } else if (currentView === "admin") {
                await adminView.load();
            } else if (authState.user) {
                await switchView("mine");
            }
        },
    });

    adminView = initAdminView({
        onEditTrack: (track) => uploadModal.openEdit(track),
        onArchiveChanged: () => {
            if (currentView === "feed") loadFeed();
        },
        onPendingCountChanged: (count) => {
            if (!adminPendingBadge) return;
            adminPendingBadge.textContent = String(count);
            adminPendingBadge.classList.toggle("hidden", count <= 0);
        },
        onViewUserProfile: (userId) => {
            profileUserId = Number(userId);
            switchView("feed");
            window.scrollTo({ top: 0, behavior: "smooth" });
        },
        onStateChange: () => {
            if (currentView === "admin") {
                syncRouteHash();
            }
        },
    });

    async function applyRouteFromHash({ replaceInvalid = false } = {}) {
        const parsed = parseRouteHash(window.location.hash);
        let targetView = parsed.view;
        let nextProfileUserId = parsed.profileUserId;
        let redirected = false;

        if (targetView === "admin" && authState.user?.role !== "admin") {
            targetView = "feed";
            nextProfileUserId = null;
            redirected = true;
        } else if (targetView === "mine" && !authState.user) {
            targetView = "feed";
            nextProfileUserId = null;
            redirected = true;
        }

        profileUserId = targetView === "feed" ? nextProfileUserId : null;
        if (targetView === "admin") {
            adminView.setState({ panel: parsed.adminPanel, status: parsed.adminStatus });
        }

        await switchView(targetView, {
            updateHash: redirected || replaceInvalid,
            replaceHash: true,
        });
    }

    initAuthUi({
        authState,
        onOpenUpload: () => uploadModal.openCreate(),
        onNavigate: (view) => switchView(view),
        onUserUpdated: async (user) => {
            authState.user = user;
            if (user?.role === "admin") {
                adminView.refreshPendingBadge();
            }
            if (currentView === "feed") {
                await loadFeed();
            } else if (currentView === "mine" && user) {
                await loadMyTracks(uploadModal);
            } else if (!user) {
                await switchView("feed");
            }
        },
    });

    if (authState.user?.role === "admin") {
        adminView.refreshPendingBadge();
    }

    // Navigation click handlers
    document.addEventListener("click", (e) => {
        const navBtn = e.target.closest("[data-nav]");
        if (navBtn) {
            e.preventDefault();
            const target = navBtn.dataset.nav;
            if (target === "feed") {
                profileUserId = null;
            }
            switchView(target);
        }
    });

    myTracksUploadBtn?.addEventListener("click", () => uploadModal.openCreate());

    clearProfileBtn?.addEventListener("click", () => {
        profileUserId = null;
        syncRouteHash();
        loadFeed();
    });

    // Feed song card click delegation (play, spectrogram, artist profile)
    songListEl?.addEventListener("click", (e) => {
        const artistBtn = e.target.closest("[data-artist-user-id]");
        if (artistBtn) {
            profileUserId = Number(artistBtn.dataset.artistUserId);
            syncRouteHash();
            loadFeed();
            window.scrollTo({ top: 0, behavior: "smooth" });
            return;
        }

        const playBtn = e.target.closest("[data-play-id]");
        if (playBtn) {
            togglePlay(parseInt(playBtn.dataset.playId, 10));
            return;
        }

        const toggleBtn = e.target.closest("[data-toggle-id]");
        if (toggleBtn) {
            toggleSpectrogram(parseInt(toggleBtn.dataset.toggleId, 10));
            return;
        }

        const scaleBtn = e.target.closest("[data-spec-scale]");
        if (scaleBtn) {
            setSpectrogramScale(Number(scaleBtn.dataset.songId), scaleBtn.dataset.specScale);
            return;
        }

        const lufsBtn = e.target.closest("[data-lufs-toggle]");
        if (lufsBtn) {
            toggleLufsNormalization(Number(lufsBtn.dataset.lufsToggle));
        }
    });

    searchInput?.addEventListener("input", (e) => {
        searchQuery = e.target.value.toLowerCase().trim();
        filterFeedSongs();
    });

    window.addEventListener("hashchange", () => {
        applyRouteFromHash({ replaceInvalid: true });
    });

    await applyRouteFromHash({ replaceInvalid: true });
}

document.addEventListener("DOMContentLoaded", init);

// Theme toggle
(function () {
    const btn = document.getElementById("theme-toggle");
    const icon = btn ? btn.querySelector(".material-symbols-outlined") : null;
    const html = document.documentElement;

    if (localStorage.getItem("theme") === "light") {
        html.classList.add("light");
        if (icon) icon.textContent = "dark_mode";
    }

    if (btn) {
        btn.addEventListener("click", () => {
            const isLight = html.classList.toggle("light");
            if (icon) icon.textContent = isLight ? "dark_mode" : "light_mode";
            localStorage.setItem("theme", isLight ? "light" : "dark");
            updateAllWaveformColors();
        });
    }
})();
