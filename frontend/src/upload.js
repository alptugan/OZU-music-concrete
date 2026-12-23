import { apiDelete, apiGet, apiPatch, apiPost, apiUploadWithProgress } from "./api.js";
import { showToast } from "./auth.js";
import { measureBlobLoudness } from "./loudness.js";
import { generatePseudoTitle } from "./pseudoTitle.js";
import { attachTagAutocomplete } from "./tagAutocomplete.js";

const DEFAULT_AUDIO_TAGS = [
    "Music Concrete",
    "Soundscape",
    "Field Recording",
    "Acousmatic",
    "Social",
    "Political",
    "Environmental",
];

const VIDEO_FIRST_TAGS = ["Cartoon", "Sci-Fi", "Documentary", "Voice-Over", "Foley", "Animation"];
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;

const DAVINCI_TUTORIAL_URL = "https://www.youtube.com/watch?v=HSWdMz3Iwpc";

/**
 * Measure integrated loudness (LUFS) in-browser using @audio/loudness (ITU-R BS.1770-4).
 */
async function measureFileLufsClient(file) {
    const maxClientBytes = 60 * 1024 * 1024;
    if (!file || file.size > maxClientBytes) return null;
    const { lufsIntegrated } = await measureBlobLoudness(file);
    return lufsIntegrated;
}

export function initUploadModal({ getUser, onTrackSaved }) {
    const dialog = document.getElementById("upload-dialog");
    const form = document.getElementById("upload-form");
    const headerEl = document.getElementById("upload-dialog-header");
    const formFieldsWrap = document.getElementById("upload-form-fields");
    const formErrorEl = document.getElementById("upload-form-error");
    const formErrorTextEl = document.getElementById("upload-form-error-text");
    const heading = document.getElementById("upload-dialog-title");
    const cancelBtn = document.getElementById("upload-cancel-btn");
    const submitBtn = document.getElementById("upload-submit-btn");

    const mediaTabs = document.getElementById("upload-media-tabs");
    const tabMediaAudioBtn = document.getElementById("tab-media-audio");
    const tabMediaVideoBtn = document.getElementById("tab-media-video");
    const mediaLabel = document.getElementById("track-media-label");
    const mediaHint = document.getElementById("track-media-hint");
    const gdriveHint = document.getElementById("track-gdrive-hint");

    const sourceTabs = document.getElementById("upload-source-tabs");
    const tabFileBtn = document.getElementById("tab-source-file");
    const tabGdriveBtn = document.getElementById("tab-source-gdrive");
    const filePanel = document.getElementById("source-file-panel");
    const gdrivePanel = document.getElementById("source-gdrive-panel");

    const audioInput = document.getElementById("track-audio-input");
    const lufsPreviewEl = document.getElementById("upload-lufs-preview");
    const gdriveInput = document.getElementById("track-gdrive-input");
    const titleInput = document.getElementById("track-title-input");
    const artistWrap = document.getElementById("admin-artist-wrap");
    const artistInput = document.getElementById("track-artist-input");
    const artistHintEl = document.getElementById("track-artist-hint");
    const pseudoTitleBtn = document.getElementById("track-pseudo-title-btn");
    const yearInput = document.getElementById("track-year-input");
    const tagsInput = document.getElementById("track-tags-input");
    const suggestedTagsEl = document.getElementById("suggested-tags");
    const descInput = document.getElementById("track-desc-input");
    const coverInput = document.getElementById("track-cover-input");
    const adminPublishWrap = document.getElementById("admin-publish-wrap");
    const adminPublishCheckbox = document.getElementById("track-publish-immediately");
    const adminFeaturedWrap = document.getElementById("admin-featured-wrap");
    const adminFeaturedCheckbox = document.getElementById("track-featured-checkbox");
    const adminFeaturedHint = document.getElementById("admin-featured-hint");

    const progressWrap = document.getElementById("upload-progress-wrap");
    const progressBar = document.getElementById("upload-progress-bar");
    const progressText = document.getElementById("upload-progress-text");
    const progressPct = document.getElementById("upload-progress-pct");
    const progressIcon = document.getElementById("upload-progress-icon");
    const formFooter = document.getElementById("upload-form-footer");

    const lufsGatePanel = document.getElementById("upload-lufs-gate");

    let mode = "create"; // "create" | "edit"
    let mediaType = "audio"; // "audio" | "video"
    let editingTrackId = null;
    let editingTrackMeta = null;
    let sourceType = "file"; // "file" | "gdrive"
    let measuredClientLufs = null;
    let availableTags = [...DEFAULT_AUDIO_TAGS, ...VIDEO_FIRST_TAGS];
    let adminUsers = [];
    let selectedArtistUserId = null;
    let pendingConfirmTrackId = null;
    let isSubmitting = false;

    function setUploadingState(active) {
        isSubmitting = Boolean(active);
        if (active) {
            dialog?.classList.add("is-uploading", "max-w-md");
            dialog?.classList.remove("max-w-xl");
            dialog?.setAttribute("aria-busy", "true");
            headerEl?.classList.add("hidden");
            formFieldsWrap?.classList.add("hidden");
            formFooter?.classList.add("hidden");
            lufsGatePanel?.classList.add("hidden");
            progressWrap?.classList.remove("hidden");
            if (progressIcon) {
                progressIcon.textContent = mediaType === "video" ? "movie" : "graphic_eq";
            }
        } else {
            dialog?.classList.remove("is-uploading", "max-w-md");
            dialog?.classList.add("max-w-xl");
            dialog?.removeAttribute("aria-busy");
            headerEl?.classList.remove("hidden");
            progressWrap?.classList.add("hidden");
            if (progressBar) {
                progressBar.style.width = "0%";
                progressBar.classList.remove("is-indeterminate");
            }
            if (progressPct) progressPct.textContent = "0%";
        }
    }

    function getOrderedSuggestedTags() {
        const seen = new Set();
        const combined = [...availableTags];
        if (mediaType === "video") {
            const videoLower = new Map(VIDEO_FIRST_TAGS.map((t, idx) => [t.toLowerCase(), idx]));
            combined.sort((a, b) => {
                const ia = videoLower.has(a.toLowerCase()) ? videoLower.get(a.toLowerCase()) : 999;
                const ib = videoLower.has(b.toLowerCase()) ? videoLower.get(b.toLowerCase()) : 999;
                if (ia !== ib) return ia - ib;
                return a.localeCompare(b);
            });
        }
        return combined.filter((t) => {
            const key = String(t || "").trim().toLowerCase();
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    async function refreshAvailableTags() {
        try {
            const data = await apiGet("/api/tags");
            if (Array.isArray(data.tags) && data.tags.length > 0) {
                availableTags = data.tags;
            }
        } catch {
            // keep defaults
        }
        renderSuggestedTagButtons();
    }

    function updateArtistHint() {
        if (!artistHintEl) return;
        const val = String(artistInput?.value || "").trim();
        if (!val) {
            if (mode === "edit" && editingTrackMeta?.artist) {
                artistHintEl.textContent = `Leave blank to keep "${editingTrackMeta.artist}".`;
            } else {
                const adminName = getUser?.()?.name || "your account";
                artistHintEl.textContent = `Leave blank to publish under your own name (${adminName}).`;
            }
            return;
        }

        const matchedUser =
            (selectedArtistUserId ? adminUsers.find((u) => u.id === selectedArtistUserId) : null) ||
            adminUsers.find((u) => String(u.name || "").trim().toLowerCase() === val.toLowerCase()) ||
            null;

        if (matchedUser) {
            const emailLabel = matchedUser.email ? ` (${matchedUser.email})` : "";
            artistHintEl.textContent = `Assigned to existing user: ${matchedUser.name}${emailLabel}`;
        } else {
            artistHintEl.textContent = `Creates a student profile for "${val}" (auto-links when they sign in with OZU Google).`;
        }
    }

    async function refreshAdminUsers() {
        if (getUser?.()?.role !== "admin") return;
        try {
            const data = await apiGet("/api/admin/users");
            if (Array.isArray(data.users)) {
                adminUsers = data.users;
            }
        } catch {
            // keep existing cached users
        }
        updateArtistHint();
    }

    function initArtistAutocomplete() {
        if (!artistInput || !artistInput.parentElement) return;
        artistInput.setAttribute("role", "combobox");
        artistInput.setAttribute("aria-autocomplete", "list");
        artistInput.setAttribute("aria-expanded", "false");

        const dropdown = document.createElement("div");
        dropdown.className =
            "artist-autocomplete-dropdown hidden absolute left-0 right-0 top-full mt-1 z-50 max-h-52 overflow-y-auto rounded-lg bg-surface-container-highest border border-white/15 shadow-2xl py-1";
        dropdown.setAttribute("role", "listbox");
        artistInput.parentElement.appendChild(dropdown);

        let isOpen = false;
        let currentMatches = [];
        let activeIndex = -1;

        function close() {
            isOpen = false;
            activeIndex = -1;
            currentMatches = [];
            dropdown.innerHTML = "";
            dropdown.classList.add("hidden");
            artistInput.setAttribute("aria-expanded", "false");
        }

        function updateHighlight() {
            const items = dropdown.querySelectorAll("[data-artist-option]");
            items.forEach((btn, idx) => {
                const active = idx === activeIndex;
                btn.classList.toggle("bg-primary/20", active);
                btn.classList.toggle("text-primary", active);
                btn.classList.toggle("text-white/85", !active);
                btn.setAttribute("aria-selected", String(active));
                if (active && typeof btn.scrollIntoView === "function") {
                    btn.scrollIntoView({ block: "nearest" });
                }
            });
        }

        function selectUser(user) {
            artistInput.value = user.name || "";
            selectedArtistUserId = user.id;
            close();
            updateArtistHint();
        }

        function refresh() {
            if (getUser?.()?.role !== "admin") {
                close();
                return;
            }
            const q = String(artistInput.value || "").trim().toLowerCase();
            const scored = (adminUsers || [])
                .filter((u) => {
                    if (!q) return true;
                    return (
                        String(u.name || "").toLowerCase().includes(q) ||
                        String(u.email || "").toLowerCase().includes(q)
                    );
                })
                .sort((a, b) => {
                    const aStart = q && String(a.name || "").toLowerCase().startsWith(q) ? 0 : 1;
                    const bStart = q && String(b.name || "").toLowerCase().startsWith(q) ? 0 : 1;
                    if (aStart !== bStart) return aStart - bStart;
                    return String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" });
                });

            currentMatches = scored.slice(0, 10);
            if (currentMatches.length === 0) {
                close();
                return;
            }

            isOpen = true;
            activeIndex = 0;
            dropdown.innerHTML = "";
            currentMatches.forEach((u, idx) => {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.dataset.artistOption = String(u.id);
                btn.setAttribute("role", "option");
                btn.className =
                    "w-full text-left px-3.5 py-2 text-xs hover:bg-primary/15 hover:text-primary transition-colors cursor-pointer flex items-center justify-between gap-3";

                const leftWrap = document.createElement("span");
                leftWrap.className = "min-w-0 flex flex-col";

                const nameSpan = document.createElement("span");
                nameSpan.className = "font-bold text-white truncate";
                nameSpan.textContent = u.name || "";

                const emailSpan = document.createElement("span");
                emailSpan.className = "text-[10px] text-white/45 truncate";
                emailSpan.textContent = u.email || "";

                leftWrap.append(nameSpan, emailSpan);

                const badgeSpan = document.createElement("span");
                badgeSpan.className =
                    "px-1.5 py-0.5 rounded bg-white/10 text-[9px] font-bold uppercase tracking-wider text-white/65 flex-shrink-0";
                badgeSpan.textContent = u.role === "admin" ? "Admin" : u.isImported ? "Imported" : "Student";

                btn.append(leftWrap, badgeSpan);
                btn.addEventListener("mousedown", (e) => {
                    e.preventDefault();
                    selectUser(u);
                });
                btn.addEventListener("mouseenter", () => {
                    activeIndex = idx;
                    updateHighlight();
                });
                dropdown.appendChild(btn);
            });

            dropdown.classList.remove("hidden");
            artistInput.setAttribute("aria-expanded", "true");
            updateHighlight();
        }

        artistInput.addEventListener("focus", refresh);
        artistInput.addEventListener("input", () => {
            const valLower = String(artistInput.value || "").trim().toLowerCase();
            const exact = adminUsers.filter((u) => String(u.name || "").trim().toLowerCase() === valLower);
            selectedArtistUserId = exact.length === 1 ? exact[0].id : null;
            updateArtistHint();
            refresh();
        });
        artistInput.addEventListener("blur", () => {
            setTimeout(() => close(), 120);
        });
        artistInput.addEventListener("keydown", (e) => {
            if (!isOpen || currentMatches.length === 0) {
                if (e.key === "ArrowDown") {
                    refresh();
                }
                return;
            }
            if (e.key === "ArrowDown") {
                e.preventDefault();
                activeIndex = (activeIndex + 1) % currentMatches.length;
                updateHighlight();
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                activeIndex = (activeIndex - 1 + currentMatches.length) % currentMatches.length;
                updateHighlight();
            } else if (e.key === "Enter" || e.key === "Tab") {
                if (activeIndex >= 0 && activeIndex < currentMatches.length) {
                    e.preventDefault();
                    selectUser(currentMatches[activeIndex]);
                }
            } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                close();
            }
        });
    }

    function clearFormError() {
        formErrorEl?.classList.add("hidden");
        if (formErrorTextEl) formErrorTextEl.textContent = "";
    }

    function showFormError(message) {
        if (formErrorTextEl) formErrorTextEl.textContent = message;
        formErrorEl?.classList.remove("hidden");
        formErrorEl?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    }

    async function cleanupUnconfirmedIfNeeded() {
        const id = pendingConfirmTrackId;
        if (!id) return;
        pendingConfirmTrackId = null;
        try {
            await apiDelete(`/api/tracks/${id}`);
        } catch {
            // ignore cleanup errors
        }
    }

    audioInput?.addEventListener("change", async () => {
        clearFormError();
        measuredClientLufs = null;
        const file = audioInput.files?.[0];
        if (!file || !lufsPreviewEl) {
            lufsPreviewEl?.classList.add("hidden");
            return;
        }
        if (mediaType === "video") {
            lufsPreviewEl.classList.remove("hidden");
            if (file.size > MAX_UPLOAD_BYTES) {
                lufsPreviewEl.textContent =
                    "File is over 250 MB — maximum upload size is 250 MB (file upload or Google Drive link).";
            } else {
                lufsPreviewEl.textContent =
                    "Server will transcode to MP4 (original resolution, capped at 1080p), extract poster thumbnail, and measure loudness (LUFS).";
            }
            return;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
            lufsPreviewEl.classList.remove("hidden");
            lufsPreviewEl.textContent =
                "File is over 250 MB — maximum upload size is 250 MB (file upload or Google Drive link).";
            return;
        }
        lufsPreviewEl.classList.remove("hidden");
        lufsPreviewEl.textContent = "Measuring loudness (LUFS)…";
        try {
            const lufs = await measureFileLufsClient(file);
            if (audioInput.files?.[0] !== file) return;
            if (lufs !== null) {
                measuredClientLufs = lufs;
                lufsPreviewEl.textContent = `Estimated loudness: ${lufs.toFixed(1)} LUFS (target -16.0 to -13.5 LUFS)`;
            } else {
                lufsPreviewEl.textContent = "Server will measure EBU R128 loudness after upload.";
            }
        } catch {
            if (audioInput.files?.[0] !== file) return;
            lufsPreviewEl.textContent = "Server will measure EBU R128 loudness after upload.";
        }
    });

    function setMediaType(next, { updateDefaultTags = false } = {}) {
        clearFormError();
        mediaType = next === "video" ? "video" : "audio";
        const isVideo = mediaType === "video";
        tabMediaAudioBtn?.classList.toggle("active", !isVideo);
        tabMediaVideoBtn?.classList.toggle("active", isVideo);

        if (mode === "create" && heading) {
            heading.textContent = isVideo ? "Submit Sound-for-Picture Video" : "Submit Audio Track";
        }
        if (mode === "create" && submitBtn) {
            submitBtn.textContent = isVideo ? "Submit Video" : "Submit Track";
        }
        if (tabFileBtn) {
            tabFileBtn.textContent = isVideo ? "Upload Video File" : "Upload Audio File";
        }
        if (mediaLabel) {
            mediaLabel.textContent = isVideo
                ? "Video File (MP4, MOV, M4V, MKV, WebM — max 250 MB)"
                : "Audio File (WAV, MP3, FLAC, OGG, M4A — max 250 MB)";
        }
        if (audioInput) {
            audioInput.value = "";
            audioInput.accept = isVideo
                ? "video/*,.mp4,.mov,.m4v,.mkv,.webm"
                : "audio/*,.wav,.mp3,.flac,.ogg,.m4a,.aac,.aiff";
        }
        if (mediaHint) {
            if (isVideo) {
                mediaHint.textContent = "Maximum file size is 250 MB for both direct uploads and Google Drive links. Poster image is optional (auto-extracted from video if omitted).";
                mediaHint.classList.remove("hidden");
            } else {
                mediaHint.textContent = "";
                mediaHint.classList.add("hidden");
            }
        }
        if (gdriveHint) {
            gdriveHint.textContent = isVideo
                ? "Set sharing to \"Anyone with the link\" (max 250 MB). Server transcodes to MP4 (up to 1080p, no upscaling) and extracts a poster."
                : "Set sharing to \"Anyone with the link\" (max 250 MB) so the server can archive a copy into RustFS.";
        }
        lufsPreviewEl?.classList.add("hidden");
        measuredClientLufs = null;

        if (updateDefaultTags && tagsInput) {
            tagsInput.value = isVideo ? "Foley, Sci-Fi" : "Music Concrete, Soundscape";
        }
        renderSuggestedTagButtons();
    }

    function setSourceType(next) {
        clearFormError();
        sourceType = next;
        const isFile = next === "file";
        filePanel?.classList.toggle("hidden", !isFile);
        gdrivePanel?.classList.toggle("hidden", isFile);
        tabFileBtn?.classList.toggle("active", isFile);
        tabGdriveBtn?.classList.toggle("active", !isFile);
    }

    function renderSuggestedTagButtons() {
        if (!suggestedTagsEl) return;
        suggestedTagsEl.innerHTML = "";
        const currentTags = new Set(
            tagsInput.value
                .split(",")
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean),
        );

        getOrderedSuggestedTags().forEach((tag) => {
            const btn = document.createElement("button");
            btn.type = "button";
            const isActive = currentTags.has(tag.toLowerCase());
            btn.className = `px-2.5 py-1 rounded text-[11px] font-bold uppercase tracking-wider border transition-colors cursor-pointer ${
                isActive
                    ? "bg-primary/20 text-primary border-primary/40"
                    : "bg-white/5 text-white/60 border-white/10 hover:bg-white/10"
            }`;
            btn.textContent = tag;
            btn.addEventListener("click", () => {
                const list = tagsInput.value
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean);
                const idx = list.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
                if (idx >= 0) {
                    list.splice(idx, 1);
                } else {
                    list.push(tag);
                }
                tagsInput.value = list.join(", ");
                renderSuggestedTagButtons();
            });
            suggestedTagsEl.appendChild(btn);
        });
    }

    function showFormView() {
        formFieldsWrap?.classList.remove("hidden");
        formFooter?.classList.remove("hidden");
        lufsGatePanel?.classList.add("hidden");
        if (lufsGatePanel) lufsGatePanel.innerHTML = "";
    }

    function showLufsGateError(lufsValue) {
        formFieldsWrap?.classList.add("hidden");
        formFooter?.classList.add("hidden");
        progressWrap?.classList.add("hidden");
        lufsGatePanel?.classList.remove("hidden");
        if (!lufsGatePanel) return;

        lufsGatePanel.innerHTML = `
            <div class="p-4 rounded-lg bg-red-500/10 border border-red-500/30 flex flex-col gap-3">
                <div class="flex items-start gap-3">
                    <span class="material-symbols-outlined text-red-400 text-2xl flex-shrink-0">error</span>
                    <div>
                        <h3 class="font-headline font-bold text-red-200 uppercase text-sm">Track Rejected: Loudness Too Low (${lufsValue.toFixed(1)} LUFS)</h3>
                        <p class="text-xs text-red-100/80 mt-1 leading-relaxed">
                            Your track measured <strong>${lufsValue.toFixed(1)} LUFS</strong>, which is below the minimum <strong>-18.0 LUFS</strong> threshold. The upload was cancelled and was not saved.
                        </p>
                        <p class="text-xs text-red-100/80 mt-2 leading-relaxed">
                            Please adjust your overall soundtrack mix amplitudes so the integrated loudness is between <strong>-16.0 and -13.5 dB (LUFS)</strong> before uploading again.
                        </p>
                    </div>
                </div>
                <a href="${DAVINCI_TUTORIAL_URL}" target="_blank" rel="noopener noreferrer"
                    class="inline-flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-md bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-bold text-white transition-colors">
                    <span>Tutorial: How to Normalize Audio in DaVinci Resolve for YouTube</span>
                    <span class="material-symbols-outlined text-base">open_in_new</span>
                </a>
                <div class="flex justify-end gap-3 pt-2">
                    <button id="lufs-retry-btn" type="button" class="px-4 py-2 rounded-md bg-primary text-black text-xs font-bold uppercase tracking-wider cursor-pointer">Try Another File</button>
                    <button id="lufs-close-btn" type="button" class="px-4 py-2 rounded-md bg-white/5 hover:bg-white/10 text-xs font-bold uppercase tracking-wider cursor-pointer">Close</button>
                </div>
            </div>
        `;

        document.getElementById("lufs-retry-btn")?.addEventListener("click", () => {
            showFormView();
            if (audioInput) audioInput.value = "";
            if (lufsPreviewEl) lufsPreviewEl.classList.add("hidden");
        });
        document.getElementById("lufs-close-btn")?.addEventListener("click", () => {
            dialog?.close();
        });
    }

    function showLufsGateConfirm(track) {
        pendingConfirmTrackId = track.id;
        formFieldsWrap?.classList.add("hidden");
        formFooter?.classList.add("hidden");
        progressWrap?.classList.add("hidden");
        lufsGatePanel?.classList.remove("hidden");
        if (!lufsGatePanel) return;

        const lufsValue = typeof track.lufs === "number" ? track.lufs.toFixed(1) : "n/a";
        lufsGatePanel.innerHTML = `
            <div class="p-4 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-col gap-3">
                <div class="flex items-start gap-3">
                    <span class="material-symbols-outlined text-amber-400 text-2xl flex-shrink-0">warning</span>
                    <div>
                        <h3 class="font-headline font-bold text-amber-200 uppercase text-sm">Loudness Below Target (${lufsValue} LUFS)</h3>
                        <p class="text-xs text-amber-100/85 mt-1 leading-relaxed">
                            Your track measured <strong>${lufsValue} LUFS</strong>, which is below <strong>-14.0 LUFS</strong>. Please adjust your overall LUFS between <strong>-16.0 and -13.5 dB</strong> for consistent archive playback, or choose to upload as it is.
                        </p>
                    </div>
                </div>
                <a href="${DAVINCI_TUTORIAL_URL}" target="_blank" rel="noopener noreferrer"
                    class="inline-flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-md bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-bold text-white transition-colors">
                    <span>Tutorial: How to Normalize Audio in DaVinci Resolve for YouTube</span>
                    <span class="material-symbols-outlined text-base">open_in_new</span>
                </a>
                <div class="flex flex-wrap justify-end gap-2 pt-2">
                    <button id="lufs-cancel-delete-btn" type="button" class="px-3.5 py-2 rounded-md bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-red-200 text-xs font-bold uppercase tracking-wider cursor-pointer">Cancel &amp; Delete</button>
                    <button id="lufs-retry-delete-btn" type="button" class="px-3.5 py-2 rounded-md bg-white/10 hover:bg-white/15 text-xs font-bold uppercase tracking-wider cursor-pointer">Retry Upload</button>
                    <button id="lufs-confirm-btn" type="button" class="px-4 py-2 rounded-md bg-primary text-black text-xs font-bold uppercase tracking-wider hover:brightness-110 cursor-pointer">Upload As Is</button>
                </div>
            </div>
        `;

        document.getElementById("lufs-confirm-btn")?.addEventListener("click", async () => {
            const id = pendingConfirmTrackId;
            if (!id) return;
            try {
                const res = await apiPost(`/api/tracks/${id}/confirm-lufs`, {});
                pendingConfirmTrackId = null;
                dialog?.close();
                showToast(
                    res.track?.status === "approved"
                        ? "Track published."
                        : "Track submitted! It will go live after instructor approval.",
                    "success",
                );
                onTrackSaved?.(res.track);
            } catch (err) {
                showToast(err.message, "error");
            }
        });

        document.getElementById("lufs-retry-delete-btn")?.addEventListener("click", async () => {
            await cleanupUnconfirmedIfNeeded();
            showFormView();
            if (audioInput) audioInput.value = "";
            if (lufsPreviewEl) lufsPreviewEl.classList.add("hidden");
            showToast("Previous upload removed from server.", "info");
        });

        document.getElementById("lufs-cancel-delete-btn")?.addEventListener("click", async () => {
            await cleanupUnconfirmedIfNeeded();
            dialog?.close();
            showToast("Upload cancelled and deleted from server.", "info");
        });
    }

    async function pollProcessingStatus(trackId) {
        const deadline = Date.now() + 5 * 60 * 1000;
        while (Date.now() < deadline) {
            const statusRes = await apiGet(`/api/tracks/${trackId}/status`);
            if (statusRes.status === "rejected_too_quiet") {
                return statusRes;
            }
            if (statusRes.status === "awaiting_lufs_confirm") {
                return statusRes;
            }
            if (statusRes.status === "failed") {
                throw new Error(statusRes.track?.errorMessage || "Audio processing failed.");
            }
            if (statusRes.status !== "processing") {
                return statusRes;
            }
            await new Promise((r) => setTimeout(r, 500));
        }
        throw new Error("Audio processing timed out. Check My Tracks shortly.");
    }

    attachTagAutocomplete(tagsInput, {
        getTags: () => getOrderedSuggestedTags(),
        onChange: renderSuggestedTagButtons,
    });
    initArtistAutocomplete();
    tagsInput?.addEventListener("input", renderSuggestedTagButtons);
    titleInput?.addEventListener("input", clearFormError);
    gdriveInput?.addEventListener("input", clearFormError);
    tabMediaAudioBtn?.addEventListener("click", () => setMediaType("audio", { updateDefaultTags: true }));
    tabMediaVideoBtn?.addEventListener("click", () => setMediaType("video", { updateDefaultTags: true }));
    tabFileBtn?.addEventListener("click", () => setSourceType("file"));
    tabGdriveBtn?.addEventListener("click", () => setSourceType("gdrive"));

    pseudoTitleBtn?.addEventListener("click", () => {
        if (!titleInput) return;
        const tags = (tagsInput?.value || "")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        titleInput.value = generatePseudoTitle({
            tags,
            exclude: [titleInput.value.trim()],
        });
        titleInput.focus();
    });

    cancelBtn?.addEventListener("click", async () => {
        if (isSubmitting) return;
        await cleanupUnconfirmedIfNeeded();
        dialog?.close();
    });
    document.getElementById("upload-footer-cancel-btn")?.addEventListener("click", async () => {
        if (isSubmitting) return;
        await cleanupUnconfirmedIfNeeded();
        dialog?.close();
    });
    dialog?.addEventListener("cancel", (e) => {
        if (isSubmitting) {
            e.preventDefault();
            return;
        }
        cleanupUnconfirmedIfNeeded();
    });

    function resetProgress() {
        setUploadingState(false);
    }

    function openCreate(defaultMediaType = "audio") {
        mode = "create";
        editingTrackId = null;
        editingTrackMeta = null;
        measuredClientLufs = null;
        pendingConfirmTrackId = null;
        setUploadingState(false);
        form?.reset();
        clearFormError();
        resetProgress();
        showFormView();
        lufsPreviewEl?.classList.add("hidden");
        mediaTabs?.classList.remove("hidden");
        sourceTabs?.classList.remove("hidden");
        setSourceType("file");
        setMediaType(defaultMediaType === "video" ? "video" : "audio", { updateDefaultTags: true });
        if (yearInput) yearInput.value = String(new Date().getFullYear());
        refreshAvailableTags();

        const user = getUser?.();
        const isAdmin = user?.role === "admin";
        artistWrap?.classList.toggle("hidden", !isAdmin);
        selectedArtistUserId = null;
        if (artistInput) artistInput.value = "";
        adminPublishWrap?.classList.toggle("hidden", !isAdmin);
        adminFeaturedWrap?.classList.add("hidden");
        if (adminFeaturedCheckbox) {
            adminFeaturedCheckbox.checked = false;
            adminFeaturedCheckbox.disabled = false;
        }
        pseudoTitleBtn?.classList.toggle("hidden", !isAdmin);
        if (adminPublishCheckbox) adminPublishCheckbox.checked = false;
        if (isAdmin) {
            updateArtistHint();
            refreshAdminUsers();
        }

        dialog?.showModal();
    }

    function openEdit(track) {
        mode = "edit";
        mediaType = track.mediaType === "video" ? "video" : "audio";
        editingTrackId = track.id;
        editingTrackMeta = track;
        measuredClientLufs = null;
        pendingConfirmTrackId = null;
        setUploadingState(false);
        form?.reset();
        clearFormError();
        resetProgress();
        showFormView();
        lufsPreviewEl?.classList.add("hidden");
        if (heading) heading.textContent = track.mediaType === "video" ? "Edit Video Metadata" : "Edit Track Metadata";
        if (submitBtn) submitBtn.textContent = "Save Changes";
        mediaTabs?.classList.add("hidden");
        sourceTabs?.classList.add("hidden");
        filePanel?.classList.add("hidden");
        gdrivePanel?.classList.add("hidden");
        adminPublishWrap?.classList.add("hidden");

        const isAdmin = getUser?.()?.role === "admin";
        artistWrap?.classList.toggle("hidden", !isAdmin);
        selectedArtistUserId = track.userId || null;
        if (artistInput) artistInput.value = track.artist || "";
        pseudoTitleBtn?.classList.toggle("hidden", !isAdmin);
        adminFeaturedWrap?.classList.toggle("hidden", !isAdmin);
        if (isAdmin) {
            updateArtistHint();
            refreshAdminUsers();
        }
        if (adminFeaturedCheckbox) {
            const canFeature = Boolean(track.streamUrl) && track.status !== "processing" && track.status !== "failed";
            adminFeaturedCheckbox.checked = Boolean(track.featured);
            adminFeaturedCheckbox.disabled = !canFeature;
            if (adminFeaturedHint) {
                if (!canFeature) {
                    adminFeaturedHint.textContent = "Audio must finish processing before featuring.";
                } else if (track.status !== "approved") {
                    adminFeaturedHint.textContent = "Enabling Featured will also approve and publish this track.";
                } else {
                    adminFeaturedHint.textContent = "Highlight this track on the Featured showcase page.";
                }
            }
        }

        titleInput.value = track.title || "";
        yearInput.value = track.year || new Date().getFullYear();
        tagsInput.value = (track.tags || []).join(", ");
        descInput.value = track.description || "";
        refreshAvailableTags();

        dialog?.showModal();
    }

    form?.addEventListener("submit", async (e) => {
        e.preventDefault();
        clearFormError();
        const title = titleInput.value.trim();
        if (!title) {
            const msg = "Please enter a track title.";
            showFormError(msg);
            showToast(msg, "error");
            return;
        }

        submitBtn.disabled = true;

        try {
            if (mode === "edit" && editingTrackId) {
                const formData = new FormData();
                formData.append("title", title);
                formData.append("year", yearInput.value.trim());
                formData.append("tags", tagsInput.value.trim());
                formData.append("description", descInput.value.trim());
                if (coverInput.files?.[0]) {
                    formData.append("cover", coverInput.files[0]);
                }

                const isAdmin = getUser?.()?.role === "admin";
                if (isAdmin && artistInput) {
                    const typedArtist = artistInput.value.trim();
                    if (typedArtist) {
                        formData.append("artist", typedArtist);
                    }
                    if (selectedArtistUserId) {
                        formData.append("artistUserId", String(selectedArtistUserId));
                    }
                }
                const canSubmitFeatured =
                    isAdmin &&
                    adminFeaturedCheckbox &&
                    !adminFeaturedWrap?.classList.contains("hidden") &&
                    !adminFeaturedCheckbox.disabled;
                if (canSubmitFeatured) {
                    formData.append("featured", adminFeaturedCheckbox.checked ? "true" : "false");
                }

                const res = await apiPatch(`/api/tracks/${editingTrackId}`, formData);
                dialog.close();
                const autoApprovedFeatured =
                    editingTrackMeta?.status !== "approved" &&
                    Boolean(res?.track?.featured) &&
                    res?.track?.status === "approved";
                showToast(
                    autoApprovedFeatured ? "Track updated, approved, and added to Featured." : "Track updated.",
                    "success",
                );
                onTrackSaved?.({ action: "edit", track: res?.track || null });
                return;
            }

            // Create mode
            const formData = new FormData();
            formData.append("mediaType", mediaType);
            formData.append("title", title);
            formData.append("year", yearInput.value.trim() || String(new Date().getFullYear()));
            formData.append("tags", tagsInput.value.trim());
            formData.append("description", descInput.value.trim());
            if (getUser?.()?.role === "admin" && artistInput) {
                const typedArtist = artistInput.value.trim();
                if (typedArtist) {
                    formData.append("artist", typedArtist);
                }
                if (selectedArtistUserId) {
                    formData.append("artistUserId", String(selectedArtistUserId));
                }
            }

            if (sourceType === "file") {
                const mediaFile = audioInput.files?.[0];
                if (!mediaFile) {
                    const msg =
                        mediaType === "video"
                            ? "Please choose a video file to upload."
                            : "Please choose an audio file to upload.";
                    showFormError(msg);
                    showToast(msg, "error");
                    return;
                }
                if (mediaFile.size > MAX_UPLOAD_BYTES) {
                    const msg =
                        "File exceeds the 250 MB limit (same for direct uploads and Google Drive links).";
                    showFormError(msg);
                    showToast(msg, "error");
                    return;
                }
                formData.append("audio", mediaFile);
                if (mediaType !== "video" && measuredClientLufs !== null) {
                    formData.append("clientLufs", String(measuredClientLufs));
                }
            } else {
                const gdriveUrl = gdriveInput.value.trim();
                if (!gdriveUrl) {
                    const msg = "Please paste a Google Drive share link.";
                    showFormError(msg);
                    showToast(msg, "error");
                    return;
                }
                formData.append("gdriveUrl", gdriveUrl);
            }

            if (coverInput.files?.[0]) {
                formData.append("cover", coverInput.files[0]);
            }

            if (adminPublishCheckbox && !adminPublishWrap?.classList.contains("hidden") && adminPublishCheckbox.checked) {
                formData.append("publishImmediately", "true");
            }

            setUploadingState(true);
            if (sourceType === "file") {
                if (progressBar) {
                    progressBar.classList.remove("is-indeterminate");
                    progressBar.style.width = "0%";
                }
                if (progressPct) progressPct.textContent = "0%";
                if (progressText) {
                    progressText.textContent = mediaType === "video" ? "Uploading video…" : "Uploading audio…";
                }
            } else {
                if (progressBar) progressBar.classList.add("is-indeterminate");
                if (progressPct) progressPct.textContent = "Processing";
                if (progressText) {
                    progressText.textContent =
                        mediaType === "video" ? "Importing & transcoding MP4…" : "Importing & measuring LUFS…";
                }
            }

            const createdRes = await apiUploadWithProgress("/api/tracks", formData, (pct) => {
                if (pct < 100) {
                    if (progressBar) {
                        progressBar.classList.remove("is-indeterminate");
                        progressBar.style.width = `${pct}%`;
                    }
                    if (progressPct) progressPct.textContent = `${pct}%`;
                    if (progressText) {
                        progressText.textContent = mediaType === "video" ? "Uploading video…" : "Uploading audio…";
                    }
                } else {
                    if (progressBar) progressBar.classList.add("is-indeterminate");
                    if (progressPct) progressPct.textContent = "Processing";
                    if (progressText) {
                        progressText.textContent =
                            mediaType === "video"
                                ? "Transcoding MP4, extracting poster & LUFS…"
                                : "Processing audio & measuring LUFS…";
                    }
                }
            });

            if (progressBar) progressBar.classList.add("is-indeterminate");
            if (progressPct) progressPct.textContent = "Processing";
            if (progressText) {
                progressText.textContent =
                    mediaType === "video" ? "Finalizing video & acoustic analysis…" : "Measuring loudness (EBU R128)…";
            }
            const finalStatus = await pollProcessingStatus(createdRes.track.id);

            if (finalStatus.status === "rejected_too_quiet") {
                setUploadingState(false);
                showLufsGateError(finalStatus.lufs);
                return;
            }

            if (finalStatus.status === "awaiting_lufs_confirm") {
                setUploadingState(false);
                showLufsGateConfirm(finalStatus.track);
                return;
            }

            setUploadingState(false);
            dialog.close();
            const isApproved = finalStatus.track?.status === "approved";
            const itemLabel = mediaType === "video" ? "Video" : "Track";
            const measured = finalStatus.track?.lufs;
            const lufsSuffix = typeof measured === "number" ? ` (${measured.toFixed(1)} LUFS)` : "";
            const warnSuffix =
                mediaType === "video" && typeof measured === "number" && (measured < -16.0 || measured > -13.5)
                    ? " — normalized to -14.0 LUFS on playback"
                    : "";
            showToast(
                isApproved
                    ? `${itemLabel} published${lufsSuffix}${warnSuffix}.`
                    : `${itemLabel} uploaded${lufsSuffix}${warnSuffix}! It will go live after instructor approval.`,
                "success",
            );
            onTrackSaved?.(finalStatus.track);
        } catch (err) {
            if (isSubmitting) {
                setUploadingState(false);
                showFormView();
            }
            showFormError(err.message);
            showToast(err.message, "error");
        } finally {
            submitBtn.disabled = false;
        }
    });

    return { openCreate, openEdit };
}
