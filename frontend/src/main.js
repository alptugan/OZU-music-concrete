/**
 * Main Entry Point
 * Orchestrates view navigation (Featured / Feed / Student Profile / My Tracks / Admin Queue),
 * lazy-loaded track rendering, WaveSurfer playback, search, year, and tag filtering.
 */
import "./style.css";
import { apiDelete, apiGet } from "./api.js";
import { fetchAuthState, initAuthUi, showToast } from "./auth.js";
import { computeLufsAdjustment } from "./loudness.js";
import { initUploadModal } from "./upload.js";
import { initAdminView } from "./admin.js";
import { initKioskView } from "./kiosk.js";
import { formatDurationSummary, initPlaylistEditor } from "./playlistEditor.js";
import {
    escapeHtml,
    fetchPublicTracksPage,
    fetchTrackById,
    renderSongCard,
    renderTagFilters,
    renderVideoCard,
    renderYearFilters,
    updateSongCardMeta,
} from "./songRenderer.js";
import { parseRouteHash, buildRouteHash } from "./router.js";
import {
    initPlayer,
    formatTime,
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
let allVideos = [];
let profileVideos = [];
let featuredSongs = [];
let myTracksCache = [];
let activeTags = new Set();
let activeYears = new Set();
let searchQuery = "";
let currentView = "featured"; // "featured" | "feed" | "videos" | "video" | "kiosk" | "mine" | "admin"
let profileUserId = null;
let currentVideoId = null;
let currentPlaylistId = null;
let activeVideoDetail = null;
let myTracksPollTimer = null;

let feedOffset = 0;
let feedTotal = 0;
let feedHasMore = false;
let feedLoadingMore = false;
let feedRequestSeq = 0;
let feedPlayerObserver = null;
const feedObservedIds = new Set();

let videosOffset = 0;
let videosTotal = 0;
let videosHasMore = false;
let videosLoadingMore = false;
let videosRequestSeq = 0;
let videosActiveTags = new Set();
let videosActiveYears = new Set();
let videosSearchQuery = "";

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

function updateVideosLoadMoreFooter() {
    const wrapEl = document.getElementById("videos-load-more-wrap");
    const statusEl = document.getElementById("videos-load-status");
    const btnEl = document.getElementById("videos-load-more-btn");
    if (!wrapEl) return;

    const shouldShowWrap = allVideos.length > 0 && (videosHasMore || videosTotal > FEED_PAGE_SIZE);
    wrapEl.classList.toggle("hidden", !shouldShowWrap);
    if (statusEl) {
        const plural = videosTotal === 1 ? "video" : "videos";
        statusEl.textContent = `Showing ${allVideos.length} of ${videosTotal} ${plural}`;
    }
    if (btnEl) {
        btnEl.classList.toggle("hidden", !videosHasMore);
        btnEl.disabled = videosLoadingMore;
        btnEl.textContent = videosLoadingMore ? "Loading..." : "Load More Videos";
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
    const videosWrapEl = document.getElementById("featured-videos-wrap");
    const videoListEl = document.getElementById("featured-video-list");
    const audioWrapEl = document.getElementById("featured-audio-wrap");
    const audioHeadingEl = document.getElementById("featured-audio-heading");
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
    if (videoListEl) videoListEl.innerHTML = "";
    videosWrapEl?.classList.add("hidden");
    audioHeadingEl?.classList.add("hidden");
    audioWrapEl?.classList.add("hidden");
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

        const featuredVideos = featuredSongs.filter((t) => t.mediaType === "video");
        const featuredAudio = featuredSongs.filter((t) => t.mediaType !== "video");

        if (featuredVideos.length > 0 && videoListEl) {
            videosWrapEl?.classList.remove("hidden");
            featuredVideos.forEach((video) => {
                renderVideoCard(video, videoListEl, {
                    quickEditHtml: buildPublicQuickEditButton(video),
                });
            });
        }

        if (featuredAudio.length > 0) {
            audioWrapEl?.classList.remove("hidden");
            audioHeadingEl?.classList.toggle("hidden", featuredVideos.length === 0);
            featuredAudio.forEach((song) => {
                renderSongCard(song, listEl, {
                    quickEditHtml: buildPublicQuickEditButton(song),
                });
            });
            setupLazyPlayers(featuredAudio, "#featured-track-list");
        }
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
    const profileVideosWrap = document.getElementById("profile-videos-wrap");
    const profileVideoListEl = document.getElementById("profile-video-list");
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
        profileVideos = [];
        if (profileVideoListEl) profileVideoListEl.innerHTML = "";
        profileVideosWrap?.classList.add("hidden");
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

        const pagePromise = fetchPublicTracksPage({
            userId: profileUserId || "",
            mediaType: "audio",
            tags: Array.from(activeTags),
            years: Array.from(activeYears),
            q: searchQuery,
            limit: FEED_PAGE_SIZE,
            offset: reset ? 0 : feedOffset,
        });

        const profileVideosPromise =
            reset && profileUserId
                ? fetchPublicTracksPage({
                      userId: profileUserId,
                      mediaType: "video",
                      tags: Array.from(activeTags),
                      years: Array.from(activeYears),
                      q: searchQuery,
                      limit: 50,
                      offset: 0,
                  })
                : null;

        const [page, profileVideoPage] = await Promise.all([pagePromise, profileVideosPromise]);

        if (reqId !== feedRequestSeq) return;

        loadingEl?.classList.add("hidden");
        feedLoadingMore = false;

        if (reset && profileVideoPage && profileVideoListEl) {
            profileVideos = profileVideoPage.tracks || [];
            if (profileVideos.length > 0) {
                profileVideosWrap?.classList.remove("hidden");
                profileVideos.forEach((video) => {
                    renderVideoCard(video, profileVideoListEl, {
                        quickEditHtml: buildPublicQuickEditButton(video),
                    });
                });
            }
        }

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

        if (reset && tracks.length === 0 && profileVideos.length === 0) {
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

async function loadVideos({ reset = true } = {}) {
    const videoListEl = document.getElementById("video-list");
    const loadingEl = document.getElementById("video-list-loading");
    const emptyEl = document.getElementById("video-list-empty");
    const noResultsEl = document.getElementById("video-list-no-results");
    const tagFiltersEl = document.getElementById("videos-tag-filters");
    const yearSectionEl = document.getElementById("videos-year-filter-section");
    const yearFiltersEl = document.getElementById("videos-year-filters");
    const clearYearBtn = document.getElementById("videos-clear-year-btn");
    const statTracks = document.getElementById("videos-stat-tracks");
    const statTags = document.getElementById("videos-stat-tags");

    if (!videoListEl) return;
    if (!reset && (!videosHasMore || videosLoadingMore)) return;

    const reqId = reset ? ++videosRequestSeq : videosRequestSeq;

    if (reset) {
        destroyAllPlayers();
        videoListEl.innerHTML = "";
        allVideos = [];
        videosOffset = 0;
        videosTotal = 0;
        videosHasMore = false;
        videosLoadingMore = false;
        emptyEl?.classList.add("hidden");
        noResultsEl?.classList.add("hidden");
        updateVideosLoadMoreFooter();
        loadingEl?.classList.remove("hidden");
    } else {
        videosLoadingMore = true;
        updateVideosLoadMoreFooter();
    }

    try {
        const page = await fetchPublicTracksPage({
            mediaType: "video",
            tags: Array.from(videosActiveTags),
            years: Array.from(videosActiveYears),
            q: videosSearchQuery,
            limit: FEED_PAGE_SIZE,
            offset: reset ? 0 : videosOffset,
        });

        if (reqId !== videosRequestSeq) return;

        loadingEl?.classList.add("hidden");
        videosLoadingMore = false;

        const tracks = page.tracks || [];
        videosTotal = page.total ?? tracks.length;
        videosHasMore = Boolean(page.hasMore);
        videosOffset = page.nextOffset ?? allVideos.length + tracks.length;

        if (reset) {
            const facets = page.facets || { totalApproved: 0, tags: [], tagCounts: {}, years: [] };
            renderTagOverviewSummary(document.getElementById("videos-archive-summary"), {
                label: "Videos overview",
                total: facets.totalApproved ?? videosTotal,
                tagCounts: facets.tagCounts || {},
            });
            if (statTracks) statTracks.textContent = String(facets.totalApproved ?? videosTotal);
            if (statTags) statTags.textContent = String((facets.tags || []).length);

            if (yearFiltersEl) {
                const years = facets.years || [];
                yearSectionEl?.classList.toggle("hidden", years.length === 0);
                clearYearBtn?.classList.toggle("hidden", videosActiveYears.size === 0);
                renderYearFilters(
                    years,
                    yearFiltersEl,
                    (year, isActive) => {
                        if (isActive) videosActiveYears.add(year);
                        else videosActiveYears.delete(year);
                        clearYearBtn?.classList.toggle("hidden", videosActiveYears.size === 0);
                        loadVideos({ reset: true });
                    },
                    videosActiveYears,
                );
            }

            if (tagFiltersEl) {
                renderTagFilters(
                    facets.tags || [],
                    tagFiltersEl,
                    (tag, isActive) => {
                        if (isActive) videosActiveTags.add(tag);
                        else videosActiveTags.delete(tag);
                        loadVideos({ reset: true });
                    },
                    videosActiveTags,
                    facets.tagCounts || {},
                );
            }
        }

        if (reset && tracks.length === 0) {
            const hasActiveFilters =
                videosActiveTags.size > 0 || videosActiveYears.size > 0 || Boolean(videosSearchQuery);
            if (hasActiveFilters || (page.facets?.totalApproved ?? 0) > 0) {
                noResultsEl?.classList.remove("hidden");
            } else {
                emptyEl?.classList.remove("hidden");
            }
            updateVideosLoadMoreFooter();
            return;
        }

        allVideos = reset ? tracks : allVideos.concat(tracks);
        tracks.forEach((video) => {
            renderVideoCard(video, videoListEl, {
                quickEditHtml: buildPublicQuickEditButton(video),
            });
        });
        updateVideosLoadMoreFooter();
    } catch (err) {
        if (reqId !== videosRequestSeq) return;
        console.error("Failed to load videos:", err);
        videosLoadingMore = false;
        loadingEl?.classList.add("hidden");
        updateVideosLoadMoreFooter();
        if (reset && emptyEl) {
            emptyEl.classList.remove("hidden");
            const msg = emptyEl.querySelector("p");
            if (msg) msg.textContent = "Failed to load videos. Please try again later.";
        } else {
            showToast(err.message || "Failed to load more videos.", "error");
        }
    }
}

async function loadVideoDetail(videoId) {
    const loadingEl = document.getElementById("video-detail-loading");
    const errorEl = document.getElementById("video-detail-error");
    const errorMsgEl = document.getElementById("video-detail-error-msg");
    const stageEl = document.getElementById("video-detail-stage");
    const editBtn = document.getElementById("video-detail-edit-btn");

    if (!stageEl) return;

    activeVideoDetail = null;
    destroyAllPlayers();
    stageEl.innerHTML = "";
    errorEl?.classList.add("hidden");
    editBtn?.classList.add("hidden");
    loadingEl?.classList.remove("hidden");

    try {
        const video = await fetchTrackById(videoId);
        if (currentView !== "video" || Number(currentVideoId) !== Number(videoId)) return;

        activeVideoDetail = video;
        loadingEl?.classList.add("hidden");
        editBtn?.classList.toggle("hidden", authState.user?.role !== "admin");

        const base = import.meta.env.BASE_URL || "/";
        const defaultCoverUrl = `${base}covers/default.svg`;
        const canPlay = Boolean(video.streamUrl) && video.status !== "processing" && video.status !== "failed";
        const initialLufsAdj = computeLufsAdjustment(video.lufs);
        const durationText = Number.isFinite(video.duration) && video.duration > 0 ? formatTime(video.duration) : "—";
        const hasLufs = typeof video.lufs === "number" && Number.isFinite(video.lufs);
        const lufsBadgeHtml = hasLufs
            ? `<span class="px-2 py-0.5 rounded bg-white/5 border border-white/10 text-[11px] font-mono tabular-nums text-white/80">${video.lufs.toFixed(1)} LUFS</span>`
            : "";

        const tagsArray = Array.isArray(video.tags) ? video.tags : [];
        const tagsHtml = tagsArray
            .map(
                (tag) =>
                    `<span class="px-2 py-0.5 bg-surface-container-highest text-primary text-[10px] uppercase tracking-wider font-bold rounded whitespace-nowrap">${escapeHtml(tag)}</span>`,
            )
            .join("");

        const artistEl = video.userId
            ? `<button type="button" data-artist-user-id="${video.userId}" data-card-artist class="text-sm text-on-surface-variant hover:text-primary transition-colors text-left cursor-pointer underline-offset-4 hover:underline">${escapeHtml(video.artist)}</button>`
            : `<span data-card-artist class="text-sm text-on-surface-variant">${escapeHtml(video.artist)}</span>`;

        const videoStageHtml = canPlay
            ? `<div class="rounded-xl overflow-hidden bg-black border border-white/10 shadow-2xl">
                 <video id="cinema-video-${video.id}" src="${escapeHtml(video.streamUrl)}" poster="${escapeHtml(video.coverUrl || defaultCoverUrl)}" controls playsinline preload="metadata" crossorigin="anonymous" class="w-full aspect-video bg-black"></video>
               </div>`
            : `<div class="aspect-video rounded-xl bg-surface-container-highest border border-white/10 flex flex-col items-center justify-center gap-2 p-6 text-center text-white/75">
                 <span class="material-symbols-outlined text-4xl ${video.status === "failed" ? "text-red-400" : "text-primary animate-spin"}">${video.status === "failed" ? "error" : "progress_activity"}</span>
                 <p class="text-sm">${escapeHtml(video.status === "failed" ? video.errorMessage || "Video processing failed." : "Transcoding MP4…")}</p>
               </div>`;

        const controlsHtml = canPlay
            ? `<div class="song-card-wave-row mt-5">
                 <button type="button" data-play-id="${video.id}" aria-label="Play ${escapeHtml(video.title)}"
                   class="w-10 h-10 rounded-full bg-white/5 border border-white/10 hover:bg-primary hover:text-black flex items-center justify-center transition-all flex-shrink-0 cursor-pointer">
                   <span id="play-icon-${video.id}" class="material-symbols-outlined text-lg" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                 </button>
                 <div id="waveform-${video.id}" class="waveform-container flex-1 min-w-0"></div>
               </div>
               <div class="song-card-spec min-w-0">
                 <div id="spectrogram-wrapper-${video.id}" class="spectrogram-wrapper">
                   <div id="spectrogram-${video.id}" class="spectrogram-container"></div>
                 </div>
               </div>
               <div class="song-card-transport flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mt-3 pt-3 border-t border-white/5 min-w-0">
                 <div class="song-card-controls flex flex-wrap items-center gap-1.5 min-w-0">
                   <button type="button" data-toggle-id="${video.id}"
                     class="view-toggle-btn studio-pill-btn inline-flex items-center gap-1 h-7 px-2 rounded-md bg-white/5 border border-white/10 hover:bg-white/10 text-on-surface-variant hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
                     aria-label="Toggle spectrogram view">
                     <span class="material-symbols-outlined text-[15px] leading-none">equalizer</span>
                     <span class="view-label text-[10px] uppercase font-bold tracking-wider">Spectrogram</span>
                   </button>
                   <div data-spec-scale-group="${video.id}"
                     class="spec-scale-group hidden h-7 rounded-md bg-surface-container-highest border border-white/10 p-0.5 text-[10px] font-bold uppercase tracking-wider flex-shrink-0">
                     <button type="button" data-spec-scale="logarithmic" data-song-id="${video.id}"
                       class="h-full px-1.5 rounded bg-primary text-black cursor-pointer transition-colors">Log</button>
                     <button type="button" data-spec-scale="linear" data-song-id="${video.id}"
                       class="h-full px-1.5 rounded text-white/60 hover:text-white cursor-pointer transition-colors">Linear</button>
                   </div>
                   <button type="button" data-lufs-toggle="${video.id}" aria-pressed="true"
                     title="Loudness normalization ON (-14.0 LUFS target, ${escapeHtml(initialLufsAdj.label)}). Click to bypass."
                     class="lufs-toggle-btn studio-pill-btn active inline-flex items-center gap-1 h-7 px-2 rounded-md border text-on-surface-variant hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
                     aria-label="Toggle LUFS loudness adjustment">
                     <span class="material-symbols-outlined text-[15px] leading-none">tune</span>
                     <span class="lufs-label text-[10px] uppercase font-bold tracking-wider">LUFS</span>
                     <span class="lufs-gain-readout text-[10px] font-mono tabular-nums opacity-90">${escapeHtml(initialLufsAdj.label)}</span>
                   </button>
                 </div>
                 <div class="song-card-telemetry flex items-center gap-2 ml-auto text-on-surface-variant whitespace-nowrap tabular-nums">
                   ${lufsBadgeHtml}
                   <div class="h-7 inline-flex items-center gap-1 text-[11px] font-mono tabular-nums">
                     <span id="time-${video.id}">0:00</span>
                     <span class="text-white/25">/</span>
                     <span id="duration-${video.id}">${durationText}</span>
                   </div>
                 </div>
               </div>`
            : "";

        const card = document.createElement("article");
        card.className = "cinema-stage-card song-card bg-surface-container-low rounded-2xl border border-white/10 p-4 sm:p-6";
        card.dataset.songId = String(video.id);
        card.innerHTML = `
            ${videoStageHtml}
            <div class="mt-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div class="min-w-0">
                    <h1 data-card-title class="font-headline text-xl sm:text-3xl font-black tracking-tight text-white">${escapeHtml(video.title)}</h1>
                    <div class="flex items-center gap-2 flex-wrap mt-1.5">
                        ${artistEl}
                        <span data-card-year-sep class="text-white/25 text-xs${video.year ? "" : " hidden"}">·</span>
                        <span data-card-year class="text-white/50 text-xs font-mono tabular-nums${video.year ? "" : " hidden"}">${video.year ? escapeHtml(String(video.year)) : ""}</span>
                    </div>
                </div>
                <div data-card-tags class="video-card-tags flex flex-wrap gap-1.5${tagsArray.length > 0 ? "" : " hidden"}">
                    ${tagsHtml}
                </div>
            </div>
            <p data-card-description class="text-sm text-on-surface-variant/90 mt-3 whitespace-pre-line${video.description ? "" : " hidden"}">${video.description ? escapeHtml(video.description) : ""}</p>
            ${controlsHtml}
        `;
        stageEl.appendChild(card);

        if (canPlay) {
            const videoEl = card.querySelector(`#cinema-video-${video.id}`);
            if (videoEl) {
                initPlayer(video, `#video-detail-stage #waveform-${video.id}`, {
                    height: 60,
                    mediaElement: videoEl,
                });
            }
        }
    } catch (err) {
        if (currentView !== "video" || Number(currentVideoId) !== Number(videoId)) return;
        loadingEl?.classList.add("hidden");
        if (errorMsgEl) {
            errorMsgEl.textContent = err.message || "Video could not be loaded.";
        }
        errorEl?.classList.remove("hidden");
    }
}

async function loadMyPlaylists(playlistEditor, onLaunchKiosk) {
    const wrapEl = document.getElementById("my-playlists-wrap");
    const listEl = document.getElementById("my-playlists-list");
    if (!wrapEl || !listEl) return;

    try {
        const data = await apiGet("/api/playlists/manage");
        const playlists = data.playlists || [];
        if (playlists.length === 0) {
            wrapEl.classList.add("hidden");
            listEl.innerHTML = "";
            return;
        }
        wrapEl.classList.remove("hidden");
        listEl.innerHTML = playlists
            .map((pl) => {
                const statusLabel = pl.isPublic ? "Published" : "Draft";
                return `
                    <article class="rounded-xl bg-surface-container-low border border-white/10 p-4 flex flex-col gap-2">
                        <div class="flex items-start justify-between gap-2">
                            <h3 class="font-headline text-base font-bold text-white truncate">${escapeHtml(pl.title)}</h3>
                            <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider flex-shrink-0 ${
                                pl.isPublic ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-white/60"
                            }">${statusLabel}</span>
                        </div>
                        <p class="text-xs text-white/55">${pl.trackCount} ${pl.trackCount === 1 ? "track" : "tracks"} · Total ${formatDurationSummary(pl.totalDuration)}</p>
                        <div class="flex items-center gap-2 pt-2">
                            <button type="button" data-my-pl-edit="${pl.id}"
                                class="px-3 py-1.5 rounded bg-white/5 hover:bg-white/15 border border-white/10 text-[11px] font-bold uppercase tracking-wider text-white cursor-pointer">Edit Playlist</button>
                            <button type="button" data-my-pl-launch="${pl.id}"
                                class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-black text-[11px] font-bold uppercase tracking-wider cursor-pointer hover:brightness-110">
                                <span class="material-symbols-outlined text-sm">tv</span>
                                <span>Launch Kiosk</span>
                            </button>
                        </div>
                    </article>
                `;
            })
            .join("");

        listEl.onclick = (e) => {
            const editBtn = e.target.closest("[data-my-pl-edit]");
            if (editBtn) {
                playlistEditor?.openEdit(Number(editBtn.dataset.myPlEdit));
                return;
            }
            const launchBtn = e.target.closest("[data-my-pl-launch]");
            if (launchBtn) {
                onLaunchKiosk?.(Number(launchBtn.dataset.myPlLaunch));
            }
        };
    } catch {
        wrapEl.classList.add("hidden");
    }
}

async function loadMyTracks(uploadModal, onOpenVideo, playlistEditor, onLaunchKiosk) {
    loadMyPlaylists(playlistEditor, onLaunchKiosk);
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
            if (track.mediaType === "video") {
                renderVideoCard(track, listEl, {
                    showStatus: true,
                    actionsHtml,
                });
            } else {
                renderSongCard(track, listEl, {
                    showStatus: true,
                    actionsHtml,
                });
            }
        });

        setupLazyPlayers(
            tracks.filter((t) => t.mediaType !== "video"),
            "#my-tracks-list",
        );

        listEl.onclick = async (e) => {
            const openVideoBtn = e.target.closest("[data-open-video]");
            if (openVideoBtn) {
                onOpenVideo?.(Number(openVideoBtn.dataset.openVideo));
                return;
            }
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
                    await loadMyTracks(uploadModal, onOpenVideo, playlistEditor, onLaunchKiosk);
                } catch (err) {
                    showToast(err.message, "error");
                }
            }
        };

        if (tracks.some((t) => t.status === "processing") && currentView === "mine") {
            myTracksPollTimer = setTimeout(() => loadMyTracks(uploadModal, onOpenVideo, playlistEditor, onLaunchKiosk), 2500);
        }
    } catch (err) {
        showToast(err.message, "error");
    }
}

function updateNavStyles(view) {
    const activeNavKey = view === "video" ? "videos" : view;
    document.querySelectorAll(".nav-link").forEach((el) => {
        const isActive = el.dataset.nav === activeNavKey;
        el.classList.toggle("text-primary", isActive);
        el.classList.toggle("border-b-2", isActive);
        el.classList.toggle("border-primary", isActive);
        el.classList.toggle("pb-1", isActive);
        el.classList.toggle("text-white/60", !isActive);
    });
    document.querySelectorAll(".mobile-nav-link").forEach((el) => {
        const isActive = el.dataset.nav === activeNavKey;
        el.classList.toggle("text-primary", isActive);
        el.classList.toggle("text-white/60", !isActive);
    });
}

function handlePublicCardClick(e, { onArtistSelect, onEditTrack, onOpenVideo } = {}) {
    const openVideoBtn = e.target.closest("[data-open-video]");
    if (openVideoBtn) {
        onOpenVideo?.(Number(openVideoBtn.dataset.openVideo));
        return;
    }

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
    const featuredVideoListEl = document.getElementById("featured-video-list");
    const featuredListEl = document.getElementById("featured-track-list");
    const feedSection = document.getElementById("feed-section");
    const profileVideoListEl = document.getElementById("profile-video-list");
    const videosSection = document.getElementById("videos-section");
    const videoListEl = document.getElementById("video-list");
    const videoDetailSection = document.getElementById("video-detail-section");
    const videoDetailStageEl = document.getElementById("video-detail-stage");
    const videoDetailShareBtn = document.getElementById("video-detail-share-btn");
    const videoDetailEditBtn = document.getElementById("video-detail-edit-btn");
    const kioskSection = document.getElementById("kiosk-section");
    const myTracksSection = document.getElementById("my-tracks-section");
    const adminSection = document.getElementById("admin-section");
    const songListEl = document.getElementById("song-list");
    const searchInput = document.getElementById("search");
    const featuredSearchInput = document.getElementById("featured-search");
    const videosSearchInput = document.getElementById("videos-search");
    const clearProfileBtn = document.getElementById("clear-profile-filter-btn");
    const clearYearBtn = document.getElementById("clear-year-filter-btn");
    const featuredClearYearBtn = document.getElementById("featured-clear-year-btn");
    const videosClearYearBtn = document.getElementById("videos-clear-year-btn");
    const loadMoreBtn = document.getElementById("feed-load-more-btn");
    const scrollSentinelEl = document.getElementById("feed-scroll-sentinel");
    const videosLoadMoreBtn = document.getElementById("videos-load-more-btn");
    const videosScrollSentinelEl = document.getElementById("videos-scroll-sentinel");
    const myTracksUploadBtn = document.getElementById("my-tracks-upload-btn");
    const adminPendingBadge = document.getElementById("admin-pending-badge");

    try {
        authState = await fetchAuthState();
    } catch {
        authState = { user: null, authEnabled: false, devAuthEnabled: false, allowedDomains: [] };
    }

    let uploadModal;
    let adminView;
    let playlistEditor;
    let kioskView;
    let searchDebounceTimer = null;
    let featuredSearchDebounceTimer = null;
    let videosSearchDebounceTimer = null;

    function syncRouteHash({ replace = false } = {}) {
        const adminState = adminView?.getState?.() || { panel: "queue", status: "pending" };
        const nextHash = buildRouteHash({
            view: currentView,
            profileUserId,
            videoId: currentVideoId,
            playlistId: currentPlaylistId,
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
        if (view !== "kiosk") {
            kioskView?.destroy?.();
        }
        if (view !== "featured") {
            if (featuredListEl) featuredListEl.innerHTML = "";
            if (featuredVideoListEl) featuredVideoListEl.innerHTML = "";
        }
        if (view !== "feed") {
            if (songListEl) songListEl.innerHTML = "";
            if (profileVideoListEl) profileVideoListEl.innerHTML = "";
        }
        if (view !== "videos" && videoListEl) {
            videoListEl.innerHTML = "";
        }
        if (view !== "video" && videoDetailStageEl) {
            videoDetailStageEl.innerHTML = "";
            activeVideoDetail = null;
        }
        const myListEl = document.getElementById("my-tracks-list");
        if (view !== "mine" && myListEl) myListEl.innerHTML = "";
        const adminListEl = document.getElementById("admin-track-list");
        if (view !== "admin" && adminListEl) adminListEl.innerHTML = "";

        currentView = view;
        updateNavStyles(view);

        featuredSection?.classList.toggle("hidden", view !== "featured");
        feedSection?.classList.toggle("hidden", view !== "feed");
        videosSection?.classList.toggle("hidden", view !== "videos");
        videoDetailSection?.classList.toggle("hidden", view !== "video");
        kioskSection?.classList.toggle("hidden", view !== "kiosk");
        myTracksSection?.classList.toggle("hidden", view !== "mine");
        adminSection?.classList.toggle("hidden", view !== "admin");

        if (updateHash) {
            syncRouteHash({ replace: replaceHash });
        }

        if (view === "featured") {
            await loadFeatured();
        } else if (view === "feed") {
            await loadFeed({ reset: true });
        } else if (view === "videos") {
            await loadVideos({ reset: true });
        } else if (view === "video") {
            await loadVideoDetail(currentVideoId);
        } else if (view === "kiosk") {
            await kioskView.load(currentPlaylistId);
        } else if (view === "mine") {
            await loadMyTracks(uploadModal, openVideoDetail, playlistEditor, launchKioskPlaylist);
        } else if (view === "admin") {
            await adminView.load();
        }
    }

    function launchKioskPlaylist(playlistId = null) {
        currentPlaylistId = playlistId ? Number(playlistId) : null;
        switchView("kiosk");
        window.scrollTo({ top: 0 });
    }

    function openVideoDetail(videoId) {
        if (!videoId) return;
        currentVideoId = Number(videoId);
        switchView("video");
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    function goToArtistProfile(userId) {
        profileUserId = Number(userId);
        activeTags.clear();
        activeYears.clear();
        searchQuery = "";
        if (searchInput) searchInput.value = "";
        switchView("feed");
        window.scrollTo({ top: 0, behavior: "smooth" });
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
                if (currentView === "video" && activeVideoDetail?.id === payload.track.id) {
                    activeVideoDetail = { ...activeVideoDetail, ...payload.track };
                    const stageCard = videoDetailStageEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (stageCard) {
                        updateSongCardMeta(stageCard, activeVideoDetail);
                        return;
                    }
                }
                if (currentView === "videos") {
                    const idx = allVideos.findIndex((t) => t.id === payload.track.id);
                    const vidCard = videoListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (idx !== -1 && vidCard) {
                        allVideos[idx] = { ...allVideos[idx], ...payload.track };
                        updateSongCardMeta(vidCard, allVideos[idx]);
                        return;
                    }
                }
                if (currentView === "featured") {
                    if (!payload.track.featured) {
                        await loadFeatured();
                        return;
                    }
                    const idx = featuredSongs.findIndex((t) => t.id === payload.track.id);
                    const featuredCard =
                        featuredListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`) ||
                        featuredVideoListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (idx !== -1 && featuredCard) {
                        featuredSongs[idx] = { ...featuredSongs[idx], ...payload.track };
                        updateSongCardMeta(featuredCard, featuredSongs[idx]);
                        return;
                    }
                }
                if (currentView === "feed") {
                    const songIdx = allSongs.findIndex((t) => t.id === payload.track.id);
                    const feedCard = songListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (songIdx !== -1 && feedCard) {
                        allSongs[songIdx] = { ...allSongs[songIdx], ...payload.track };
                        updateSongCardMeta(feedCard, allSongs[songIdx]);
                        return;
                    }
                    const profVidIdx = profileVideos.findIndex((t) => t.id === payload.track.id);
                    const profVidCard = profileVideoListEl?.querySelector(`.song-card[data-song-id="${payload.track.id}"]`);
                    if (profVidIdx !== -1 && profVidCard) {
                        profileVideos[profVidIdx] = { ...profileVideos[profVidIdx], ...payload.track };
                        updateSongCardMeta(profVidCard, profileVideos[profVidIdx]);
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
            const createdForOtherStudent =
                payload && !payload.action && payload.userId && payload.userId !== authState.user?.id;
            if (createdForOtherStudent && authState.user?.role === "admin") {
                if (payload.status === "approved") {
                    const targetView = payload.mediaType === "video" ? "videos" : "feed";
                    if (currentView === targetView) {
                        await (targetView === "videos" ? loadVideos({ reset: true }) : loadFeed({ reset: true }));
                    } else {
                        await switchView(targetView);
                    }
                } else {
                    adminView.setState({ panel: "queue", status: "pending" });
                    if (currentView === "admin") {
                        await adminView.load();
                    } else {
                        await switchView("admin");
                    }
                }
                return;
            }
            if (currentView === "mine") {
                await loadMyTracks(uploadModal, openVideoDetail, playlistEditor, launchKioskPlaylist);
            } else if (currentView === "admin") {
                await adminView.load();
            } else if (currentView === "video" && currentVideoId) {
                await loadVideoDetail(currentVideoId);
            } else if (authState.user) {
                await switchView("mine");
            }
        },
    });

    playlistEditor = initPlaylistEditor({
        getUser: () => authState.user,
        onSaved: () => {
            if (authState.user?.role === "admin") {
                adminView?.refreshPlaylists?.();
            }
            if (currentView === "mine") {
                loadMyPlaylists(playlistEditor, launchKioskPlaylist);
            }
        },
        onDeleted: () => {
            if (authState.user?.role === "admin") {
                adminView?.refreshPlaylists?.();
            }
            if (currentView === "mine") {
                loadMyPlaylists(playlistEditor, launchKioskPlaylist);
            }
        },
    });

    kioskView = initKioskView({
        onExit: () => {
            currentPlaylistId = null;
            switchView("featured");
        },
        onSelectPlaylist: (pid) => {
            launchKioskPlaylist(pid);
        },
    });

    adminView = initAdminView({
        onEditTrack: (track) => uploadModal.openEdit(track),
        onArchiveChanged: () => {
            if (currentView === "featured") loadFeatured();
            if (currentView === "feed") loadFeed({ reset: true });
            if (currentView === "videos") loadVideos({ reset: true });
        },
        onPendingCountChanged: (count) => {
            if (!adminPendingBadge) return;
            adminPendingBadge.textContent = String(count);
            adminPendingBadge.classList.toggle("hidden", count <= 0);
        },
        onViewUserProfile: goToArtistProfile,
        onOpenVideo: openVideoDetail,
        onCreatePlaylist: () => playlistEditor.openCreate(),
        onEditPlaylist: (id) => playlistEditor.openEdit(id),
        onLaunchKiosk: (id) => launchKioskPlaylist(id),
        onStateChange: () => {
            if (currentView === "admin") {
                syncRouteHash();
            }
        },
    });

    async function applyRouteFromHash({ replaceInvalid = false } = {}) {
        const parsed = parseRouteHash(window.location.hash);
        let targetView = parsed.view;
        const nextProfileUserId = parsed.profileUserId;
        const nextVideoId = parsed.videoId;
        const nextPlaylistId = parsed.playlistId;
        let redirected = false;

        if (targetView === "admin" && authState.user?.role !== "admin") {
            targetView = "featured";
            redirected = true;
        } else if (targetView === "mine" && !authState.user) {
            targetView = "featured";
            redirected = true;
        } else if (targetView === "video" && !nextVideoId) {
            targetView = "videos";
            redirected = true;
        }

        profileUserId = targetView === "feed" ? nextProfileUserId : null;
        currentVideoId = targetView === "video" ? nextVideoId : null;
        currentPlaylistId = targetView === "kiosk" ? nextPlaylistId : null;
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
        onOpenUpload: () => uploadModal.openCreate(currentView === "videos" || currentView === "video" ? "video" : "audio"),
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
            } else if (currentView === "videos") {
                await loadVideos({ reset: true });
            } else if (currentView === "video" && currentVideoId) {
                await loadVideoDetail(currentVideoId);
            } else if (currentView === "mine" && user) {
                await loadMyTracks(uploadModal, openVideoDetail, playlistEditor, launchKioskPlaylist);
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
            if (target === "kiosk") {
                currentPlaylistId = null;
            }
            switchView(target);
        }
    });

    myTracksUploadBtn?.addEventListener("click", () => uploadModal.openCreate("audio"));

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

    videosClearYearBtn?.addEventListener("click", () => {
        videosActiveYears.clear();
        videosClearYearBtn.classList.add("hidden");
        loadVideos({ reset: true });
    });

    loadMoreBtn?.addEventListener("click", () => {
        loadFeed({ reset: false });
    });

    videosLoadMoreBtn?.addEventListener("click", () => {
        loadVideos({ reset: false });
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

    if (videosScrollSentinelEl) {
        const videosScrollObserver = new IntersectionObserver(
            (entries) => {
                if (
                    entries.some((entry) => entry.isIntersecting) &&
                    currentView === "videos" &&
                    videosHasMore &&
                    !videosLoadingMore
                ) {
                    loadVideos({ reset: false });
                }
            },
            { rootMargin: "350px" },
        );
        videosScrollObserver.observe(videosScrollSentinelEl);
    }

    // Featured, Feed, Videos & Cinema Stage card click delegation
    featuredListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: goToArtistProfile,
            onEditTrack: (trackId) => {
                const target = featuredSongs.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
            onOpenVideo: openVideoDetail,
        });
    });

    featuredVideoListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: goToArtistProfile,
            onEditTrack: (trackId) => {
                const target = featuredSongs.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
            onOpenVideo: openVideoDetail,
        });
    });

    profileVideoListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: goToArtistProfile,
            onEditTrack: (trackId) => {
                const target = profileVideos.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
            onOpenVideo: openVideoDetail,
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
            onOpenVideo: openVideoDetail,
        });
    });

    videoListEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: goToArtistProfile,
            onEditTrack: (trackId) => {
                const target = allVideos.find((t) => t.id === trackId);
                if (target) uploadModal.openEdit(target);
            },
            onOpenVideo: openVideoDetail,
        });
    });

    videoDetailStageEl?.addEventListener("click", (e) => {
        handlePublicCardClick(e, {
            onArtistSelect: goToArtistProfile,
            onEditTrack: (trackId) => {
                if (activeVideoDetail?.id === trackId) uploadModal.openEdit(activeVideoDetail);
            },
            onOpenVideo: openVideoDetail,
        });
    });

    videoDetailShareBtn?.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(window.location.href);
            showToast("Video link copied!", "info");
        } catch {
            showToast("Copy the URL from your address bar to share.", "info");
        }
    });

    videoDetailEditBtn?.addEventListener("click", () => {
        if (activeVideoDetail) {
            uploadModal.openEdit(activeVideoDetail);
        }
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

    videosSearchInput?.addEventListener("input", (e) => {
        videosSearchQuery = e.target.value.toLowerCase().trim();
        clearTimeout(videosSearchDebounceTimer);
        videosSearchDebounceTimer = setTimeout(() => {
            if (currentView === "videos") {
                loadVideos({ reset: true });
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
