import { apiGet } from "./api.js";
import { computeLufsAdjustment } from "./loudness.js";
import { formatTime } from "./player.js";

const DEFAULT_COVER = "covers/cover-default.png";

/**
 * Fetch paginated & filtered approved public tracks from the backend API.
 */
export async function fetchPublicTracksPage(params = {}) {
    const qs = new URLSearchParams();
    if (params.userId) qs.set("userId", String(params.userId));
    if (Array.isArray(params.tags) && params.tags.length > 0) {
        qs.set("tags", params.tags.join(","));
    } else if (params.tag) {
        qs.set("tag", params.tag);
    }
    if (Array.isArray(params.years) && params.years.length > 0) {
        qs.set("years", params.years.join(","));
    } else if (params.year) {
        qs.set("year", String(params.year));
    }
    if (params.q) qs.set("q", params.q);
    if (params.featured) qs.set("featured", "1");
    if (params.mediaType) qs.set("mediaType", params.mediaType);
    if (Number.isInteger(params.limit) && params.limit > 0) {
        qs.set("limit", String(params.limit));
    }
    if (Number.isInteger(params.offset) && params.offset > 0) {
        qs.set("offset", String(params.offset));
    }

    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await apiGet(`/api/tracks${suffix}`);
    return {
        tracks: data.tracks || [],
        total: data.total ?? (data.tracks || []).length,
        hasMore: Boolean(data.hasMore),
        nextOffset: data.nextOffset ?? (data.tracks || []).length,
        facets: data.facets || { totalApproved: 0, totalFeatured: 0, tags: [], tagCounts: {}, archiveTagCounts: {}, years: [] },
    };
}

export async function fetchTrackById(trackId) {
    const data = await apiGet(`/api/tracks/${Number(trackId)}`);
    return data?.track || null;
}

/**
 * Fetch approved public tracks from the backend API.
 */
export async function fetchPublicTracks(params = {}) {
    const page = await fetchPublicTracksPage(params);
    return page.tracks;
}

/**
 * Extract all unique tags from tracks array.
 */
export function extractAllTags(songs) {
    const tagSet = new Set();
    songs.forEach((song) => {
        if (song.tags) {
            song.tags.forEach((tag) => tagSet.add(tag));
        }
    });
    return Array.from(tagSet).sort();
}

/**
 * Render tag filter buttons in the sidebar with optional low-opacity track counts.
 */
export function renderTagFilters(tags, container, onTagClick, activeTags = new Set(), tagCounts = null) {
    container.innerHTML = "";
    const activeLower = new Set(Array.from(activeTags || []).map((t) => String(t).toLowerCase()));
    tags.forEach((tag) => {
        const isActive = activeLower.has(String(tag).toLowerCase());
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `tag-btn inline-flex items-center px-3 py-1.5 bg-white/5 hover:bg-white/10 text-white/70 text-xs font-bold rounded-md transition-all border border-white/10 uppercase tracking-wider cursor-pointer${
            isActive ? " active" : ""
        }`;
        btn.dataset.tag = tag;

        const nameSpan = document.createElement("span");
        nameSpan.textContent = tag;
        btn.appendChild(nameSpan);

        const count = tagCounts && typeof tagCounts[tag] === "number" ? tagCounts[tag] : null;
        if (count !== null) {
            const countSpan = document.createElement("span");
            countSpan.className = "ml-1.5 font-mono tabular-nums opacity-45 font-normal";
            countSpan.textContent = `(${count})`;
            btn.appendChild(countSpan);
        }

        btn.addEventListener("click", () => {
            btn.classList.toggle("active");
            onTagClick(tag, btn.classList.contains("active"));
        });
        container.appendChild(btn);
    });
}

/**
 * Render year filter buttons in the sidebar.
 */
export function renderYearFilters(years, container, onYearClick, activeYears = new Set()) {
    container.innerHTML = "";
    const activeSet = new Set(Array.from(activeYears || []).map((y) => Number(y)));
    years.forEach((year) => {
        const yrNum = Number(year);
        const isActive = activeSet.has(yrNum);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `tag-btn px-3 py-1.5 bg-white/5 hover:bg-white/10 text-white/70 text-xs font-bold font-mono tabular-nums rounded-md transition-all border border-white/10 cursor-pointer${
            isActive ? " active" : ""
        }`;
        btn.textContent = String(yrNum);
        btn.dataset.year = String(yrNum);
        btn.addEventListener("click", () => {
            btn.classList.toggle("active");
            onYearClick(yrNum, btn.classList.contains("active"));
        });
        container.appendChild(btn);
    });
}

function renderStatusBadge(song) {
    const labels = {
        processing: { text: "Processing Audio", cls: "status-badge status-processing" },
        pending: { text: "Pending Approval", cls: "status-badge status-pending" },
        approved: { text: "Approved", cls: "status-badge status-approved" },
        rejected: { text: "Needs Revision", cls: "status-badge status-rejected" },
        failed: { text: "Processing Failed", cls: "status-badge status-failed" },
    };
    const info = labels[song.status] || { text: song.status, cls: "status-badge" };
    return `<span class="${info.cls}">${escapeHtml(info.text)}</span>`;
}

/**
 * Create and render a song card.
 */
export function renderSongCard(song, container, options = {}) {
    const {
        showStatus = false,
        showAdminMeta = false,
        actionsHtml = "",
        quickEditHtml = "",
        idPrefix = "",
    } = options;

    const base = import.meta.env.BASE_URL || "/";
    const defaultCoverUrl = `${base}${DEFAULT_COVER}`;
    const coverSrc = song.coverUrl || defaultCoverUrl;

    const article = document.createElement("article");
    article.className =
        "song-card group relative bg-surface-container-low p-3 sm:p-3.5 rounded-xl border border-white/5";
    article.dataset.songId = song.id;
    article.dataset.title = (song.title || "").toLowerCase();
    article.dataset.artist = (song.artist || "").toLowerCase();
    article.dataset.tags = (song.tags || []).map((t) => t.toLowerCase()).join(",");

    const tagsArray = Array.isArray(song.tags) ? song.tags : [];
    const tagsHtml = tagsArray
        .map(
            (tag) =>
                `<span class="px-1.5 py-0.5 bg-surface-container-highest text-primary text-[9px] uppercase tracking-wider font-bold rounded whitespace-nowrap">${escapeHtml(tag)}</span>`,
        )
        .join("");

    const artistEl = song.userId
        ? `<button type="button" data-artist-user-id="${song.userId}" data-card-artist class="text-xs text-on-surface-variant hover:text-primary transition-colors text-left cursor-pointer underline-offset-4 hover:underline truncate max-w-full">${escapeHtml(song.artist)}</button>`
        : `<span data-card-artist class="text-xs text-on-surface-variant truncate">${escapeHtml(song.artist)}</span>`;

    const canPlay = Boolean(song.streamUrl) && song.status !== "processing" && song.status !== "failed";
    const initialLufsAdj = computeLufsAdjustment({
        lufsIntegrated: song.lufs,
        truePeakDb: song.truePeak,
    });
    const durationText = Number.isFinite(song.duration) && song.duration > 0 ? formatTime(song.duration) : "&mdash;";

    const hasLufs = typeof song.lufs === "number" && Number.isFinite(song.lufs);
    const lufsOutOfRange = hasLufs && (song.lufs < -16.0 || song.lufs > -13.5);
    const lufsParts = hasLufs ? [`Integrated: ${song.lufs.toFixed(1)} LUFS`] : [];
    if (lufsOutOfRange) {
        lufsParts.unshift("Target range: -16.0 to -13.5 LUFS");
    }
    if (typeof song.truePeak === "number" && Number.isFinite(song.truePeak)) {
        lufsParts.push(`True Peak: ${song.truePeak.toFixed(1)} dBFS`);
    }
    if (typeof song.lufsRange === "number" && Number.isFinite(song.lufsRange)) {
        lufsParts.push(`LRA: ${song.lufsRange.toFixed(1)} LU`);
    }
    const isHotPeak = typeof song.truePeak === "number" && song.truePeak > -0.1;
    const warnIconHtml = lufsOutOfRange
        ? `<span class="material-symbols-outlined text-[13px] leading-none text-amber-400" aria-label="Loudness outside target range">warning</span>`
        : "";
    const lufsBadgeHtml = hasLufs
        ? `<span title="${escapeHtml(lufsParts.join(" · "))}" class="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-surface-container-highest border ${
              lufsOutOfRange || isHotPeak ? "border-amber-500/40 text-amber-300" : "border-white/10 text-white/70"
          } text-[10px] font-mono whitespace-nowrap tabular-nums">${warnIconHtml}<span>${song.lufs.toFixed(1)} LUFS</span></span>`
        : "";

    const waveformSection = canPlay
        ? `
        <div class="flex items-center gap-2.5 min-w-0">
          <button data-play-id="${song.id}"
            class="song-play-btn w-9 h-9 rounded-full bg-surface-container-highest border border-white/10 flex items-center justify-center text-white hover:bg-primary hover:border-primary transition-all active:scale-95 cursor-pointer flex-shrink-0"
            aria-label="Play ${escapeHtml(song.title)}">
            <span class="material-symbols-outlined text-lg" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
          </button>
          <div id="${idPrefix}waveform-${song.id}" class="waveform-container flex-1 min-w-0">
            <div class="hover-overlay"></div>
          </div>
        </div>
        <div id="${idPrefix}error-${song.id}" class="hidden text-red-400 text-xs mt-1.5 px-1"></div>
      `
        : song.status === "processing"
          ? `<div class="p-2.5 rounded-md bg-surface-container border border-white/5 flex items-center gap-2 text-xs text-on-surface-variant">
               <span class="material-symbols-outlined text-base text-primary animate-spin">progress_activity</span>
               <span>Transcoding audio stream &amp; generating waveform peaks…</span>
             </div>`
          : `<div class="p-2.5 rounded-md bg-red-500/10 border border-red-500/20 text-xs text-red-300">
               ${escapeHtml(song.errorMessage || "Audio processing failed.")}
             </div>`;

    const spectrogramSection = canPlay
        ? `
        <div class="song-card-spec min-w-0">
          <div id="${idPrefix}spectrogram-wrapper-${song.id}" class="spectrogram-wrapper">
            <div id="${idPrefix}spectrogram-${song.id}" class="spectrogram-container"></div>
          </div>
        </div>
      `
        : "";

    const reviewBanner =
        showStatus && song.status === "rejected" && song.reviewNote
            ? `<div class="mt-2 p-2.5 rounded-md bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200">
                 <strong class="uppercase tracking-wider">Instructor Note:</strong> ${escapeHtml(song.reviewNote)}
               </div>`
            : "";

    const adminMetaLine = showAdminMeta
        ? `<div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 text-[11px] text-white/50">
             ${song.uploaderEmail ? `<span class="truncate"><span class="text-white/30">Email:</span> ${escapeHtml(song.uploaderEmail)}</span>` : ""}
             <span><span class="text-white/30">Source:</span> ${song.sourceType === "gdrive" ? "Google Drive" : "Upload"}</span>
           </div>`
        : "";

    article.innerHTML = `
    ${quickEditHtml}
    <div class="song-card-grid">
      <!-- Clickable Square Artwork -->
      <div class="song-card-media">
        <button type="button" data-cover-lightbox aria-label="View ${escapeHtml(song.title)} cover art" title="Click to enlarge cover art"
          class="block relative w-full aspect-square overflow-hidden rounded-lg bg-surface-container-highest border border-white/10 hover:border-primary/50 transition-colors cursor-zoom-in">
          <img
            data-card-cover
            src="${escapeHtml(coverSrc)}"
            alt="${escapeHtml(song.title)} cover"
            class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
            onerror="this.src='${escapeHtml(defaultCoverUrl)}'"
          />
        </button>
      </div>

      <!-- Track Title -->
      <div class="song-card-header min-w-0">
        <div class="flex items-center gap-2 flex-wrap">
          <h2 data-card-title title="${escapeHtml(song.title)}" class="font-headline text-[15px] sm:text-base font-bold tracking-tight leading-snug text-white truncate min-w-0">${escapeHtml(song.title)}</h2>
          ${showStatus ? renderStatusBadge(song) : ""}
        </div>
      </div>

      <!-- Top-Right Tags -->
      <div data-card-tags class="song-card-tags min-w-0${tagsArray.length > 0 ? "" : " hidden"}">
        ${tagsHtml}
      </div>

      <!-- Artist, Year & Notes (left of waveform) -->
      <div class="song-card-meta min-w-0 flex flex-col justify-center">
        <div class="flex items-center gap-1.5 flex-wrap min-w-0">
          ${artistEl}
          <span data-card-year-sep class="text-white/25 text-xs${song.year ? "" : " hidden"}">·</span>
          <span data-card-year class="text-white/50 text-[11px] font-mono tabular-nums${song.year ? "" : " hidden"}">${song.year ? escapeHtml(String(song.year)) : ""}</span>
        </div>
        ${adminMetaLine}
        <p data-card-description title="${escapeHtml(song.description || "")}" class="text-[11px] text-on-surface-variant/85 mt-1 line-clamp-1${song.description ? "" : " hidden"}">${song.description ? escapeHtml(song.description) : ""}</p>
      </div>

      <!-- Waveform (beside artist/name) & Review Banner -->
      <div class="song-card-audio min-w-0">
        ${waveformSection}
        ${reviewBanner}
      </div>

      <!-- Full-width expandable Spectrogram -->
      ${spectrogramSection}

      <!-- Compact Studio Transport & Telemetry Bar -->
      ${
          canPlay
              ? `
        <div class="song-card-transport flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 mt-2 pt-2 border-t border-white/5 min-w-0">
          <div class="song-card-controls flex flex-wrap items-center gap-1.5 min-w-0">
            <button data-toggle-id="${song.id}"
              class="view-toggle-btn studio-pill-btn inline-flex items-center gap-1 h-7 px-2 rounded-md bg-white/5 border border-white/10 hover:bg-white/10 text-on-surface-variant hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
              aria-label="Toggle spectrogram view">
              <span class="material-symbols-outlined text-[15px] leading-none">equalizer</span>
              <span class="view-label text-[10px] uppercase font-bold tracking-wider">Spectrogram</span>
            </button>
            <div data-spec-scale-group="${song.id}"
              class="spec-scale-group hidden h-7 rounded-md bg-surface-container-highest border border-white/10 p-0.5 text-[10px] font-bold uppercase tracking-wider flex-shrink-0">
              <button type="button" data-spec-scale="logarithmic" data-song-id="${song.id}"
                class="h-full px-1.5 rounded bg-primary text-black cursor-pointer transition-colors">Log</button>
              <button type="button" data-spec-scale="linear" data-song-id="${song.id}"
                class="h-full px-1.5 rounded text-white/60 hover:text-white cursor-pointer transition-colors">Linear</button>
            </div>
            <button type="button" data-lufs-toggle="${song.id}" aria-pressed="true"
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
              <span id="${idPrefix}time-${song.id}">0:00</span>
              <span class="text-white/25">/</span>
              <span id="${idPrefix}duration-${song.id}">${durationText}</span>
            </div>
          </div>
        </div>
      `
              : ""
      }

      <!-- Moderation / Owner Actions Row -->
      ${actionsHtml ? `<div class="song-card-actions flex items-center gap-2 flex-wrap mt-2 pt-2 border-t border-white/5">${actionsHtml}</div>` : ""}
    </div>
  `;

    container.appendChild(article);
    return article;
}

/**
 * Update a rendered song card's editable metadata in-place without rebuilding its waveform/player.
 */
export function updateSongCardMeta(card, song) {
    if (!card || !song) return;

    const base = import.meta.env.BASE_URL || "/";
    const defaultCoverUrl = `${base}${DEFAULT_COVER}`;
    const coverSrc = song.coverUrl || defaultCoverUrl;

    card.dataset.title = (song.title || "").toLowerCase();
    card.dataset.artist = (song.artist || "").toLowerCase();
    card.dataset.tags = (song.tags || []).map((t) => t.toLowerCase()).join(",");

    const titleEl = card.querySelector("[data-card-title]");
    if (titleEl) {
        titleEl.textContent = song.title || "";
        titleEl.title = song.title || "";
    }

    const artistEl = card.querySelector("[data-card-artist]");
    if (artistEl && song.artist !== undefined) {
        artistEl.textContent = song.artist || "";
        if (artistEl.hasAttribute("data-artist-user-id") && song.userId) {
            artistEl.dataset.artistUserId = String(song.userId);
        }
    }

    const coverTrigger = card.querySelector("[data-cover-lightbox]");
    if (coverTrigger) {
        coverTrigger.setAttribute("aria-label", `View ${song.title || "track"} cover art`);
    }

    const coverEl = card.querySelector("[data-card-cover]");
    if (coverEl) {
        coverEl.src = coverSrc;
        coverEl.alt = `${song.title || "Track"} cover`;
    }

    const yearEl = card.querySelector("[data-card-year]");
    const yearSepEl = card.querySelector("[data-card-year-sep]");
    if (yearEl) {
        if (song.year) {
            yearEl.textContent = String(song.year);
            yearEl.classList.remove("hidden");
            yearSepEl?.classList.remove("hidden");
        } else {
            yearEl.textContent = "";
            yearEl.classList.add("hidden");
            yearSepEl?.classList.add("hidden");
        }
    }

    const tagsEl = card.querySelector("[data-card-tags]");
    if (tagsEl) {
        const nextTags = Array.isArray(song.tags) ? song.tags : [];
        tagsEl.innerHTML = nextTags
            .map(
                (tag) =>
                    `<span class="px-1.5 py-0.5 bg-surface-container-highest text-primary text-[9px] uppercase tracking-wider font-bold rounded whitespace-nowrap">${escapeHtml(tag)}</span>`,
            )
            .join("");
        tagsEl.classList.toggle("hidden", nextTags.length === 0);
    }

    const descEl = card.querySelector("[data-card-description]");
    if (descEl) {
        if (song.description) {
            descEl.textContent = song.description;
            descEl.title = song.description;
            descEl.classList.remove("hidden");
        } else {
            descEl.textContent = "";
            descEl.title = "";
            descEl.classList.add("hidden");
        }
    }

    const playBtn = card.querySelector("[data-play-id]");
    if (playBtn) {
        playBtn.setAttribute("aria-label", `Play ${song.title || "track"}`);
    }
}

/**
 * Create and render a 16:9 Sound-for-Picture Video poster card.
 */
export function renderVideoCard(video, container, options = {}) {
    const {
        showStatus = false,
        showAdminMeta = false,
        actionsHtml = "",
        quickEditHtml = "",
    } = options;

    const base = import.meta.env.BASE_URL || "/";
    const defaultCoverUrl = `${base}${DEFAULT_COVER}`;
    const posterSrc = video.coverUrl || defaultCoverUrl;

    const article = document.createElement("article");
    article.className =
        "video-card song-card group relative bg-surface-container-low rounded-xl border border-white/5 hover:border-primary/45 transition-all flex flex-col";
    article.dataset.songId = video.id;
    article.dataset.title = (video.title || "").toLowerCase();
    article.dataset.artist = (video.artist || "").toLowerCase();
    article.dataset.tags = (video.tags || []).map((t) => t.toLowerCase()).join(",");

    const canWatch = Boolean(video.streamUrl) && video.status !== "processing" && video.status !== "failed";
    const durationText = Number.isFinite(video.duration) && video.duration > 0 ? formatTime(video.duration) : "—";
    const hasLufs = typeof video.lufs === "number" && Number.isFinite(video.lufs);
    const lufsBadgeHtml = hasLufs
        ? `<span class="px-2 py-0.5 rounded bg-black/75 backdrop-blur-sm border border-white/10 text-[10px] font-mono tabular-nums text-white/90">${video.lufs.toFixed(1)} LUFS</span>`
        : "";

    const tagsArray = Array.isArray(video.tags) ? video.tags : [];
    const tagsHtml = tagsArray
        .map(
            (tag) =>
                `<span class="px-1.5 py-0.5 bg-surface-container-highest text-primary text-[9px] uppercase tracking-wider font-bold rounded whitespace-nowrap">${escapeHtml(tag)}</span>`,
        )
        .join("");

    const artistEl = video.userId
        ? `<button type="button" data-artist-user-id="${video.userId}" data-card-artist class="text-xs text-on-surface-variant hover:text-primary transition-colors text-left cursor-pointer underline-offset-4 hover:underline truncate">${escapeHtml(video.artist)}</button>`
        : `<span data-card-artist class="text-xs text-on-surface-variant truncate">${escapeHtml(video.artist)}</span>`;

    const posterOverlay = canWatch
        ? `<div class="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent flex items-center justify-center opacity-90 group-hover:opacity-100 transition-opacity">
             <span class="w-12 h-12 rounded-full bg-black/70 border border-white/25 group-hover:bg-primary group-hover:border-primary group-hover:text-black text-white flex items-center justify-center transition-all group-hover:scale-105 shadow-xl">
               <span class="material-symbols-outlined text-2xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
             </span>
           </div>`
        : video.status === "processing"
          ? `<div class="absolute inset-0 bg-black/75 flex flex-col items-center justify-center gap-2 text-xs text-white/80">
               <span class="material-symbols-outlined text-2xl text-primary animate-spin">progress_activity</span>
               <span>Transcoding 1080p MP4…</span>
             </div>`
          : `<div class="absolute inset-0 bg-red-950/80 flex flex-col items-center justify-center gap-1.5 p-4 text-center text-xs text-red-200">
               <span class="material-symbols-outlined text-2xl text-red-400">error</span>
               <span class="line-clamp-2">${escapeHtml(video.errorMessage || "Video processing failed.")}</span>
             </div>`;

    const posterInner = `
        <img data-card-cover src="${escapeHtml(posterSrc)}" alt="${escapeHtml(video.title)} poster"
            class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
            onerror="this.src='${escapeHtml(defaultCoverUrl)}'" />
        ${posterOverlay}
        <div class="absolute bottom-2.5 left-2.5 flex items-center gap-1.5">${lufsBadgeHtml}</div>
        <div class="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded bg-black/80 text-[11px] font-mono tabular-nums text-white">${durationText}</div>
    `;

    const mediaBlock = canWatch
        ? `<button type="button" data-open-video="${video.id}" aria-label="Watch ${escapeHtml(video.title)}"
               class="block relative w-full aspect-video overflow-hidden rounded-t-xl bg-surface-container-highest cursor-pointer text-left">
               ${posterInner}
           </button>`
        : `<div class="relative w-full aspect-video overflow-hidden rounded-t-xl bg-surface-container-highest">${posterInner}</div>`;

    const titleInner = `<h2 data-card-title title="${escapeHtml(video.title)}" class="font-headline text-base font-bold tracking-tight leading-snug text-white group-hover:text-primary transition-colors line-clamp-1 min-w-0">${escapeHtml(video.title)}</h2>`;
    const titleEl = canWatch
        ? `<button type="button" data-open-video="${video.id}" class="text-left min-w-0 flex-1 cursor-pointer">${titleInner}</button>`
        : `<div class="min-w-0 flex-1">${titleInner}</div>`;

    const reviewBanner =
        showStatus && video.status === "rejected" && video.reviewNote
            ? `<div class="mt-2 p-2.5 rounded-md bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200">
                 <strong class="uppercase tracking-wider">Instructor Note:</strong> ${escapeHtml(video.reviewNote)}
               </div>`
            : "";

    const adminMetaLine = showAdminMeta
        ? `<div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 text-[11px] text-white/50">
             ${video.uploaderEmail ? `<span class="truncate"><span class="text-white/30">Email:</span> ${escapeHtml(video.uploaderEmail)}</span>` : ""}
             <span><span class="text-white/30">Source:</span> ${video.sourceType === "gdrive" ? "Google Drive" : "Direct Upload"}</span>
           </div>`
        : "";

    article.innerHTML = `
        ${quickEditHtml}
        ${mediaBlock}
        <div class="p-3.5 sm:p-4 flex flex-col gap-2 flex-1">
            <div class="flex items-start justify-between gap-2 min-w-0">
                ${titleEl}
                ${showStatus ? renderStatusBadge(video) : ""}
            </div>
            <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                ${artistEl}
                <span data-card-year-sep class="text-white/25 text-xs${video.year ? "" : " hidden"}">·</span>
                <span data-card-year class="text-white/50 text-[11px] font-mono tabular-nums${video.year ? "" : " hidden"}">${video.year ? escapeHtml(String(video.year)) : ""}</span>
            </div>
            ${adminMetaLine}
            <p data-card-description title="${escapeHtml(video.description || "")}" class="text-xs text-on-surface-variant/85 line-clamp-2${video.description ? "" : " hidden"}">${video.description ? escapeHtml(video.description) : ""}</p>
            <div data-card-tags class="video-card-tags mt-auto pt-1${tagsArray.length > 0 ? "" : " hidden"}">${tagsHtml}</div>
            ${reviewBanner}
            ${actionsHtml ? `<div class="flex items-center gap-2 flex-wrap mt-2 pt-2.5 border-t border-white/5">${actionsHtml}</div>` : ""}
        </div>
    `;

    container.appendChild(article);
    return article;
}

export function escapeHtml(str) {
    const div = document.createElement("div");
    div.appendChild(document.createTextNode(str ?? ""));
    return div.innerHTML;
}
