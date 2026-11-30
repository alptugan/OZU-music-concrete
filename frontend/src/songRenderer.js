import { apiGet } from "./api.js";
import { computeLufsAdjustment } from "./loudness.js";
import { formatTime } from "./player.js";

const DEFAULT_COVER = "covers/cover-default.png";

/**
 * Fetch approved public tracks from the backend API.
 */
export async function fetchPublicTracks(params = {}) {
    const qs = new URLSearchParams();
    if (params.userId) qs.set("userId", String(params.userId));
    if (params.tag) qs.set("tag", params.tag);
    if (params.q) qs.set("q", params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await apiGet(`/api/tracks${suffix}`);
    return data.tracks || [];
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
 * Render tag filter buttons in the sidebar.
 */
export function renderTagFilters(tags, container, onTagClick) {
    container.innerHTML = "";
    tags.forEach((tag) => {
        const btn = document.createElement("button");
        btn.className =
            "tag-btn px-4 py-2 bg-white/5 hover:bg-white/10 text-white/70 text-xs font-bold rounded-md transition-all border border-white/10 uppercase tracking-wider cursor-pointer";
        btn.textContent = tag;
        btn.dataset.tag = tag;
        btn.addEventListener("click", () => {
            btn.classList.toggle("active");
            onTagClick(tag, btn.classList.contains("active"));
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
        idPrefix = "",
    } = options;

    const base = import.meta.env.BASE_URL || "/";
    const defaultCoverUrl = `${base}${DEFAULT_COVER}`;
    const coverSrc = song.coverUrl || defaultCoverUrl;

    const article = document.createElement("article");
    article.className =
        "song-card group relative flex flex-col md:flex-row gap-5 bg-surface-container-low p-5 rounded-lg border border-white/5";
    article.dataset.songId = song.id;
    article.dataset.title = (song.title || "").toLowerCase();
    article.dataset.artist = (song.artist || "").toLowerCase();
    article.dataset.tags = (song.tags || []).map((t) => t.toLowerCase()).join(",");

    const tagsHtml = (song.tags || [])
        .map(
            (tag) =>
                `<span class="px-2.5 py-1 bg-surface-container-highest text-primary text-[10px] uppercase tracking-widest font-bold rounded">${escapeHtml(tag)}</span>`,
        )
        .join("");

    const artistEl = song.userId
        ? `<button type="button" data-artist-user-id="${song.userId}" class="text-sm text-on-surface-variant hover:text-primary transition-colors text-left cursor-pointer underline-offset-4 hover:underline">${escapeHtml(song.artist)}</button>`
        : `<p class="text-sm text-on-surface-variant">${escapeHtml(song.artist)}</p>`;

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
        ? `<span class="material-symbols-outlined text-[14px] leading-none text-amber-400" aria-label="Loudness outside target range">warning</span>`
        : "";
    const lufsBadgeHtml = hasLufs
        ? `<span title="${escapeHtml(lufsParts.join(" · "))}" class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container-highest border ${
              lufsOutOfRange || isHotPeak ? "border-amber-500/40 text-amber-300" : "border-white/10 text-white/70"
          } text-[11px] font-mono">${warnIconHtml}<span>${song.lufs.toFixed(1)} LUFS</span></span>`
        : "";

    const waveformSection = canPlay
        ? `
        <div id="${idPrefix}waveform-${song.id}" class="waveform-container">
          <div class="hover-overlay"></div>
        </div>
        <div id="${idPrefix}spectrogram-wrapper-${song.id}" class="spectrogram-wrapper">
          <div id="${idPrefix}spectrogram-${song.id}" class="spectrogram-container"></div>
        </div>
        <div id="${idPrefix}error-${song.id}" class="hidden text-red-400 text-xs mt-2 px-1"></div>
      `
        : song.status === "processing"
          ? `<div class="mt-4 p-4 rounded-md bg-surface-container border border-white/5 flex items-center gap-3 text-sm text-on-surface-variant">
               <span class="material-symbols-outlined text-primary animate-spin">progress_activity</span>
               <span>Transcoding audio stream &amp; generating waveform peaks…</span>
             </div>`
          : `<div class="mt-4 p-4 rounded-md bg-red-500/10 border border-red-500/20 text-sm text-red-300">
               ${escapeHtml(song.errorMessage || "Audio processing failed.")}
             </div>`;

    const reviewBanner =
        showStatus && song.status === "rejected" && song.reviewNote
            ? `<div class="mt-3 p-3 rounded-md bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200">
                 <strong class="uppercase tracking-wider">Instructor Note:</strong> ${escapeHtml(song.reviewNote)}
               </div>`
            : "";

    const adminMetaLine = showAdminMeta
        ? `<div class="flex flex-wrap items-center gap-3 mt-1.5 text-xs text-white/50">
             ${song.uploaderEmail ? `<span><span class="text-white/30">Email:</span> ${escapeHtml(song.uploaderEmail)}</span>` : ""}
             <span><span class="text-white/30">Source:</span> ${song.sourceType === "gdrive" ? "Google Drive Import" : "Direct Upload"}</span>
           </div>`
        : "";

    article.innerHTML = `
    <!-- Cover Image -->
    <div class="flex flex-col items-start w-full md:w-36 flex-shrink-0">
      <div class="relative w-full h-36 overflow-hidden rounded-md bg-surface-container-highest">
        <img
          data-card-cover
          src="${escapeHtml(coverSrc)}"
          alt="${escapeHtml(song.title)} cover"
          class="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110"
          onerror="this.src='${escapeHtml(defaultCoverUrl)}'"
        />
      </div>
      <span data-card-year class="px-2 py-1 bg-surface-container-highest text-white/40 text-xs font-mono rounded mt-2${song.year ? "" : " hidden"}">${song.year ? escapeHtml(String(song.year)) : ""}</span>
    </div>

    <!-- Song Content -->
    <div class="flex-grow flex flex-col justify-between min-w-0">
      <div>
        <div class="flex flex-col sm:flex-row justify-between items-start gap-2 mb-1">
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <h2 data-card-title class="font-headline text-xl font-bold tracking-tight text-white truncate">${escapeHtml(song.title)}</h2>
              ${showStatus ? renderStatusBadge(song) : ""}
            </div>
            ${artistEl}
            ${adminMetaLine}
          </div>
          <div data-card-tags class="flex gap-2 flex-shrink-0 flex-wrap">
            ${tagsHtml}
          </div>
        </div>

        <p data-card-description class="text-xs text-on-surface-variant/90 mt-1.5 line-clamp-2${song.description ? "" : " hidden"}">${song.description ? escapeHtml(song.description) : ""}</p>

        ${waveformSection}
        ${reviewBanner}
      </div>

      <!-- Controls -->
      <div class="flex flex-wrap items-center justify-between gap-3 mt-3">
        <div class="flex items-center gap-4">
          ${
              canPlay
                  ? `
            <button data-play-id="${song.id}"
              class="w-11 h-11 rounded-full bg-surface-container-highest border border-white/10 flex items-center justify-center text-white hover:bg-primary hover:border-primary transition-all active:scale-95 cursor-pointer"
              aria-label="Play ${escapeHtml(song.title)}">
              <span class="material-symbols-outlined text-2xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
            </button>
            <button data-toggle-id="${song.id}"
              class="view-toggle-btn flex items-center gap-2 text-on-surface-variant hover:text-white transition-colors cursor-pointer"
              aria-label="Toggle spectrogram view">
              <span class="material-symbols-outlined text-lg">equalizer</span>
              <span class="view-label text-[10px] uppercase font-bold tracking-wider">Spectrogram</span>
            </button>
            <div data-spec-scale-group="${song.id}"
              class="hidden inline-flex items-center rounded bg-surface-container-highest border border-white/10 p-0.5 text-[10px] font-bold uppercase tracking-wider">
              <button type="button" data-spec-scale="logarithmic" data-song-id="${song.id}"
                class="px-2 py-0.5 rounded bg-primary text-black cursor-pointer transition-colors">Log</button>
              <button type="button" data-spec-scale="linear" data-song-id="${song.id}"
                class="px-2 py-0.5 rounded text-white/60 hover:text-white cursor-pointer transition-colors">Linear</button>
            </div>
            <button type="button" data-lufs-toggle="${song.id}" aria-pressed="true"
              title="Loudness normalization ON (-14.0 LUFS target, ${escapeHtml(initialLufsAdj.label)}). Click to bypass."
              class="lufs-toggle-btn active flex items-center gap-1.5 text-on-surface-variant hover:text-white transition-colors cursor-pointer"
              aria-label="Toggle LUFS loudness adjustment">
              <span class="material-symbols-outlined text-lg">tune</span>
              <span class="lufs-label text-[10px] uppercase font-bold tracking-wider">LUFS</span>
              <span class="lufs-gain-readout text-[10px] font-mono opacity-85">${escapeHtml(initialLufsAdj.label)}</span>
            </button>
          `
                  : ""
          }
          ${actionsHtml ? `<div class="flex items-center gap-2 flex-wrap">${actionsHtml}</div>` : ""}
        </div>
        ${
            canPlay
                ? `
          <div class="flex items-center gap-3 text-on-surface-variant">
            ${lufsBadgeHtml}
            <span id="${idPrefix}time-${song.id}" class="text-xs font-mono">0:00</span>
            <span class="text-xs text-white/20">/</span>
            <span id="${idPrefix}duration-${song.id}" class="text-xs font-mono">${durationText}</span>
          </div>
        `
                : ""
        }
      </div>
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
    if (titleEl) titleEl.textContent = song.title || "";

    const coverEl = card.querySelector("[data-card-cover]");
    if (coverEl) {
        coverEl.src = coverSrc;
        coverEl.alt = `${song.title || "Track"} cover`;
    }

    const yearEl = card.querySelector("[data-card-year]");
    if (yearEl) {
        if (song.year) {
            yearEl.textContent = String(song.year);
            yearEl.classList.remove("hidden");
        } else {
            yearEl.textContent = "";
            yearEl.classList.add("hidden");
        }
    }

    const tagsEl = card.querySelector("[data-card-tags]");
    if (tagsEl) {
        tagsEl.innerHTML = (song.tags || [])
            .map(
                (tag) =>
                    `<span class="px-2.5 py-1 bg-surface-container-highest text-primary text-[10px] uppercase tracking-widest font-bold rounded">${escapeHtml(tag)}</span>`,
            )
            .join("");
    }

    const descEl = card.querySelector("[data-card-description]");
    if (descEl) {
        if (song.description) {
            descEl.textContent = song.description;
            descEl.classList.remove("hidden");
        } else {
            descEl.textContent = "";
            descEl.classList.add("hidden");
        }
    }

    const playBtn = card.querySelector("[data-play-id]");
    if (playBtn) {
        playBtn.setAttribute("aria-label", `Play ${song.title || "track"}`);
    }
}

export function escapeHtml(str) {
    const div = document.createElement("div");
    div.appendChild(document.createTextNode(str ?? ""));
    return div.innerHTML;
}
