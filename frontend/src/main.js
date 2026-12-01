/**
 * Main Entry Point
 * Orchestrates view navigation (Featured / Feed / Student Profile / My Tracks / Admin Queue),
 * lazy-loaded track rendering, WaveSurfer playback, search, year, and tag filtering.
 */
import "./style.css";
import { apiDelete, apiGet } from "./api.js";
import { fetchAuthState, initAuthUi, showToast } from "./auth.js";
import { initUploadModal } from "./upload.js";
import { initAdminView } from "./admin.js";
import {
    escapeHtml,
    fetchPublicTracksPage,
    renderSongCard,
    renderTagFilters,
    renderYearFilters,
    updateSongCardMeta,
} from "./songRenderer.js";
import { parseRouteHash, buildRouteHash } from "./router.js";
import {
    initPlayer,
    toggleSpectrogram,
    setSpectrogramScale,
    togglePlay,
    toggleLufsNormalization,
    destroyAllPlayers,
    updateAllWaveformColors,
} from "./player.js";

const FEED_PAGE_SIZE = 12;

let authState = { user: null, authEnabled: false, devAuthEnabled: false, allowedDomains: [] };
let allSongs = [];
let featuredSongs = [];
let myTracksCache = [];
let activeTags = new Set();
let activeYears = new Set();
let searchQuery = "";
let currentView = "featured"; // "featured" | "feed" | "mine" | "admin"
let profileUserId = null;
let myTracksPollTimer = null;

let feedOffset = 0;
let feedTotal = 0;
let feedHasMore = false;
let feedLoadingMore = false;
let feedRequestSeq = 0;
let feedPlayerObserver = null;
const feedObservedIds = new Set();

let featuredActiveTags = new Set();
let featuredActiveYears = new Set();
let featuredSearchQuery = "";
let featuredRequestSeq = 0;

function buildPublicQuickEditButton(song) {
    if (authState.user?.role !== "admin") return "";
    return `<button type="button" data-public-edit="${song.id}" title="Edit track" aria-label="Edit ${escapeHtml(song.title)}"
        class="song-card-quick-edit absolute -top-2.5 -right-2.5 z-20 w-7 h-7 rounded-full bg-surface-container-highest border border-primary/40 text-primary hover:bg-primary hover:text-black shadow-lg inline-flex items-center justify-center cursor-pointer">
        <span class="material-symbols-outlined text-[15px] leading-none">edit</span>
    </button>`;
}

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

function observeFeedWaveforms(newTracks) {
    if (!feedPlayerObserver) {
        feedPlayerObserver = new IntersectionObserver(
            (entries) => {
                entries.forEach((entry) => {
                    if (!entry.isIntersecting) return;
                    const songId = parseInt(entry.target.id.replace("waveform-", ""), 10);
                    if (!feedObservedIds.has(songId)) {
                        const song = allSongs.find((s) => s.id === songId);
                        if (song) {
                            initPlayer(song, `#song-list #waveform-${songId}`);
                            feedObservedIds.add(songId);
                        }
                    }
                });
            },
            { rootMargin: "250px" },
        );
    }

    newTracks.forEach((song) => {
        if (!song.streamUrl || song.status === "processing" || song.status === "failed") return;
        const el = document.querySelector(`#song-list #waveform-${song.id}`);
        if (el) feedPlayerObserver.observe(el);
    });
}

function resetFeedObservers() {
    if (feedPlayerObserver) {
        feedPlayerObserver.disconnect();
        feedPlayerObserver = null;
    }
    feedObservedIds.clear();
}

function updateProfileBanner(u) {
    const profileBanner = document.getElementById("student-profile-banner");
    if (!profileBanner) return;
    if (!u) {
        profileBanner.classList.add("hidden");
        return;
    }
    profileBanner.classList.remove("hidden");
    const avatarSlot = document.getElementById("student-profile-avatar-slot");
    const initialsEl = document.getElementById("student-profile-initials");
    document.getElementById("student-profile-name").textContent = u.name;
    document.getElementById("student-profile-bio").textContent =
        u.bio || "Communication Design Sound Archive contributor.";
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

function updateLoadMoreFooter() {
    const wrapEl = document.getElementById("feed-load-more-wrap");
    const statusEl = document.getElementById("feed-load-status");
    const btnEl = document.getElementById("feed-load-more-btn");
    if (!wrapEl) return;

    const shouldShowWrap = allSongs.length > 0 && (feedHasMore || feedTotal > FEED_PAGE_SIZE);
    wrapEl.classList.toggle("hidden", !shouldShowWrap);
    if (statusEl) {
        const plural = feedTotal === 1 ? "track" : "tracks";
        statusEl.textContent = `Showing ${allSongs.length} of ${feedTotal} ${plural}`;
    }
    if (btnEl) {
        btnEl.classList.toggle("hidden", !feedHasMore);
        btnEl.disabled = feedLoadingMore;
        btnEl.textContent = feedLoadingMore ? "Loading..." : "Load More Tracks";
    }
}

function renderTagOverviewSummary(el, { label = "Archive overview", total = 0, tagCounts = {} } = {}) {
    if (!el) return;
    const countMap = tagCounts || {};
    const entries = Object.entries(countMap)
        .filter(([, count]) => typeof count === "number" && count > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    el.innerHTML = "";
    if (!Number.isFinite(total) || total <= 0) {
        el.classList.add("hidden");
        return;
    }

    const totalStrong = document.createElement("span");
    totalStrong.className = "text-white font-semibold tabular-nums";
    totalStrong.textContent = `${total} ${total === 1 ? "track" : "tracks"}`;

    if (entries.length === 0) {
        el.append(`${label}: `, totalStrong, ".");
        el.classList.remove("hidden");
        return;
    }

    el.append(`${label}: `, totalStrong, " across ");
    entries.forEach(([tag, count], idx) => {
        if (idx > 0) {
            const sep = document.createElement("span");
            sep.className = "text-white/25 mx-1.5";
            sep.textContent = "·";
            el.appendChild(sep);
        }
        const tagWrap = document.createElement("span");
        tagWrap.className = "inline-flex items-baseline gap-1 text-white/80 font-medium";
        tagWrap.textContent = tag;

        const countSpan = document.createElement("span");
        countSpan.className = "font-mono tabular-nums text-white/45 font-normal";
        countSpan.textContent = `(${count})`;
        tagWrap.appendChild(countSpan);

        el.appendChild(tagWrap);
    });
    el.append(".");
    el.classList.remove("hidden");
}

async function loadFeatured() {
    const listEl = document.getElementById("featured-track-list");
    const loadingEl = document.getElementById("featured-loading");
    const emptyEl = document.getElementById("featured-empty");
    const noResultsEl = document.getElementById("featured-no-results");
    const footerCtaEl = document.getElementById("featured-footer-cta");
    const ctaLabelEl = document.getElementById("featured-cta-label");
    const summaryEl = document.getElementById("featured-archive-summary");
    const tagFiltersEl = document.getElementById("featured-tag-filters");
    const yearSectionEl = document.getElementById("featured-year-filter-section");
    const yearFiltersEl = document.getElementById("featured-year-filters");
    const clearYearBtn = document.getElementById("featured-clear-year-btn");
    const statTracks = document.getElementById("featured-stat-tracks");
    const statTags = document.getElementById("featured-stat-tags");

    if (!listEl) return;

    const reqId = ++featuredRequestSeq;

    destroyAllPlayers();
    listEl.innerHTML = "";
    emptyEl?.classList.add("hidden");
    noResultsEl?.classList.add("hidden");
    footerCtaEl?.classList.add("hidden");
    loadingEl?.classList.remove("hidden");

    try {
        const page = await fetchPublicTracksPage({
            featured: true,
            tags: Array.from(featuredActiveTags),
            years: Array.from(featuredActiveYears),
            q: featuredSearchQuery,
        });
        if (reqId !== featuredRequestSeq) return;

        featuredSongs = page.tracks || [];
        loadingEl?.classList.add("hidden");

        const facets = page.facets || {
            totalApproved: 0,
            totalFeatured: featuredSongs.length,
            tags: [],
            tagCounts: {},
            archiveTagCounts: {},
            years: [],
        };
        const totalFeatured = facets.totalFeatured ?? featuredSongs.length;
        renderTagOverviewSummary(summaryEl, {
            label: "Featured overview",
            total: totalFeatured,
            tagCounts: facets.tagCounts || {},
        });
        if (statTracks) statTracks.textContent = String(totalFeatured);
        if (statTags) statTags.textContent = String((facets.tags || []).length);

        if (yearFiltersEl) {
            const years = facets.years || [];
            yearSectionEl?.classList.toggle("hidden", years.length === 0);
            clearYearBtn?.classList.toggle("hidden", featuredActiveYears.size === 0);
            renderYearFilters(
                years,
                yearFiltersEl,
                (year, isActive) => {
                    if (isActive) featuredActiveYears.add(year);
                    else featuredActiveYears.delete(year);
                    clearYearBtn?.classList.toggle("hidden", featuredActiveYears.size === 0);
                    loadFeatured();
                },
                featuredActiveYears,
            );
        }

        if (tagFiltersEl) {
            renderTagFilters(
                facets.tags || [],
                tagFiltersEl,
                (tag, isActive) => {
                    if (isActive) featuredActiveTags.add(tag);
                    else featuredActiveTags.delete(tag);
                    loadFeatured();
                },
                featuredActiveTags,
                facets.tagCounts || {},
            );
        }

        const totalApproved = facets.totalApproved ?? 0;
        if (ctaLabelEl) {
            ctaLabelEl.textContent =
                totalApproved > 0 ? `Explore All ${totalApproved} Tracks in Feed` : "Explore All Tracks in Feed";
        }

        if (featuredSongs.length === 0) {
            const hasActiveFilters =
                featuredActiveTags.size > 0 || featuredActiveYears.size > 0 || Boolean(featuredSearchQuery);
            if (hasActiveFilters || totalFeatured > 0) {
                noResultsEl?.classList.remove("hidden");
                footerCtaEl?.classList.remove("hidden");
            } else {
                emptyEl?.classList.remove("hidden");
            }
            return;
        }

        featuredSongs.forEach((song) => {
            renderSongCard(song, listEl, {
                quickEditHtml: buildPublicQuickEditButton(song),
            });
        });
        setupLazyPlayers(featuredSongs, "#featured-track-list");
        footerCtaEl?.classList.remove("hidden");
    } catch (err) {
        if (reqId !== featuredRequestSeq) return;
        console.error("Failed to load featured showcase:", err);
        loadingEl?.classList.add("hidden");
        if (emptyEl) {
            emptyEl.classList.remove("hidden");
            const msg = emptyEl.querySelector("p");
            if (msg) msg.textContent = "Failed to load featured works. Please try again later.";
        }
    }
}

async function loadFeed({ reset = true } = {}) {
    const songListEl = document.getElementById("song-list");
    const loadingEl = document.getElementById("song-list-loading");
    const emptyEl = document.getElementById("song-list-empty");
    const noResultsEl = document.getElementById("song-list-no-results");
    const tagFiltersEl = document.getElementById("tag-filters");
    const yearSectionEl = document.getElementById("year-filter-section");
    const yearFiltersEl = document.getElementById("year-filters");
    const clearYearBtn = document.getElementById("clear-year-filter-btn");
    const statTracks = document.getElementById("stat-tracks");
    const statTags = document.getElementById("stat-tags");

    if (!songListEl) return;
    if (!reset && (!feedHasMore || feedLoadingMore)) return;

    const reqId = reset ? ++feedRequestSeq : feedRequestSeq;

    if (reset) {
        resetFeedObservers();
        destroyAllPlayers();
        songListEl.innerHTML = "";
        allSongs = [];
        feedOffset = 0;
        feedTotal = 0;
        feedHasMore = false;
        feedLoadingMore = false;
        emptyEl?.classList.add("hidden");
        noResultsEl?.classList.add("hidden");
        updateLoadMoreFooter();
        loadingEl?.classList.remove("hidden");
    } else {
        feedLoadingMore = true;
        updateLoadMoreFooter();
    }

    try {
        if (reset) {
            if (profileUserId) {
                const profileData = await apiGet(`/api/users/${profileUserId}`);
                if (reqId !== feedRequestSeq) return;
                updateProfileBanner(profileData.user);
            } else {
                updateProfileBanner(null);
            }
        }

        const page = await fetchPublicTracksPage({
            userId: profileUserId || "",
            tags: Array.from(activeTags),
            years: Array.from(activeYears),
            q: searchQuery,
            limit: FEED_PAGE_SIZE,
            offset: reset ? 0 : feedOffset,
        });

        if (reqId !== feedRequestSeq) return;

        loadingEl?.classList.add("hidden");
        feedLoadingMore = false;

        const tracks = page.tracks || [];
        feedTotal = page.total ?? tracks.length;
        feedHasMore = Boolean(page.hasMore);
        feedOffset = page.nextOffset ?? allSongs.length + tracks.length;

        if (reset) {
            const facets = page.facets || { totalApproved: 0, tags: [], tagCounts: {}, years: [] };
            renderTagOverviewSummary(document.getElementById("feed-archive-summary"), {
                label: profileUserId ? "Artist overview" : "Archive overview",
                total: facets.totalApproved ?? feedTotal,
                tagCounts: facets.tagCounts || {},
            });
            if (statTracks) statTracks.textContent = String(facets.totalApproved ?? feedTotal);
            if (statTags) statTags.textContent = String((facets.tags || []).length);

            if (yearFiltersEl) {
                const years = facets.years || [];
                yearSectionEl?.classList.toggle("hidden", years.length === 0);
                clearYearBtn?.classList.toggle("hidden", activeYears.size === 0);
                renderYearFilters(
                    years,
                    yearFiltersEl,
                    (year, isActive) => {
                        if (isActive) activeYears.add(year);
                        else activeYears.delete(year);
                        clearYearBtn?.classList.toggle("hidden", activeYears.size === 0);
                        loadFeed({ reset: true });
                    },
                    activeYears,
                );
            }

            if (tagFiltersEl) {
                renderTagFilters(
                    facets.tags || [],
                    tagFiltersEl,
                    (tag, isActive) => {
                        if (isActive) activeTags.add(tag);
                        else activeTags.delete(tag);
                        loadFeed({ reset: true });
                    },
                    activeTags,
                    facets.tagCounts || {},
                );
            }
        }

        if (reset && tracks.length === 0) {
            const hasActiveFilters = activeTags.size > 0 || activeYears.size > 0 || Boolean(searchQuery);
            if (hasActiveFilters || (page.facets?.totalApproved ?? 0) > 0) {
                noResultsEl?.classList.remove("hidden");
            } else {
                emptyEl?.classList.remove("hidden");
            }
            updateLoadMoreFooter();
            return;
        }

        allSongs = reset ? tracks : allSongs.concat(tracks);
        tracks.forEach((song) => {
            renderSongCard(song, songListEl, {
                quickEditHtml: buildPublicQuickEditButton(song),
            });
        });
        observeFeedWaveforms(tracks);
        updateLoadMoreFooter();
    } catch (err) {
        if (reqId !== feedRequestSeq) return;
        console.error("Failed to load archive:", err);
        feedLoadingMore = false;
        loadingEl?.classList.add("hidden");
        updateLoadMoreFooter();
        if (reset && emptyEl) {
            emptyEl.classList.remove("hidden");
            const msg = emptyEl.querySelector("p");
            if (msg) msg.textContent = "Failed to load the archive. Please try again later.";
        } else {
            showToast(err.message || "Failed to load more tracks.", "error");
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

function handlePublicCardClick(e, { onArtistSelect, onEditTrack } = {}) {
    const artistBtn = e.target.closest("[data-artist-user-id]");
    if (artistBtn) {
        onArtistSelect?.(Number(artistBtn.dataset.artistUserId));
        return;
    }

    const editBtn = e.target.closest("[data-public-edit]");
    if (editBtn) {
        onEditTrack?.(Number(editBtn.dataset.publicEdit));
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
}

async function init() {
    const featuredSection = document.getElementById("featured-section");
    const featuredListEl = document.getElementById("featured-track-list");
    const feedSection = document.getElementById("feed-section");
    const myTracksSection = document.getElementById("my-tracks-section");
    const adminSection = document.getElementById("admin-section");
    const songListEl = document.getElementById("song-list");
    const searchInput = document.getElementById("search");
    const featuredSearchInput = document.getElementById("featured-search");
    const clearProfileBtn = document.getElementById("clear-profile-filter-btn");
    const clearYearBtn = document.getElementById("clear-year-filter-btn");
    const featuredClearYearBtn = document.getElementById("featured-clear-year-btn");
    const loadMoreBtn = document.getElementById("feed-load-more-btn");
    const scrollSentinelEl = document.getElementById("feed-scroll-sentinel");
    const myTracksUploadBtn = document.getElementById("my-tracks-upload-btn");
    const adminPendingBadge = document.getElementById("admin-pending-badge");

    try {
        authState = await fetchAuthState();
    } catch {
        authState = { user: null, authEnabled: false, devAuthEnabled: false, allowedDomains: [] };
    }

    let uploadModal;
    let adminView;
    let searchDebounceTimer = null;
    let featuredSearchDebounceTimer = null;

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

        // Clear players and inactive list DOMs so duplicate element IDs never coexist across views
        resetFeedObservers();
        destroyAllPlayers();
        if (view !== "admin") {
            adminView?.resetMiniPlayer?.();
        }
        if (view !== "featured" && featuredListEl) featuredListEl.innerHTML = "";
        if (view !== "feed" && songListEl) songListEl.innerHTML = "";
        const myListEl = document.getElementById("my-tracks-list");
        if (view !== "mine" && myListEl) myListEl.innerHTML = "";
        const adminListEl = document.getElementById("admin-track-list");
        if (view !== "admin" && adminListEl) adminListEl.innerHTML = "";

        currentView = view;
        updateNavStyles(view);

        featuredSection?.classList.toggle("hidden", view !== "featured");
        feedSection?.classList.toggle("hidden", view !== "feed");
        myTracksSection?.classList.toggle("hidden", view !== "mine");
        adminSection?.classList.toggle("hidden", view !== "admin");

        if (updateHash) {
            syncRouteHash({ replace: replaceHash });
        }

        if (view === "featured") {
            await loadFeatured();
        } else if (view === "feed") {
            await loadFeed({ reset: true });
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
                if (currentView === "featured") {
                    if (!payload.track.featured) {
                        await loadFeatured();
                        return;
                    }
                    const idx = featuredSongs.findIndex((t) => t.id === payload.track.id);
                    const featuredCard = featuredListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (idx !== -1 && featuredCard) {
                        featuredSongs[idx] = { ...featuredSongs[idx], ...payload.track };
                        updateSongCardMeta(featuredCard, featuredSongs[idx]);
                        return;
                    }
                }
                if (currentView === "feed") {
                    const idx = allSongs.findIndex((t) => t.id === payload.track.id);
                    const feedCard = songListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (idx !== -1 && feedCard) {
                        allSongs[idx] = { ...allSongs[idx], ...payload.track };
                        updateSongCardMeta(feedCard, allSongs[idx]);
                        return;
                    }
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
            if (currentView === "featured") loadFeatured();
            if (currentView === "feed") loadFeed({ reset: true });
        },
        onPendingCountChanged: (count) => {
            if (!adminPendingBadge) return;
            adminPendingBadge.textContent = String(count);
            adminPendingBadge.classList.toggle("hidden", count <= 0);
        },
        onViewUserProfile: (userId) => {
            profileUserId = Number(userId);
            activeTags.clear();
            activeYears.clear();
            searchQuery = "";
            if (searchInput) searchInput.value = "";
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
            targetView = "featured";
            nextProfileUserId = null;
            redirected = true;
        } else if (targetView === "mine" && !authState.user) {
            targetView = "featured";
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
            if (currentView === "featured") {
                await loadFeatured();
            } else if (currentView === "feed") {
                await loadFeed({ reset: true });
            } else if (currentView === "mine" && user) {
                await loadMyTracks(uploadModal);
            } else if (!user) {
                await switchView("featured");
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
        loadFeed({ reset: true });
    });

    clearYearBtn?.addEventListener("click", () => {
        activeYears.clear();
        clearYearBtn.classList.add("hidden");
        loadFeed({ reset: true });
    });

    featuredClearYearBtn?.addEventListener("click", () => {
        featuredActiveYears.clear();
        featuredClearYearBtn.classList.add("hidden");
        loadFeatured();
    });

    loadMoreBtn?.addEventListener("click", () => {
        loadFeed({ reset: false });
    });

    if (scrollSentinelEl) {
        const scrollObserver = new IntersectionObserver(
            (entries) => {
                if (
                    entries.some((entry) => entry.isIntersecting) &&
                    currentView === "feed" &&
                    feedHasMore &&
                    !feedLoadingMore
                ) {
                    loadFeed({ reset: false });
                }
            },
            { rootMargin: "350px" },
        );
        scrollObserver.observe(scrollSentinelEl);
    }

    // Featured & Feed card click delegation
    featuredListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: (userId) => {
                profileUserId = userId;
                activeTags.clear();
                activeYears.clear();
                searchQuery = "";
                if (searchInput) searchInput.value = "";
                switchView("feed");
                window.scrollTo({ top: 0, behavior: "smooth" });
            },
            onEditTrack: (trackId) => {
                const target = featuredSongs.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
        });
    });

    songListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: (userId) => {
                profileUserId = userId;
                activeTags.clear();
                activeYears.clear();
                syncRouteHash();
                loadFeed({ reset: true });
                window.scrollTo({ top: 0, behavior: "smooth" });
            },
            onEditTrack: (trackId) => {
                const target = allSongs.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
        });
    });

    searchInput?.addEventListener("input", (e) => {
        searchQuery = e.target.value.toLowerCase().trim();
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
            if (currentView === "feed") {
                loadFeed({ reset: true });
            }
        }, 220);
    });

    featuredSearchInput?.addEventListener("input", (e) => {
        featuredSearchQuery = e.target.value.toLowerCase().trim();
        clearTimeout(featuredSearchDebounceTimer);
        featuredSearchDebounceTimer = setTimeout(() => {
            if (currentView === "featured") {
                loadFeatured();
            }
        }, 220);
    });

    // Global cover thumbnail lightbox
    const lightboxDialog = document.getElementById("cover-lightbox-dialog");
    const lightboxBackdrop = document.getElementById("cover-lightbox-backdrop");
    const lightboxClose = document.getElementById("cover-lightbox-close");
    const lightboxImg = document.getElementById("cover-lightbox-img");
    const lightboxTitle = document.getElementById("cover-lightbox-title");
    const lightboxArtist = document.getElementById("cover-lightbox-artist");

    document.addEventListener("click", (e) => {
        const trigger = e.target.closest("[data-cover-lightbox]");
        if (!trigger || !lightboxDialog || !lightboxImg) return;

        const card = trigger.closest(".song-card");
        const imgEl = trigger.querySelector("[data-card-cover]") || card?.querySelector("[data-card-cover]");
        const src = imgEl?.getAttribute("src") || "";
        if (!src) return;

        const titleText = card?.querySelector("[data-card-title]")?.textContent?.trim() || "";
        const artistText =
            card?.querySelector("[data-artist-user-id]")?.textContent?.trim() ||
            card?.querySelector("[data-card-artist]")?.textContent?.trim() ||
            "";

        lightboxImg.src = src;
        lightboxImg.alt = titleText ? `${titleText} cover` : "Track cover";
        if (lightboxTitle) lightboxTitle.textContent = titleText;
        if (lightboxArtist) {
            lightboxArtist.textContent = artistText;
            lightboxArtist.classList.toggle("hidden", !artistText);
        }

        if (typeof lightboxDialog.showModal === "function") {
            lightboxDialog.showModal();
        }
    });

    lightboxClose?.addEventListener("click", () => lightboxDialog?.close());
    lightboxBackdrop?.addEventListener("click", (e) => {
        if (e.target === lightboxBackdrop) {
            lightboxDialog?.close();
        }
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
