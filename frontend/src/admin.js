import { apiDelete, apiGet, apiPatch, apiPost } from "./api.js";
import { showToast } from "./auth.js";
import { computeLufsAdjustment } from "./loudness.js";
import {
    destroyAllPlayers,
    formatTime,
    getPlayer,
    initPlayer,
    setSpectrogramScale,
    toggleLufsNormalization,
    togglePlay,
    toggleSpectrogram,
} from "./player.js";
import { generatePseudoTitle } from "./pseudoTitle.js";
import { escapeHtml, renderSongCard, renderVideoCard, updateSongCardMeta } from "./songRenderer.js";
import { formatDurationSummary } from "./playlistEditor.js";
import { attachTagAutocomplete } from "./tagAutocomplete.js";

const STATUS_TABS = [
    { key: "pending", label: "Pending" },
    { key: "approved", label: "Approved" },
    { key: "featured", label: "Featured" },
    { key: "rejected", label: "Rejected" },
    { key: "processing", label: "Processing" },
    { key: "failed", label: "Failed" },
];
const VALID_STATUS_KEYS = new Set(STATUS_TABS.map((t) => t.key));
const VALID_PANEL_KEYS = new Set(["queue", "users", "tags", "playlists"]);

function getSurname(fullName) {
    const parts = String(fullName || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : "";
}

function normalizeUserKey(str) {
    return String(str || "")
        .normalize("NFC")
        .replace(/[ıİ]/g, "i")
        .replace(/[ğĞ]/g, "g")
        .replace(/[şŞ]/g, "s")
        .replace(/[öÖ]/g, "o")
        .replace(/[üÜ]/g, "u")
        .replace(/[çÇ]/g, "c")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ".")
        .replace(/^\.+|\.+$/g, "");
}

function getUserStatusLabel(user) {
    if (user.isImported) return "Imported";
    if (!user.hasSignedIn) return "Pre-registered";
    return "Google OZU";
}

export function initAdminView({
    onEditTrack,
    onArchiveChanged,
    onPendingCountChanged,
    onViewUserProfile,
    onOpenVideo,
    onCreatePlaylist,
    onEditPlaylist,
    onLaunchKiosk,
    onStateChange,
}) {
    const section = document.getElementById("admin-section");
    const sectionTitle = document.getElementById("admin-section-title");
    const sectionSubtitle = document.getElementById("admin-section-subtitle");

    const tabQueueBtn = document.getElementById("admin-tab-queue");
    const tabUsersBtn = document.getElementById("admin-tab-users");
    const tabTagsBtn = document.getElementById("admin-tab-tags");
    const tabPlaylistsBtn = document.getElementById("admin-tab-playlists");
    const usersCountBadge = document.getElementById("admin-users-count");
    const tagsCountBadge = document.getElementById("admin-tags-count");
    const playlistsCountBadge = document.getElementById("admin-playlists-count");
    const backfillLufsBtn = document.getElementById("admin-backfill-lufs-btn");

    const queuePanel = document.getElementById("admin-queue-panel");
    const tabsEl = document.getElementById("admin-status-tabs");
    const mediaFilterEl = document.getElementById("admin-media-filter");
    const listEl = document.getElementById("admin-track-list");
    const emptyEl = document.getElementById("admin-empty");

    const usersPanel = document.getElementById("admin-users-panel");
    const usersSearchInput = document.getElementById("admin-users-search");
    const usersSortSelect = document.getElementById("admin-users-sort");
    const usersFilterTabs = document.getElementById("admin-users-filter-tabs");
    const usersDuplicatesEl = document.getElementById("admin-users-duplicates");
    const usersMiniPlayerEl = document.getElementById("admin-users-mini-player");
    const usersListEl = document.getElementById("admin-users-list");
    const usersEmptyEl = document.getElementById("admin-users-empty");
    const addUserBtn = document.getElementById("admin-add-user-btn");

    const tagsPanel = document.getElementById("admin-tags-panel");
    const addTagForm = document.getElementById("admin-add-tag-form");
    const addTagInput = document.getElementById("admin-add-tag-input");
    const tagsListEl = document.getElementById("admin-tags-list");

    const playlistsPanel = document.getElementById("admin-playlists-panel");
    const createPlaylistBtn = document.getElementById("admin-create-playlist-btn");
    const playlistsListEl = document.getElementById("admin-playlists-list");
    const playlistsEmptyEl = document.getElementById("admin-playlists-empty");

    const userDialog = document.getElementById("admin-user-dialog");
    const userForm = document.getElementById("admin-user-form");
    const userDialogTitle = document.getElementById("admin-user-dialog-title");
    const userNameInput = document.getElementById("admin-user-name");
    const userEmailInput = document.getElementById("admin-user-email");
    const userRoleSelect = document.getElementById("admin-user-role");
    const userBioInput = document.getElementById("admin-user-bio");
    const userCancelBtn = document.getElementById("admin-user-cancel-btn");

    const mergeDialog = document.getElementById("admin-merge-user-dialog");
    const mergeForm = document.getElementById("admin-merge-user-form");
    const mergeCloseBtn = document.getElementById("admin-merge-close-btn");
    const mergeCancelBtn = document.getElementById("admin-merge-cancel-btn");
    const mergeSourceSummary = document.getElementById("admin-merge-source-summary");
    const mergeTargetSelect = document.getElementById("admin-merge-target-select");
    const mergeSubmitBtn = document.getElementById("admin-merge-submit-btn");

    const rejectDialog = document.getElementById("reject-dialog");
    const rejectForm = document.getElementById("reject-form");
    const rejectNoteInput = document.getElementById("reject-note-input");
    const rejectCancelBtn = document.getElementById("reject-cancel-btn");

    const importFolderBtn = document.getElementById("admin-import-folder-btn");
    const importDialog = document.getElementById("admin-import-folder-dialog");
    const importCancelBtn = document.getElementById("admin-import-cancel-btn");
    const importScanForm = document.getElementById("admin-import-scan-form");
    const importUrlInput = document.getElementById("admin-import-folder-url");
    const importTagsInput = document.getElementById("admin-import-tags");
    const importSuggestedTagsEl = document.getElementById("admin-import-suggested-tags");
    const importStatusSelect = document.getElementById("admin-import-status");
    const importScanBtn = document.getElementById("admin-import-scan-btn");
    const importPreviewEl = document.getElementById("admin-import-preview");
    const importSummaryEl = document.getElementById("admin-import-summary");
    const importWarningsEl = document.getElementById("admin-import-warnings");
    const importRowsEl = document.getElementById("admin-import-preview-rows");
    const importConfirmBtn = document.getElementById("admin-import-confirm-btn");

    let activePanel = "queue"; // "queue" | "users" | "tags"
    let activeStatus = "pending";
    let activeMediaType = "all"; // "all" | "audio" | "video"
    let currentTracks = [];
    let allUsers = [];
    let allTags = [];
    let userFilter = "all";
    let userSearch = "";
    let userSort = "newest";
    let rejectingTrackId = null;
    let editingUserId = null;
    let mergingSourceUserId = null;
    let lastScannedPayload = null;
    let lastPreviewItems = [];
    let processingPollTimer = null;
    let miniPlayerTrack = null;
    const expandedUsers = new Set();
    const userTracksCache = new Map();

    rejectCancelBtn?.addEventListener("click", () => rejectDialog?.close());
    userCancelBtn?.addEventListener("click", () => userDialog?.close());
    mergeCloseBtn?.addEventListener("click", () => mergeDialog?.close());
    mergeCancelBtn?.addEventListener("click", () => mergeDialog?.close());
    importCancelBtn?.addEventListener("click", () => importDialog?.close());

    function stopProcessingPoll() {
        if (processingPollTimer) {
            clearInterval(processingPollTimer);
            processingPollTimer = null;
        }
    }

    function startProcessingPoll() {
        stopProcessingPoll();
        processingPollTimer = setInterval(async () => {
            if (activePanel !== "queue" || section?.classList.contains("hidden")) {
                stopProcessingPoll();
                return;
            }
            try {
                const data = await apiGet(`/api/admin/tracks?status=${encodeURIComponent(activeStatus)}`);
                renderStatusTabs(data.counts);
                onPendingCountChanged?.(data.counts?.pending || 0);
                if ((data.counts?.processing || 0) === 0) {
                    stopProcessingPoll();
                    if (activeStatus === "processing") {
                        activeStatus = lastScannedPayload?.targetStatus === "approved" ? "approved" : "pending";
                        onStateChange?.({ panel: activePanel, status: activeStatus });
                    }
                    await loadQueue();
                    await Promise.all([loadUsers(), loadTags()]);
                    onArchiveChanged?.();
                } else if (activeStatus === "processing") {
                    currentTracks = data.tracks || [];
                    if (currentTracks.length > 0 && listEl) {
                        await loadQueue();
                    }
                }
            } catch {
                // ignore transient poll error
            }
        }, 4000);
    }

    function renderImportSuggestedTags() {
        if (!importSuggestedTagsEl) return;
        importSuggestedTagsEl.innerHTML = "";
        const currentTags = new Set(
            (importTagsInput?.value || "")
                .split(",")
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean),
        );

        allTags.forEach((tagObj) => {
            const tag = typeof tagObj === "string" ? tagObj : tagObj?.name;
            if (!tag) return;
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
                const list = (importTagsInput?.value || "")
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean);
                const idx = list.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
                if (idx >= 0) {
                    list.splice(idx, 1);
                } else {
                    list.push(tag);
                }
                if (importTagsInput) {
                    importTagsInput.value = list.join(", ");
                }
                renderImportSuggestedTags();
            });
            importSuggestedTagsEl.appendChild(btn);
        });
    }

    attachTagAutocomplete(importTagsInput, {
        getTags: () => allTags.map((t) => (typeof t === "string" ? t : t.name)).filter(Boolean),
        onChange: renderImportSuggestedTags,
    });
    importTagsInput?.addEventListener("input", renderImportSuggestedTags);

    function resetImportModal() {
        lastScannedPayload = null;
        lastPreviewItems = [];
        importScanForm?.reset();
        if (importStatusSelect) importStatusSelect.value = "pending";
        importPreviewEl?.classList.add("hidden");
        importWarningsEl?.classList.add("hidden");
        if (importRowsEl) importRowsEl.innerHTML = "";
        if (importSummaryEl) importSummaryEl.innerHTML = "";
        if (importConfirmBtn) {
            importConfirmBtn.disabled = true;
            importConfirmBtn.textContent = "Import Tracks";
        }
        renderImportSuggestedTags();
    }

    importFolderBtn?.addEventListener("click", async () => {
        resetImportModal();
        importDialog?.showModal();
        if (allTags.length === 0) {
            await loadTags();
            renderImportSuggestedTags();
        }
    });

    function collectPreviewTitleSet() {
        const used = new Set();
        importRowsEl?.querySelectorAll("[data-import-title]").forEach((input) => {
            const val = input.value.trim().toLowerCase();
            if (val) used.add(val);
        });
        return used;
    }

    importSummaryEl?.addEventListener("click", (e) => {
        const bulkBtn = e.target.closest("#admin-import-pseudo-all-btn");
        if (!bulkBtn || !importRowsEl) return;

        const titleInputs = Array.from(importRowsEl.querySelectorAll("[data-import-title]"));
        if (titleInputs.length === 0) return;

        const used = new Set();
        const itemsById = new Map(lastPreviewItems.map((item) => [item.fileId, item]));
        titleInputs.forEach((input) => {
            const fid = input.dataset.importTitle;
            const item = itemsById.get(fid);
            const next = generatePseudoTitle({ tags: item?.tags || [], exclude: used });
            used.add(next.toLowerCase());
            input.value = next;
        });
        showToast(`Generated pseudo titles for ${titleInputs.length} track(s).`, "info");
    });

    importRowsEl?.addEventListener("click", (e) => {
        const rowBtn = e.target.closest("[data-import-pseudo-row]");
        if (!rowBtn || !importRowsEl) return;
        const fid = rowBtn.dataset.importPseudoRow;
        const input = Array.from(importRowsEl.querySelectorAll("[data-import-title]")).find(
            (el) => el.dataset.importTitle === fid,
        );
        if (!input) return;

        const item = lastPreviewItems.find((x) => x.fileId === fid);
        const used = collectPreviewTitleSet();
        input.value = generatePseudoTitle({ tags: item?.tags || [], exclude: used });
        input.focus();
    });

    importScanForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const folderUrl = importUrlInput?.value.trim() || "";
        if (!folderUrl) return;

        const tags = (importTagsInput?.value || "")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        const autoCourseTags = false;
        const targetStatus = importStatusSelect?.value === "approved" ? "approved" : "pending";

        if (importScanBtn) {
            importScanBtn.disabled = true;
            importScanBtn.querySelector("span:last-child").textContent = "Scanning...";
        }
        if (importConfirmBtn) {
            importConfirmBtn.disabled = true;
            importConfirmBtn.textContent = "Import Tracks";
        }
        lastScannedPayload = null;

        try {
            const data = await apiPost("/api/admin/import-gdrive-folder/preview", {
                folderUrl,
                tags,
                autoCourseTags,
            });

            lastPreviewItems = Array.isArray(data.items) ? data.items : [];
            importPreviewEl?.classList.remove("hidden");

            if (importSummaryEl) {
                const bulkBtnHtml =
                    data.readyCount > 0
                        ? `<button id="admin-import-pseudo-all-btn" type="button" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/5 hover:bg-primary/15 border border-primary/25 text-[10px] font-bold uppercase tracking-wider text-primary cursor-pointer">
                               <span class="material-symbols-outlined text-xs">auto_fix_high</span>
                               <span>Generate Pseudo Titles</span>
                           </button>`
                        : "";
                importSummaryEl.innerHTML = `
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <span class="font-bold text-white">${escapeHtml(data.folderTitle)}</span>
                            <span class="text-white/50 ml-2">(${data.items.length} media file(s))</span>
                        </div>
                        <div class="flex flex-wrap items-center gap-3 text-[11px]">
                            <span class="text-primary font-bold">${data.readyCount} Ready</span>
                            <span class="text-white/55">${data.alreadyImportedCount} Already Imported</span>
                            <span class="text-white/55">${data.skippedCount} Hidden/Unsupported Skipped</span>
                            ${bulkBtnHtml}
                        </div>
                    </div>
                `;
            }

            if (importWarningsEl) {
                if (data.warnings && data.warnings.length > 0) {
                    importWarningsEl.innerHTML = data.warnings.map((w) => escapeHtml(w)).join("<br/>");
                    importWarningsEl.classList.remove("hidden");
                } else {
                    importWarningsEl.classList.add("hidden");
                }
            }

            if (importRowsEl) {
                if (data.items.length === 0) {
                    importRowsEl.innerHTML = `<tr><td colspan="5" class="py-6 px-3 text-center text-white/50">No supported audio or video files found in this folder.</td></tr>`;
                } else {
                    importRowsEl.innerHTML = data.items
                        .map((item) => {
                            const tagsHtml = (item.tags || [])
                                .map((t) => `<span class="inline-block px-1.5 py-0.5 rounded bg-white/10 text-[10px] text-white/80 mr-1">${escapeHtml(t)}</span>`)
                                .join("");
                            const stateHtml = item.alreadyImported
                                ? `<span class="text-white/45 font-bold uppercase text-[10px]">Already Imported</span>`
                                : `<span class="text-emerald-300 font-bold uppercase text-[10px]">Ready</span>`;
                            const studentCell = item.alreadyImported
                                ? `<span class="text-white/70">${escapeHtml(item.artistName)}</span>`
                                : `<input type="text" data-import-artist="${escapeHtml(item.fileId)}" value="${escapeHtml(item.artistName)}" maxlength="80" class="archive-input w-full min-w-[140px] rounded px-2 py-1 text-xs text-white" aria-label="Student name" />`;
                            const titleCell = item.alreadyImported
                                ? `<div>${escapeHtml(item.title)}</div>`
                                : `<div class="flex items-center gap-1">
                                       <input type="text" data-import-title="${escapeHtml(item.fileId)}" value="${escapeHtml(item.title)}" maxlength="120" class="archive-input w-full min-w-[160px] rounded px-2 py-1 text-xs text-white" aria-label="Track title" />
                                       <button type="button" data-import-pseudo-row="${escapeHtml(item.fileId)}" title="Generate pseudo title" aria-label="Generate pseudo title"
                                           class="p-1 rounded bg-white/5 hover:bg-primary/15 border border-white/10 text-primary cursor-pointer flex-shrink-0">
                                           <span class="material-symbols-outlined text-sm leading-none">auto_fix_high</span>
                                       </button>
                                   </div>`;
                            return `
                                <tr>
                                    <td class="py-2 px-3 text-white font-medium">${studentCell}</td>
                                    <td class="py-2 px-3 text-white/85">
                                        ${titleCell}
                                        <div class="flex items-center gap-1.5 text-[10px] text-white/40 mt-0.5 min-w-0">
                                            <span class="inline-block px-1.5 py-0.5 rounded ${
                                                item.mediaType === "video"
                                                    ? "bg-sky-500/20 text-sky-300"
                                                    : "bg-white/10 text-white/60"
                                            } text-[9px] font-bold uppercase tracking-wider flex-shrink-0">${item.mediaType === "video" ? "Video" : "Audio"}</span>
                                            <span class="truncate max-w-[200px]" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</span>
                                        </div>
                                    </td>
                                    <td class="py-2 px-3 font-mono text-white/70 whitespace-nowrap">${escapeHtml(item.dateDisplay || String(item.year || ""))}</td>
                                    <td class="py-2 px-3">${tagsHtml || '<span class="text-white/30">—</span>'}</td>
                                    <td class="py-2 px-3 text-right whitespace-nowrap">${stateHtml}</td>
                                </tr>
                            `;
                        })
                        .join("");
                }
            }

            if (data.readyCount > 0 && importConfirmBtn) {
                lastScannedPayload = { folderUrl, tags, autoCourseTags, targetStatus };
                importConfirmBtn.disabled = false;
                importConfirmBtn.textContent = `Import ${data.readyCount} Track(s)`;
            } else if (importConfirmBtn) {
                importConfirmBtn.disabled = true;
                importConfirmBtn.textContent = "Nothing New to Import";
            }
        } catch (err) {
            showToast(err.message, "error");
        } finally {
            if (importScanBtn) {
                importScanBtn.disabled = false;
                importScanBtn.querySelector("span:last-child").textContent = "Scan Folder";
            }
        }
    });

    importConfirmBtn?.addEventListener("click", async () => {
        if (!lastScannedPayload) return;
        const overrides = {};
        if (importRowsEl) {
            importRowsEl.querySelectorAll("[data-import-artist]").forEach((input) => {
                const fid = input.dataset.importArtist;
                if (!fid) return;
                overrides[fid] = overrides[fid] || {};
                overrides[fid].artistName = input.value.trim();
            });
            importRowsEl.querySelectorAll("[data-import-title]").forEach((input) => {
                const fid = input.dataset.importTitle;
                if (!fid) return;
                overrides[fid] = overrides[fid] || {};
                overrides[fid].title = input.value.trim();
            });
        }
        const payload = {
            ...lastScannedPayload,
            targetStatus: importStatusSelect?.value === "approved" ? "approved" : "pending",
            overrides,
        };
        lastScannedPayload = payload;
        importConfirmBtn.disabled = true;
        importConfirmBtn.textContent = "Queueing...";

        try {
            const res = await apiPost("/api/admin/import-gdrive-folder", payload);
            importDialog?.close();
            showToast(`Queued ${res.queued} track(s) for audio processing.`, "success");
            activeStatus = "processing";
            await switchAdminPanel("queue");
            if (res.queued > 0) {
                startProcessingPoll();
            }
        } catch (err) {
            showToast(err.message, "error");
            importConfirmBtn.disabled = false;
            importConfirmBtn.textContent = "Import Tracks";
        }
    });

    rejectForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!rejectingTrackId) return;
        try {
            await apiPost(`/api/admin/tracks/${rejectingTrackId}/reject`, {
                note: rejectNoteInput.value.trim(),
            });
            rejectDialog.close();
            showToast("Track marked as needs revision.", "info");
            await loadQueue();
            onArchiveChanged?.();
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    addUserBtn?.addEventListener("click", () => {
        editingUserId = null;
        userForm?.reset();
        if (userDialogTitle) userDialogTitle.textContent = "Register User";
        if (userRoleSelect) userRoleSelect.value = "student";
        userDialog?.showModal();
    });

    userForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const payload = {
            name: userNameInput.value.trim(),
            email: userEmailInput.value.trim(),
            role: userRoleSelect.value,
            bio: userBioInput.value.trim(),
        };
        try {
            if (editingUserId) {
                await apiPatch(`/api/admin/users/${editingUserId}`, payload);
                showToast("User updated.", "success");
            } else {
                await apiPost("/api/admin/users", payload);
                showToast("User registered.", "success");
            }
            userDialog.close();
            userTracksCache.clear();
            await loadUsers();
            onArchiveChanged?.();
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    function findPotentialDuplicatePairs(users) {
        const pairMap = new Map();
        const addGroup = (items) => {
            if (items.length < 2) return;
            for (let i = 0; i < items.length; i++) {
                for (let j = i + 1; j < items.length; j++) {
                    const a = items[i];
                    const b = items[j];
                    if (a.hasSignedIn && b.hasSignedIn) continue;
                    if (!a.isImported && !b.isImported && a.hasSignedIn === b.hasSignedIn) continue;

                    const score = (u) => (u.hasSignedIn ? 2 : u.isImported ? 0 : 1);
                    let target = a;
                    let source = b;
                    if (score(b) > score(a) || (score(b) === score(a) && (b.totalTracks ?? 0) > (a.totalTracks ?? 0))) {
                        target = b;
                        source = a;
                    }
                    const key = `${source.id}->${target.id}`;
                    if (!pairMap.has(key)) {
                        pairMap.set(key, { source, target });
                    }
                }
            }
        };

        const byName = new Map();
        const byLocal = new Map();
        for (const u of users) {
            const nameKey = normalizeUserKey(u.name);
            if (nameKey && nameKey.includes(".")) {
                if (!byName.has(nameKey)) byName.set(nameKey, []);
                byName.get(nameKey).push(u);
            }
            const local = String(u.email || "").split("@")[0].toLowerCase();
            if (local) {
                if (!byLocal.has(local)) byLocal.set(local, []);
                byLocal.get(local).push(u);
            }
        }
        byName.forEach(addGroup);
        byLocal.forEach(addGroup);
        return Array.from(pairMap.values());
    }

    function renderDuplicateWarnings() {
        if (!usersDuplicatesEl) return;
        const pairs = findPotentialDuplicatePairs(allUsers);
        if (pairs.length === 0) {
            usersDuplicatesEl.classList.add("hidden");
            usersDuplicatesEl.innerHTML = "";
            return;
        }
        usersDuplicatesEl.classList.remove("hidden");
        const rowsHtml = pairs
            .map(
                ({ source, target }) => `
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 py-2 border-t border-amber-500/20 first:border-t-0 first:pt-0">
                    <div class="text-xs text-white/85 min-w-0">
                        <span class="font-bold text-white">${escapeHtml(source.name)}</span>
                        <span class="text-white/50">(${escapeHtml(source.email)}, ${source.totalTracks ?? 0} track(s))</span>
                        <span class="text-amber-300 mx-1.5">matches</span>
                        <span class="font-bold text-white">${escapeHtml(target.name)}</span>
                        <span class="text-white/50">(${escapeHtml(target.email)}, ${getUserStatusLabel(target)})</span>
                    </div>
                    <button type="button"
                        data-admin-merge-pair-source="${source.id}"
                        data-admin-merge-pair-target="${target.id}"
                        class="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/35 text-[10px] font-bold uppercase tracking-wider text-amber-200 cursor-pointer flex-shrink-0">
                        Merge
                    </button>
                </div>
            `,
            )
            .join("");

        usersDuplicatesEl.innerHTML = `
            <div class="rounded-lg bg-amber-500/10 border border-amber-500/25 px-4 py-3">
                <div class="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-300 mb-2">
                    <span class="material-symbols-outlined text-base">merge</span>
                    <span>Potential Duplicate Accounts Detected (${pairs.length})</span>
                </div>
                <div class="flex flex-col">${rowsHtml}</div>
            </div>
        `;
    }

    function openMergeUserDialog(sourceId, preferredTargetId = null) {
        const source = allUsers.find((u) => u.id === sourceId);
        if (!source || !mergeDialog || !mergeTargetSelect || !mergeSourceSummary) return;
        mergingSourceUserId = source.id;

        mergeSourceSummary.innerHTML = `
            <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                    <p class="font-bold text-white truncate">${escapeHtml(source.name)}</p>
                    <p class="text-xs text-white/55 truncate">${escapeHtml(source.email)}</p>
                </div>
                <span class="px-2 py-0.5 rounded bg-white/5 text-white/70 text-[10px] font-bold uppercase tracking-wider flex-shrink-0">
                    ${escapeHtml(getUserStatusLabel(source))} · ${source.totalTracks ?? 0} track(s)
                </span>
            </div>
        `;

        const eligibleTargets = allUsers.filter((u) => {
            if (u.id === source.id) return false;
            if (source.hasSignedIn && !u.hasSignedIn) return false;
            return true;
        });

        eligibleTargets.sort((a, b) => {
            const aSigned = a.hasSignedIn ? 1 : 0;
            const bSigned = b.hasSignedIn ? 1 : 0;
            if (bSigned !== aSigned) return bSigned - aSigned;
            return (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
        });

        mergeTargetSelect.innerHTML = "";
        if (eligibleTargets.length === 0) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "No eligible target accounts available";
            mergeTargetSelect.appendChild(opt);
            if (mergeSubmitBtn) mergeSubmitBtn.disabled = true;
        } else {
            const sourceNameKey = normalizeUserKey(source.name);
            const sourceLocal = String(source.email || "").split("@")[0].toLowerCase();
            let autoBestId = eligibleTargets[0].id;
            if (preferredTargetId && eligibleTargets.some((u) => u.id === preferredTargetId)) {
                autoBestId = preferredTargetId;
            } else {
                const matched = eligibleTargets.find(
                    (u) =>
                        (sourceNameKey && normalizeUserKey(u.name) === sourceNameKey) ||
                        (sourceLocal && String(u.email || "").split("@")[0].toLowerCase() === sourceLocal),
                );
                if (matched) autoBestId = matched.id;
            }

            eligibleTargets.forEach((u) => {
                const opt = document.createElement("option");
                opt.value = String(u.id);
                opt.textContent = `${u.name} (${u.email}) — ${u.totalTracks ?? 0} track(s) [${getUserStatusLabel(u)}]`;
                mergeTargetSelect.appendChild(opt);
            });
            mergeTargetSelect.value = String(autoBestId);
            if (mergeSubmitBtn) mergeSubmitBtn.disabled = false;
        }

        mergeDialog.showModal();
    }

    usersDuplicatesEl?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-admin-merge-pair-source]");
        if (!btn) return;
        const sourceId = Number(btn.dataset.adminMergePairSource);
        const targetId = Number(btn.dataset.adminMergePairTarget);
        openMergeUserDialog(sourceId, targetId);
    });

    mergeForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!mergingSourceUserId) return;
        const targetUserId = Number(mergeTargetSelect?.value);
        if (!Number.isInteger(targetUserId) || targetUserId <= 0) return;

        if (mergeSubmitBtn) {
            mergeSubmitBtn.disabled = true;
            mergeSubmitBtn.textContent = "Merging...";
        }
        try {
            const res = await apiPost(`/api/admin/users/${mergingSourceUserId}/merge`, { targetUserId });
            mergeDialog?.close();
            expandedUsers.delete(mergingSourceUserId);
            userTracksCache.clear();
            showToast(`Merged accounts (${res.movedTracks ?? 0} track(s) moved).`, "success");
            await loadUsers();
            onArchiveChanged?.();
        } catch (err) {
            showToast(err.message, "error");
        } finally {
            if (mergeSubmitBtn) {
                mergeSubmitBtn.disabled = false;
                mergeSubmitBtn.textContent = "Merge Accounts";
            }
        }
    });

    addTagForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = addTagInput.value.trim();
        if (!name) return;
        try {
            await apiPost("/api/admin/tags", { name });
            addTagInput.value = "";
            showToast(`Tag "${name}" created.`, "success");
            await loadTags();
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    function applyPanelUi(panel) {
        activePanel = VALID_PANEL_KEYS.has(panel) ? panel : "queue";
        queuePanel?.classList.toggle("hidden", activePanel !== "queue");
        usersPanel?.classList.toggle("hidden", activePanel !== "users");
        tagsPanel?.classList.toggle("hidden", activePanel !== "tags");
        playlistsPanel?.classList.toggle("hidden", activePanel !== "playlists");

        const tabClass = (active) =>
            `px-4 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center gap-1.5 ${
                active ? "bg-primary text-black" : "text-white/70 hover:text-white"
            }`;

        if (tabQueueBtn) tabQueueBtn.className = tabClass(activePanel === "queue");
        if (tabUsersBtn) tabUsersBtn.className = tabClass(activePanel === "users");
        if (tabTagsBtn) tabTagsBtn.className = tabClass(activePanel === "tags");
        if (tabPlaylistsBtn) tabPlaylistsBtn.className = tabClass(activePanel === "playlists");

        if (sectionTitle) {
            sectionTitle.textContent =
                activePanel === "queue"
                    ? "Review Queue"
                    : activePanel === "users"
                      ? "Registered Users"
                      : activePanel === "playlists"
                        ? "Kiosk Playlists"
                        : "Archive Tags";
        }
        if (sectionSubtitle) {
            sectionSubtitle.textContent =
                activePanel === "queue"
                    ? "Listen to student submissions, inspect spectrograms, and approve tracks to publish them to the archive."
                    : activePanel === "users"
                      ? "Click any user row to inspect their uploaded tracks, register new users, or manage profiles."
                      : activePanel === "playlists"
                        ? "Curate mixed audio and video playlists for exhibition kiosks and assign playlist editors."
                        : "Create, rename, or remove archive tags across all tracks.";
        }
    }

    function switchAdminPanel(panel, { notify = true } = {}) {
        applyPanelUi(panel);
        if (notify) {
            onStateChange?.({ panel: activePanel, status: activeStatus });
        }

        if (activePanel === "queue") {
            closeUsersMiniPlayer();
            return loadQueue();
        } else {
            stopProcessingPoll();
            if (activePanel !== "users") {
                closeUsersMiniPlayer();
            }
            if (activePanel === "users") return loadUsers();
            if (activePanel === "tags") return loadTags();
            if (activePanel === "playlists") return loadPlaylists();
        }
    }

    tabQueueBtn?.addEventListener("click", () => switchAdminPanel("queue"));
    tabUsersBtn?.addEventListener("click", () => switchAdminPanel("users"));
    tabTagsBtn?.addEventListener("click", () => switchAdminPanel("tags"));
    tabPlaylistsBtn?.addEventListener("click", () => switchAdminPanel("playlists"));

    createPlaylistBtn?.addEventListener("click", () => onCreatePlaylist?.());

    playlistsListEl?.addEventListener("click", async (e) => {
        const editBtn = e.target.closest("[data-admin-pl-edit]");
        if (editBtn) {
            onEditPlaylist?.(Number(editBtn.dataset.adminPlEdit));
            return;
        }
        const launchBtn = e.target.closest("[data-admin-pl-launch]");
        if (launchBtn) {
            onLaunchKiosk?.(Number(launchBtn.dataset.adminPlLaunch));
            return;
        }
        const copyBtn = e.target.closest("[data-admin-pl-copy]");
        if (copyBtn) {
            const id = Number(copyBtn.dataset.adminPlCopy);
            const url = `${window.location.origin}${window.location.pathname}#kiosk/${id}`;
            try {
                await navigator.clipboard.writeText(url);
                showToast("Kiosk playlist link copied.", "info");
            } catch {
                showToast(`Kiosk link: #kiosk/${id}`, "info");
            }
        }
    });

    async function loadPlaylists() {
        try {
            const data = await apiGet("/api/playlists/manage");
            const playlists = data.playlists || [];
            if (playlistsCountBadge) playlistsCountBadge.textContent = String(playlists.length);
            if (!playlistsListEl) return;

            playlistsListEl.innerHTML = "";
            playlistsEmptyEl?.classList.toggle("hidden", playlists.length > 0);
            if (playlists.length === 0) return;

            playlistsListEl.innerHTML = playlists
                .map((pl) => {
                    const thumb = pl.coverUrl
                        ? `<img src="${escapeHtml(pl.coverUrl)}" alt="${escapeHtml(pl.title)}" class="w-full h-full object-cover" />`
                        : `<div class="w-full h-full bg-white/5 flex items-center justify-center"><span class="material-symbols-outlined text-3xl text-primary/60">playlist_play</span></div>`;
                    const editors = (pl.editors || []).map((ed) => escapeHtml(ed.name)).join(", ");
                    const breakdown = [
                        pl.videoCount > 0 ? `${pl.videoCount} video` : "",
                        pl.audioCount > 0 ? `${pl.audioCount} audio` : "",
                    ]
                        .filter(Boolean)
                        .join(" · ");
                    return `
                        <article class="rounded-xl bg-surface-container-low border border-white/10 overflow-hidden flex flex-col">
                            <div class="relative aspect-video bg-black overflow-hidden">
                                ${thumb}
                                <span class="absolute top-2.5 left-2.5 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${
                                    pl.isPublic
                                        ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/35"
                                        : "bg-black/75 text-white/70 border border-white/15"
                                }">${pl.isPublic ? "Published" : "Draft"}</span>
                                <span class="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded bg-black/80 font-mono text-[10px] text-white tabular-nums">${formatDurationSummary(pl.totalDuration)}</span>
                            </div>
                            <div class="p-4 flex flex-col gap-2 flex-1">
                                <h3 class="font-headline text-base font-bold text-white truncate">${escapeHtml(pl.title)}</h3>
                                ${pl.description ? `<p class="text-xs text-white/55 line-clamp-2">${escapeHtml(pl.description)}</p>` : ""}
                                <div class="text-[11px] text-white/60">
                                    <span class="text-primary font-bold">${pl.trackCount}</span> ${pl.trackCount === 1 ? "track" : "tracks"}${breakdown ? ` (${breakdown})` : ""} · <span class="font-mono tabular-nums text-white/80">Total ${formatDurationSummary(pl.totalDuration)}</span> · ${pl.preloadGapSec}s gap
                                </div>
                                <div class="text-[11px] text-white/45 truncate">
                                    <span class="text-white/30">Editors:</span> ${editors || "Admins only"}
                                </div>
                                <div class="flex flex-wrap items-center gap-2 mt-auto pt-3 border-t border-white/5">
                                    <button type="button" data-admin-pl-edit="${pl.id}"
                                        class="px-3 py-1.5 rounded bg-white/5 hover:bg-white/15 border border-white/10 text-[11px] font-bold uppercase tracking-wider text-white cursor-pointer">Edit</button>
                                    <button type="button" data-admin-pl-launch="${pl.id}"
                                        class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-black text-[11px] font-bold uppercase tracking-wider cursor-pointer hover:brightness-110">
                                        <span class="material-symbols-outlined text-sm">tv</span>
                                        <span>Launch Kiosk</span>
                                    </button>
                                    <button type="button" data-admin-pl-copy="${pl.id}" title="Copy Kiosk Link"
                                        class="ml-auto p-1.5 rounded bg-white/5 hover:bg-white/15 border border-white/10 text-white/70 hover:text-primary cursor-pointer" aria-label="Copy Kiosk Link">
                                        <span class="material-symbols-outlined text-sm">link</span>
                                    </button>
                                </div>
                            </div>
                        </article>
                    `;
                })
                .join("");
        } catch (err) {
            showToast(err.message || "Failed to load playlists.", "error");
        }
    }

    backfillLufsBtn?.addEventListener("click", async () => {
        backfillLufsBtn.disabled = true;
        try {
            const res = await apiPost("/api/admin/tracks/backfill-lufs", {});
            showToast(
                res.queued > 0
                    ? `Measuring LUFS for ${res.queued} track(s) in the background…`
                    : "All tracks already have LUFS measurements.",
                "info",
            );
            if (res.queued > 0) {
                setTimeout(() => {
                    if (activePanel === "queue") loadQueue();
                }, 4000);
            }
        } catch (err) {
            showToast(err.message, "error");
        } finally {
            backfillLufsBtn.disabled = false;
        }
    });

    function renderStatusTabs(counts) {
        if (!tabsEl) return;
        tabsEl.innerHTML = "";
        STATUS_TABS.forEach(({ key, label }) => {
            const count = counts?.[key] ?? 0;
            const isActive = activeStatus === key;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `px-4 py-2 rounded-md text-xs font-bold uppercase tracking-wider border transition-all cursor-pointer flex items-center gap-2 ${
                isActive
                    ? "bg-primary text-black border-primary"
                    : "bg-surface-container text-white/70 border-white/10 hover:bg-white/10"
            }`;
            btn.innerHTML = `<span>${escapeHtml(label)}</span><span class="px-1.5 py-0.5 rounded text-[10px] ${isActive ? "bg-black/20 text-black" : "bg-white/10 text-white/80"}">${count}</span>`;
            btn.addEventListener("click", () => {
                activeStatus = key;
                onStateChange?.({ panel: activePanel, status: activeStatus });
                loadQueue();
            });
            tabsEl.appendChild(btn);
        });
    }

    mediaFilterEl?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-admin-media]");
        if (!btn) return;
        activeMediaType = btn.dataset.adminMedia || "all";
        mediaFilterEl.querySelectorAll(".admin-media-btn").forEach((el) => {
            const isActive = el.dataset.adminMedia === activeMediaType;
            el.className = `admin-media-btn px-3 py-1 rounded text-[11px] font-bold uppercase tracking-wider cursor-pointer ${
                isActive ? "bg-primary text-black" : "text-white/70 hover:text-white"
            }`;
        });
        loadQueue();
    });

    async function loadQueue() {
        if (!section || !listEl) return;
        destroyAllPlayers();
        listEl.innerHTML = "";
        emptyEl?.classList.add("hidden");

        try {
            const mediaParam =
                activeMediaType !== "all" ? `&mediaType=${encodeURIComponent(activeMediaType)}` : "";
            const data = await apiGet(`/api/admin/tracks?status=${encodeURIComponent(activeStatus)}${mediaParam}`);
            currentTracks = data.tracks || [];
            renderStatusTabs(data.counts);
            onPendingCountChanged?.(data.counts?.pending || 0);

            const missingLufs = currentTracks.some((t) => t.streamUrl && (t.lufs === null || t.lufs === undefined));
            backfillLufsBtn?.classList.toggle("hidden", !missingLufs);

            if (currentTracks.length === 0) {
                emptyEl?.classList.remove("hidden");
                return;
            }

            currentTracks.forEach((track) => {
                const approveBtn =
                    track.status !== "approved" && track.status !== "processing" && track.status !== "failed"
                        ? `<button type="button" data-admin-approve="${track.id}" class="px-3 py-1.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/30 text-xs font-bold uppercase tracking-wider cursor-pointer">Approve</button>`
                        : "";

                const canFeature = Boolean(track.streamUrl) && track.status !== "processing" && track.status !== "failed";
                const featureBtnTitle = track.featured
                    ? "Remove from Featured showcase"
                    : track.status !== "approved"
                      ? "Approve and add to Featured showcase"
                      : "Add to Featured showcase";
                const featureBtn = canFeature
                    ? `<button type="button" data-admin-feature="${track.id}" title="${featureBtnTitle}" class="inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold uppercase tracking-wider cursor-pointer ${
                          track.featured
                              ? "bg-primary text-black border-primary hover:brightness-110"
                              : "bg-white/5 text-white/75 border-white/10 hover:bg-white/10"
                      }">
                           <span class="material-symbols-outlined text-sm" style="font-variation-settings: 'FILL' ${track.featured ? 1 : 0};">star</span>
                           <span>${track.featured ? "Featured" : "Feature"}</span>
                       </button>`
                    : "";

                const rejectBtn =
                    track.status !== "rejected" && track.status !== "processing"
                        ? `<button type="button" data-admin-reject="${track.id}" class="px-3 py-1.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 hover:bg-amber-500/30 text-xs font-bold uppercase tracking-wider cursor-pointer">Reject</button>`
                        : "";

                const retryBtn = track.canRetry
                    ? `<button type="button" data-admin-retry="${track.id}" class="px-3 py-1.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 hover:bg-sky-500/30 text-xs font-bold uppercase tracking-wider cursor-pointer">Retry Import</button>`
                    : "";

                const originalLink = track.hasOriginal
                    ? `<a href="/api/admin/tracks/${track.id}/original" class="px-3 py-1.5 rounded bg-white/5 text-white/70 border border-white/10 hover:bg-white/10 text-xs font-bold uppercase tracking-wider">Download Original</a>`
                    : "";

                const watchBtn =
                    track.mediaType === "video" && canFeature
                        ? `<button type="button" data-open-video="${track.id}" class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 hover:bg-sky-500/30 text-xs font-bold uppercase tracking-wider cursor-pointer"><span class="material-symbols-outlined text-sm">movie</span><span>Watch</span></button>`
                        : "";

                const actionsHtml = `
                    ${watchBtn}
                    ${approveBtn}
                    ${featureBtn}
                    ${rejectBtn}
                    ${retryBtn}
                    <button type="button" data-admin-edit="${track.id}" class="px-3 py-1.5 rounded bg-white/5 text-white/80 border border-white/10 hover:bg-white/10 text-xs font-bold uppercase tracking-wider cursor-pointer">Edit</button>
                    <button type="button" data-admin-pseudo-title="${track.id}" title="Generate and apply a pseudo title"
                        class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-white/5 text-primary border border-primary/25 hover:bg-primary/15 text-xs font-bold uppercase tracking-wider cursor-pointer">
                        <span class="material-symbols-outlined text-sm">auto_fix_high</span>
                        <span>Pseudo Title</span>
                    </button>
                    ${originalLink}
                    <button type="button" data-admin-delete="${track.id}" class="px-3 py-1.5 rounded bg-red-500/15 text-red-300 border border-red-500/25 hover:bg-red-500/25 text-xs font-bold uppercase tracking-wider cursor-pointer">Delete</button>
                `;

                if (track.mediaType === "video") {
                    renderVideoCard(track, listEl, {
                        showStatus: true,
                        showAdminMeta: true,
                        actionsHtml,
                    });
                } else {
                    renderSongCard(track, listEl, {
                        showStatus: true,
                        showAdminMeta: true,
                        actionsHtml,
                        idPrefix: "",
                    });
                }
            });

            currentTracks.forEach((track) => {
                if (
                    track.mediaType !== "video" &&
                    track.streamUrl &&
                    track.status !== "processing" &&
                    track.status !== "failed"
                ) {
                    initPlayer(track, `#admin-track-list #waveform-${track.id}`);
                }
            });
        } catch (err) {
            showToast(err.message, "error");
        }
    }

    function updateUserTrackRowPlayStates() {
        if (!usersListEl) return;
        const activeId = miniPlayerTrack?.id || null;
        const activePlayer = activeId ? getPlayer(activeId) : null;
        const isPlaying = Boolean(activePlayer?.ws?.isPlaying?.());

        usersListEl.querySelectorAll("[data-user-track-row]").forEach((row) => {
            const id = Number(row.dataset.userTrackRow);
            const isCurrent = id === activeId;
            row.classList.toggle("bg-primary/10", isCurrent);

            const playBtn = row.querySelector("[data-user-track-play]");
            const iconEl = playBtn?.querySelector(".material-symbols-outlined");
            if (iconEl) {
                iconEl.textContent = isCurrent && isPlaying ? "pause" : "play_arrow";
            }
            if (playBtn) {
                playBtn.classList.toggle("bg-primary", isCurrent);
                playBtn.classList.toggle("text-black", isCurrent);
                playBtn.classList.toggle("border-primary", isCurrent);
                playBtn.classList.toggle("bg-white/5", !isCurrent);
                playBtn.classList.toggle("text-white/80", !isCurrent);
                playBtn.classList.toggle("border-white/10", !isCurrent);
            }
        });
    }

    function closeUsersMiniPlayer() {
        destroyAllPlayers();
        miniPlayerTrack = null;
        if (usersMiniPlayerEl) {
            usersMiniPlayerEl.innerHTML = "";
            usersMiniPlayerEl.classList.add("hidden");
        }
        updateUserTrackRowPlayStates();
    }

    function playUserDrawerTrack(track) {
        if (!track || !track.streamUrl || track.status === "processing" || track.status === "failed") {
            return;
        }
        if (miniPlayerTrack?.id === track.id && getPlayer(track.id)) {
            togglePlay(track.id);
            updateUserTrackRowPlayStates();
            return;
        }

        destroyAllPlayers();
        miniPlayerTrack = track;
        if (!usersMiniPlayerEl) return;

        const dur = Number.isFinite(track.duration) && track.duration > 0 ? formatTime(track.duration) : "0:00";
        const hasLufs = typeof track.lufs === "number" && Number.isFinite(track.lufs);
        const lufsWarn = hasLufs && (track.lufs < -16.0 || track.lufs > -13.5);
        const initialLufsAdj = computeLufsAdjustment({
            lufsIntegrated: track.lufs,
            truePeakDb: track.truePeak,
        });
        const lufsBadgeHtml = hasLufs
            ? `<span class="inline-flex items-center gap-1 h-7 px-2 rounded bg-surface-container-highest border ${
                  lufsWarn ? "border-amber-500/40 text-amber-300" : "border-white/10 text-white/70"
              } text-[11px] font-mono tabular-nums whitespace-nowrap">${
                  lufsWarn ? '<span class="material-symbols-outlined text-[13px] text-amber-400">warning</span>' : ""
              }<span>${track.lufs.toFixed(1)} LUFS</span></span>`
            : "";

        const featuredStarHtml = track.featured
            ? `<span data-mini-featured-star class="material-symbols-outlined text-sm text-primary flex-shrink-0" style="font-variation-settings: 'FILL' 1;" title="Featured in Showcase">star</span>`
            : `<span data-mini-featured-star class="material-symbols-outlined text-sm text-primary hidden flex-shrink-0" style="font-variation-settings: 'FILL' 1;" title="Featured in Showcase">star</span>`;

        usersMiniPlayerEl.classList.remove("hidden");
        usersMiniPlayerEl.innerHTML = `
            <div class="song-card admin-mini-player bg-surface-container border border-primary/35 rounded-xl p-3.5 sm:p-4 shadow-2xl" data-song-id="${track.id}">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex items-center gap-3 min-w-0 flex-1">
                        <button type="button" data-play-id="${track.id}"
                            class="song-play-btn w-9 h-9 rounded-full bg-primary text-black border border-primary flex items-center justify-center hover:brightness-110 transition-all active:scale-95 cursor-pointer flex-shrink-0"
                            aria-label="Play ${escapeHtml(track.title)}">
                            <span class="material-symbols-outlined text-xl" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                        </button>
                        <div class="min-w-0 flex-1">
                            <div class="flex items-center gap-1.5 min-w-0">
                                ${featuredStarHtml}
                                <span data-mini-title class="font-headline font-bold text-sm sm:text-base text-white truncate">${escapeHtml(track.title)}</span>
                                <span data-mini-year class="text-[11px] font-mono text-white/50 flex-shrink-0${track.year ? "" : " hidden"}">${track.year ? escapeHtml(String(track.year)) : ""}</span>
                            </div>
                            <p class="text-xs text-white/55 truncate">${escapeHtml(track.artist || "")}</p>
                        </div>
                    </div>
                    <div class="flex flex-wrap items-center gap-2 flex-shrink-0">
                        ${lufsBadgeHtml}
                        <button type="button" data-lufs-toggle="${track.id}" aria-pressed="true"
                            class="lufs-toggle-btn active inline-flex items-center gap-1 h-7 px-2 rounded border text-on-surface-variant hover:text-white transition-colors cursor-pointer whitespace-nowrap"
                            aria-label="Toggle LUFS loudness adjustment">
                            <span class="material-symbols-outlined text-[14px] leading-none">tune</span>
                            <span class="lufs-label text-[10px] uppercase font-bold tracking-wider">LUFS</span>
                            <span class="lufs-gain-readout text-[10px] font-mono tabular-nums">${escapeHtml(initialLufsAdj.label)}</span>
                        </button>
                        <span class="text-xs font-mono tabular-nums text-white/70 whitespace-nowrap px-1">
                            <span id="time-${track.id}">0:00</span>
                            <span class="text-white/25">/</span>
                            <span id="duration-${track.id}">${dur}</span>
                        </span>
                        <button type="button" data-mini-edit="${track.id}"
                            class="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-bold uppercase tracking-wider text-white/80 cursor-pointer">
                            <span class="material-symbols-outlined text-xs">edit</span>
                            <span>Edit</span>
                        </button>
                        <button type="button" data-mini-close aria-label="Close mini player" title="Close player"
                            class="w-7 h-7 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-white/60 hover:text-white inline-flex items-center justify-center cursor-pointer">
                            <span class="material-symbols-outlined text-sm">close</span>
                        </button>
                    </div>
                </div>
                <div id="waveform-${track.id}" class="waveform-container">
                    <div class="hover-overlay"></div>
                </div>
                <div id="error-${track.id}" class="hidden text-red-400 text-xs mt-1.5"></div>
            </div>
        `;

        const ws = initPlayer(track, `#admin-users-mini-player #waveform-${track.id}`, { height: 48 });
        if (ws) {
            ws.on("play", updateUserTrackRowPlayStates);
            ws.on("pause", updateUserTrackRowPlayStates);
            ws.on("finish", updateUserTrackRowPlayStates);
            togglePlay(track.id);
        }
        updateUserTrackRowPlayStates();
    }

    usersMiniPlayerEl?.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-id]");
        if (playBtn) {
            togglePlay(Number(playBtn.dataset.playId));
            updateUserTrackRowPlayStates();
            return;
        }
        const lufsBtn = e.target.closest("[data-lufs-toggle]");
        if (lufsBtn) {
            toggleLufsNormalization(Number(lufsBtn.dataset.lufsToggle));
            return;
        }
        const editBtn = e.target.closest("[data-mini-edit]");
        if (editBtn) {
            if (miniPlayerTrack && Number(editBtn.dataset.miniEdit) === miniPlayerTrack.id) {
                onEditTrack?.(miniPlayerTrack);
            }
            return;
        }
        if (e.target.closest("[data-mini-close]")) {
            closeUsersMiniPlayer();
        }
    });

    function renderUserTracksDrawer(drawerEl, tracks) {
        if (!tracks || tracks.length === 0) {
            drawerEl.innerHTML = `<p class="text-xs text-white/50 py-2">No uploaded tracks for this user.</p>`;
            return;
        }
        const rowsHtml = tracks
            .map((t) => {
                const dur = Number.isFinite(t.duration) && t.duration > 0 ? formatTime(t.duration) : "—";
                const canPlay = Boolean(t.streamUrl) && t.status !== "processing" && t.status !== "failed";
                const hasLufs = typeof t.lufs === "number" && Number.isFinite(t.lufs);
                const lufsWarn = hasLufs && (t.lufs < -16.0 || t.lufs > -13.5);
                const lufsCell = hasLufs
                    ? `<span class="inline-flex items-center gap-1 font-mono ${lufsWarn ? "text-amber-300" : "text-white/70"}">${
                          lufsWarn ? '<span class="material-symbols-outlined text-xs text-amber-400">warning</span>' : ""
                      }${t.lufs.toFixed(1)} LUFS</span>`
                    : `<span class="text-white/30">—</span>`;

                const playCellBtn = !canPlay
                    ? `<span class="w-6 h-6 rounded-full bg-white/5 border border-white/5 text-white/25 inline-flex items-center justify-center flex-shrink-0">
                           <span class="material-symbols-outlined text-sm">hourglass_empty</span>
                       </span>`
                    : t.mediaType === "video"
                      ? `<button type="button" data-user-video-open="${t.id}" aria-label="Watch ${escapeHtml(t.title)}" title="Watch video in cinema player"
                             class="w-6 h-6 rounded-full bg-white/5 border border-white/10 text-sky-300 hover:border-primary/50 inline-flex items-center justify-center flex-shrink-0 cursor-pointer transition-colors">
                             <span class="material-symbols-outlined text-sm">movie</span>
                         </button>`
                      : `<button type="button" data-user-track-play="${t.id}" data-track-owner="${t.userId}" aria-label="Play ${escapeHtml(t.title)}"
                             class="w-6 h-6 rounded-full bg-white/5 border border-white/10 text-white/80 hover:border-primary/50 inline-flex items-center justify-center flex-shrink-0 cursor-pointer transition-colors">
                             <span class="material-symbols-outlined text-sm" style="font-variation-settings: 'FILL' 1;">play_arrow</span>
                         </button>`;

                const starHtml = t.featured
                    ? `<span class="material-symbols-outlined text-xs text-primary flex-shrink-0" style="font-variation-settings: 'FILL' 1;" title="Featured in Showcase">star</span>`
                    : "";

                const rowAttr = !canPlay
                    ? ""
                    : t.mediaType === "video"
                      ? `data-user-video-open="${t.id}"`
                      : `data-user-track-row="${t.id}" data-track-owner="${t.userId}"`;

                return `
                    <tr ${rowAttr}
                        class="border-t border-white/5 text-xs transition-colors ${
                            canPlay ? "hover:bg-white/[0.04] cursor-pointer" : "opacity-75"
                        }">
                        <td class="py-2 pr-3 font-medium text-white">
                            <div class="flex items-center gap-2 min-w-0">
                                ${playCellBtn}
                                ${starHtml}
                                <span class="truncate">${escapeHtml(t.title)}</span>
                            </div>
                        </td>
                        <td class="py-2 pr-3 font-mono text-white/60">${t.year ?? "—"}</td>
                        <td class="py-2 pr-3"><span class="status-badge status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span></td>
                        <td class="py-2 pr-3 font-mono text-white/60">${dur}</td>
                        <td class="py-2 pr-3">${lufsCell}</td>
                        <td class="py-2 pr-3 text-white/50">${t.sourceType === "gdrive" ? "Google Drive" : "Upload"}</td>
                        <td class="py-2 text-right">
                            <button type="button" data-user-track-edit="${t.id}" data-track-owner="${t.userId}"
                                class="px-2 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-bold uppercase tracking-wider text-white/80 cursor-pointer">
                                Edit
                            </button>
                        </td>
                    </tr>
                `;
            })
            .join("");

        drawerEl.innerHTML = `
            <div class="overflow-x-auto">
                <table class="w-full text-left border-collapse">
                    <thead>
                        <tr class="text-[10px] uppercase tracking-wider text-white/40">
                            <th class="py-1.5 pr-3">Title</th>
                            <th class="py-1.5 pr-3">Year</th>
                            <th class="py-1.5 pr-3">Status</th>
                            <th class="py-1.5 pr-3">Duration</th>
                            <th class="py-1.5 pr-3">Loudness</th>
                            <th class="py-1.5 pr-3">Source</th>
                            <th class="py-1.5 text-right">Action</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        `;
        updateUserTrackRowPlayStates();
    }

    function renderUsersList() {
        if (!usersListEl) return;
        renderDuplicateWarnings();
        usersListEl.innerHTML = "";

        const filtered = allUsers.filter((u) => {
            if (userFilter === "registered" && u.isImported) return false;
            if (userFilter === "imported" && !u.isImported) return false;
            if (userSearch) {
                const q = userSearch;
                return (u.name || "").toLowerCase().includes(q) || (u.email || "").toLowerCase().includes(q);
            }
            return true;
        });

        filtered.sort((a, b) => {
            if (userSort === "oldest") {
                return (a.createdAt || "").localeCompare(b.createdAt || "") || a.id - b.id;
            }
            if (userSort === "name") {
                return (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
            }
            if (userSort === "surname") {
                const sA = getSurname(a.name);
                const sB = getSurname(b.name);
                return sA.localeCompare(sB, undefined, { sensitivity: "base" }) ||
                    (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
            }
            // newest
            return (b.createdAt || "").localeCompare(a.createdAt || "") || b.id - a.id;
        });

        usersEmptyEl?.classList.toggle("hidden", filtered.length > 0);

        filtered.forEach((u) => {
            const card = document.createElement("div");
            card.className = "rounded-lg bg-surface-container-low border border-white/5 overflow-hidden";

            const initials = (u.name || "U").slice(0, 1).toUpperCase();
            const avatarHtml = u.avatarUrl
                ? `<img src="${escapeHtml(u.avatarUrl)}" alt="${escapeHtml(u.name)}" class="w-11 h-11 rounded-full object-cover border border-white/15 flex-shrink-0" />`
                : `<div class="w-11 h-11 rounded-full bg-primary/20 text-primary border border-primary/30 flex items-center justify-center text-sm font-black flex-shrink-0">${escapeHtml(initials)}</div>`;

            const roleBadge =
                u.role === "admin"
                    ? `<span class="px-2 py-0.5 rounded bg-primary/20 text-primary border border-primary/30 text-[10px] font-bold uppercase tracking-wider">Admin</span>`
                    : `<span class="px-2 py-0.5 rounded bg-white/5 text-white/70 border border-white/10 text-[10px] font-bold uppercase tracking-wider">Student</span>`;

            const sourceBadge = u.isImported
                ? `<span class="px-2 py-0.5 rounded bg-white/5 text-white/50 text-[10px] uppercase tracking-wider font-bold">Imported</span>`
                : !u.hasSignedIn
                  ? `<span class="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[10px] uppercase tracking-wider font-bold">Pre-registered</span>`
                  : `<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] uppercase tracking-wider font-bold">Google OZU</span>`;

            const mergeBtn =
                allUsers.length > 1
                    ? `<button type="button" data-admin-user-merge="${u.id}" class="px-2.5 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/25 text-[10px] font-bold uppercase tracking-wider text-amber-300 cursor-pointer">Merge</button>`
                    : "";

            const isExpanded = expandedUsers.has(u.id);

            card.innerHTML = `
                <div data-user-card-toggle="${u.id}" class="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 cursor-pointer hover:bg-white/[0.02] transition-colors">
                    <div class="flex items-center gap-3.5 min-w-0">
                        ${avatarHtml}
                        <div class="min-w-0">
                            <div class="flex items-center gap-2 flex-wrap">
                                <button type="button" data-admin-user-profile="${u.id}" class="font-headline font-bold text-white hover:text-primary transition-colors text-left truncate cursor-pointer">${escapeHtml(u.name)}</button>
                                ${roleBadge}
                                ${sourceBadge}
                            </div>
                            <p class="text-xs text-white/50 truncate">${escapeHtml(u.email)}</p>
                        </div>
                    </div>
                    <div class="flex flex-wrap items-center gap-3 flex-shrink-0">
                        <div class="flex items-center gap-3 text-xs font-mono text-white/60 mr-2">
                            <span><strong class="text-emerald-300">${u.approvedTracks ?? 0}</strong> approved</span>
                            <span><strong class="text-primary">${u.pendingTracks ?? 0}</strong> pending</span>
                            <span><strong class="text-white">${u.totalTracks ?? 0}</strong> total</span>
                        </div>
                        ${mergeBtn}
                        <button type="button" data-admin-user-edit="${u.id}" class="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-bold uppercase tracking-wider text-white/80 cursor-pointer">Edit</button>
                        <button type="button" data-admin-user-delete="${u.id}" class="px-2.5 py-1 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/25 text-[10px] font-bold uppercase tracking-wider text-red-300 cursor-pointer">Delete</button>
                        <span class="material-symbols-outlined text-white/50 transition-transform ${isExpanded ? "rotate-180" : ""}">expand_more</span>
                    </div>
                </div>
                <div id="user-tracks-drawer-${u.id}" class="${isExpanded ? "" : "hidden"} px-4 pb-4 pt-2 border-t border-white/5 bg-black/20">
                    <p class="text-xs text-white/50">Loading tracks…</p>
                </div>
            `;
            usersListEl.appendChild(card);

            if (isExpanded) {
                const drawer = card.querySelector(`#user-tracks-drawer-${u.id}`);
                if (userTracksCache.has(u.id)) {
                    renderUserTracksDrawer(drawer, userTracksCache.get(u.id));
                } else {
                    apiGet(`/api/admin/users/${u.id}/tracks`)
                        .then((d) => {
                            userTracksCache.set(u.id, d.tracks || []);
                            renderUserTracksDrawer(drawer, d.tracks || []);
                        })
                        .catch((err) => {
                            drawer.innerHTML = `<p class="text-xs text-red-300">${escapeHtml(err.message)}</p>`;
                        });
                }
            }
        });
    }

    async function loadUsers() {
        try {
            const data = await apiGet("/api/admin/users");
            allUsers = data.users || [];
            if (usersCountBadge) usersCountBadge.textContent = String(allUsers.length);
            renderUsersList();
        } catch (err) {
            showToast(err.message, "error");
        }
    }

    function renderTagsList() {
        if (!tagsListEl) return;
        tagsListEl.innerHTML = "";
        allTags.forEach((tag) => {
            const row = document.createElement("div");
            row.className =
                "p-3.5 rounded-lg bg-surface-container-low border border-white/5 flex items-center justify-between gap-4";
            row.innerHTML = `
                <div class="flex items-center gap-3 min-w-0">
                    <span class="px-2.5 py-1 rounded bg-surface-container-highest text-primary text-xs font-bold uppercase tracking-wider">${escapeHtml(tag.name)}</span>
                    <span class="text-xs font-mono text-white/50">${tag.trackCount} track(s)</span>
                </div>
                <div class="flex items-center gap-2">
                    <button type="button" data-admin-tag-rename="${tag.id}" class="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-bold uppercase tracking-wider text-white/80 cursor-pointer">Rename</button>
                    <button type="button" data-admin-tag-delete="${tag.id}" class="px-2.5 py-1 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/25 text-[10px] font-bold uppercase tracking-wider text-red-300 cursor-pointer">Delete</button>
                </div>
            `;
            tagsListEl.appendChild(row);
        });
    }

    async function loadTags() {
        try {
            const data = await apiGet("/api/admin/tags");
            allTags = data.tags || [];
            if (tagsCountBadge) tagsCountBadge.textContent = String(allTags.length);
            renderTagsList();
        } catch (err) {
            showToast(err.message, "error");
        }
    }

    tagsListEl?.addEventListener("click", async (e) => {
        const renameBtn = e.target.closest("[data-admin-tag-rename]");
        if (renameBtn) {
            const id = Number(renameBtn.dataset.adminTagRename);
            const tag = allTags.find((t) => t.id === id);
            if (!tag) return;
            const nextName = window.prompt(`Rename tag "${tag.name}" to:`, tag.name);
            if (!nextName || nextName.trim() === tag.name) return;
            try {
                await apiPatch(`/api/admin/tags/${id}`, { name: nextName.trim() });
                showToast("Tag renamed across all tracks.", "success");
                await loadTags();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
            return;
        }

        const deleteBtn = e.target.closest("[data-admin-tag-delete]");
        if (deleteBtn) {
            const id = Number(deleteBtn.dataset.adminTagDelete);
            const tag = allTags.find((t) => t.id === id);
            if (!window.confirm(`Delete tag "${tag?.name || ""}" and remove it from all tracks?`)) return;
            try {
                await apiDelete(`/api/admin/tags/${id}`);
                showToast("Tag deleted.", "info");
                await loadTags();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
        }
    });

    usersSearchInput?.addEventListener("input", (e) => {
        userSearch = e.target.value.toLowerCase().trim();
        renderUsersList();
    });

    usersSortSelect?.addEventListener("change", (e) => {
        userSort = e.target.value;
        renderUsersList();
    });

    usersFilterTabs?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-user-filter]");
        if (!btn) return;
        userFilter = btn.dataset.userFilter;
        usersFilterTabs.querySelectorAll(".user-filter-btn").forEach((el) => {
            const active = el.dataset.userFilter === userFilter;
            el.className = `user-filter-btn px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer ${
                active ? "bg-primary text-black" : "bg-surface-container text-white/70 border border-white/10"
            }`;
        });
        renderUsersList();
    });

    usersListEl?.addEventListener("click", async (e) => {
        const trackEditBtn = e.target.closest("[data-user-track-edit]");
        if (trackEditBtn) {
            e.stopPropagation();
            const trackId = Number(trackEditBtn.dataset.userTrackEdit);
            const ownerId = Number(trackEditBtn.dataset.trackOwner);
            const tracks = userTracksCache.get(ownerId) || [];
            const target = tracks.find((t) => t.id === trackId);
            if (target) onEditTrack?.(target);
            return;
        }

        const videoOpenTarget = e.target.closest("[data-user-video-open]");
        if (videoOpenTarget) {
            e.stopPropagation();
            onOpenVideo?.(Number(videoOpenTarget.dataset.userVideoOpen));
            return;
        }

        const trackPlayTarget = e.target.closest("[data-user-track-play], [data-user-track-row]");
        if (trackPlayTarget) {
            e.stopPropagation();
            const trackId = Number(trackPlayTarget.dataset.userTrackPlay || trackPlayTarget.dataset.userTrackRow);
            const ownerId = Number(trackPlayTarget.dataset.trackOwner);
            const tracks = userTracksCache.get(ownerId) || [];
            const target = tracks.find((t) => t.id === trackId);
            if (target) playUserDrawerTrack(target);
            return;
        }

        const profileBtn = e.target.closest("[data-admin-user-profile]");
        if (profileBtn) {
            e.stopPropagation();
            onViewUserProfile?.(Number(profileBtn.dataset.adminUserProfile));
            return;
        }

        const mergeUserBtn = e.target.closest("[data-admin-user-merge]");
        if (mergeUserBtn) {
            e.stopPropagation();
            openMergeUserDialog(Number(mergeUserBtn.dataset.adminUserMerge));
            return;
        }

        const editBtn = e.target.closest("[data-admin-user-edit]");
        if (editBtn) {
            e.stopPropagation();
            const id = Number(editBtn.dataset.adminUserEdit);
            const user = allUsers.find((u) => u.id === id);
            if (!user) return;
            editingUserId = id;
            if (userDialogTitle) userDialogTitle.textContent = "Edit User";
            userNameInput.value = user.name || "";
            userEmailInput.value = user.email || "";
            userRoleSelect.value = user.role || "student";
            userBioInput.value = user.bio || "";
            userDialog?.showModal();
            return;
        }

        const deleteBtn = e.target.closest("[data-admin-user-delete]");
        if (deleteBtn) {
            e.stopPropagation();
            const id = Number(deleteBtn.dataset.adminUserDelete);
            const user = allUsers.find((u) => u.id === id);
            if (!window.confirm(`Delete user "${user?.name || ""}"? Their existing tracks will remain archived without an owner.`)) return;
            try {
                await apiDelete(`/api/admin/users/${id}`);
                expandedUsers.delete(id);
                userTracksCache.delete(id);
                showToast("User deleted.", "info");
                await loadUsers();
            } catch (err) {
                showToast(err.message, "error");
            }
            return;
        }

        const toggleRow = e.target.closest("[data-user-card-toggle]");
        if (toggleRow) {
            const id = Number(toggleRow.dataset.userCardToggle);
            if (expandedUsers.has(id)) {
                expandedUsers.delete(id);
            } else {
                expandedUsers.add(id);
            }
            renderUsersList();
        }
    });

    listEl?.addEventListener("click", async (e) => {
        const openVideoBtn = e.target.closest("[data-open-video]");
        if (openVideoBtn) {
            onOpenVideo?.(Number(openVideoBtn.dataset.openVideo));
            return;
        }

        const artistBtn = e.target.closest("[data-artist-user-id]");
        if (artistBtn) {
            onViewUserProfile?.(Number(artistBtn.dataset.artistUserId));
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

        const approveBtn = e.target.closest("[data-admin-approve]");
        if (approveBtn) {
            const id = Number(approveBtn.dataset.adminApprove);
            try {
                await apiPost(`/api/admin/tracks/${id}/approve`, {});
                showToast("Track approved and published.", "success");
                userTracksCache.clear();
                await loadQueue();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
            return;
        }

        const featureBtn = e.target.closest("[data-admin-feature]");
        if (featureBtn) {
            const id = Number(featureBtn.dataset.adminFeature);
            const track = currentTracks.find((t) => t.id === id);
            if (!track) return;
            const nextFeatured = !track.featured;
            const wasNotApproved = track.status !== "approved";
            featureBtn.disabled = true;
            try {
                const res = await apiPatch(`/api/admin/tracks/${id}/featured`, { featured: nextFeatured });
                const isNowFeatured = Boolean(res?.track?.featured);
                track.featured = isNowFeatured;
                const autoApproved = Boolean(res?.autoApproved) || (wasNotApproved && isNowFeatured);

                if (autoApproved) {
                    showToast("Track approved and added to Featured.", "success");
                    userTracksCache.clear();
                    await loadQueue();
                } else {
                    showToast(
                        isNowFeatured ? "Added to Featured." : "Removed from Featured.",
                        isNowFeatured ? "success" : "info",
                    );

                    if (activeStatus === "featured" && !isNowFeatured) {
                        await loadQueue();
                    } else {
                        featureBtn.className = `inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold uppercase tracking-wider cursor-pointer ${
                            isNowFeatured
                                ? "bg-primary text-black border-primary hover:brightness-110"
                                : "bg-white/5 text-white/75 border-white/10 hover:bg-white/10"
                        }`;
                        featureBtn.title = isNowFeatured ? "Remove from Featured showcase" : "Add to Featured showcase";
                        const icon = featureBtn.querySelector(".material-symbols-outlined");
                        if (icon) icon.style.fontVariationSettings = `'FILL' ${isNowFeatured ? 1 : 0}`;
                        const label = featureBtn.querySelector("span:last-child");
                        if (label) label.textContent = isNowFeatured ? "Featured" : "Feature";

                        const countsRes = await apiGet(`/api/admin/tracks?status=${encodeURIComponent(activeStatus)}`).catch(
                            () => null,
                        );
                        if (countsRes?.counts) renderStatusTabs(countsRes.counts);
                    }
                }
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            } finally {
                featureBtn.disabled = false;
            }
            return;
        }

        const rejectBtn = e.target.closest("[data-admin-reject]");
        if (rejectBtn) {
            rejectingTrackId = Number(rejectBtn.dataset.adminReject);
            if (rejectNoteInput) rejectNoteInput.value = "";
            rejectDialog?.showModal();
            return;
        }

        const retryBtn = e.target.closest("[data-admin-retry]");
        if (retryBtn) {
            const id = Number(retryBtn.dataset.adminRetry);
            try {
                await apiPost(`/api/admin/tracks/${id}/retry`, {});
                showToast("Retrying Google Drive import…", "info");
                await loadQueue();
            } catch (err) {
                showToast(err.message, "error");
            }
            return;
        }

        const editBtn = e.target.closest("[data-admin-edit]");
        if (editBtn) {
            const id = Number(editBtn.dataset.adminEdit);
            const track = currentTracks.find((t) => t.id === id);
            if (track) onEditTrack?.(track);
            return;
        }

        const pseudoBtn = e.target.closest("[data-admin-pseudo-title]");
        if (pseudoBtn) {
            const id = Number(pseudoBtn.dataset.adminPseudoTitle);
            const track = currentTracks.find((t) => t.id === id);
            if (!track) return;

            const newTitle = generatePseudoTitle({
                tags: track.tags || [],
                exclude: currentTracks.map((t) => t.title),
            });
            pseudoBtn.disabled = true;
            try {
                const res = await apiPatch(`/api/tracks/${id}`, { title: newTitle });
                const appliedTitle = res?.track?.title || newTitle;
                track.title = appliedTitle;
                const card = pseudoBtn.closest(".song-card");
                if (card) {
                    card.dataset.title = appliedTitle.toLowerCase();
                    const headingEl = card.querySelector("h2");
                    if (headingEl) headingEl.textContent = appliedTitle;
                }
                userTracksCache.clear();
                showToast(`Pseudo title applied: "${appliedTitle}".`, "success");
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            } finally {
                pseudoBtn.disabled = false;
            }
            return;
        }

        const deleteBtn = e.target.closest("[data-admin-delete]");
        if (deleteBtn) {
            const id = Number(deleteBtn.dataset.adminDelete);
            if (!window.confirm("Permanently delete this track and its audio files?")) return;
            try {
                await apiDelete(`/api/tracks/${id}`);
                userTracksCache.clear();
                showToast("Track deleted.", "info");
                await loadQueue();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
        }
    });

    async function load() {
        userTracksCache.clear();
        if (activePanel !== "users") {
            closeUsersMiniPlayer();
        }
        applyPanelUi(activePanel);
        await Promise.all([loadUsers(), loadTags(), loadPlaylists()]);
        if (activePanel === "queue") {
            await loadQueue();
        }
    }

    function updateTrackInPlace(updatedTrack) {
        if (!updatedTrack?.id) return false;

        if (activePanel === "users") {
            let previousStatus = null;
            let ownerId = null;
            userTracksCache.forEach((tracks, uid) => {
                const idx = tracks.findIndex((t) => t.id === updatedTrack.id);
                if (idx !== -1) {
                    previousStatus = tracks[idx].status;
                    ownerId = uid;
                    if (updatedTrack.userId && uid !== updatedTrack.userId) {
                        return;
                    }
                    tracks[idx] = { ...tracks[idx], ...updatedTrack };
                }
            });

            if (ownerId && updatedTrack.userId && ownerId !== updatedTrack.userId) {
                return false;
            }

            if (miniPlayerTrack?.id === updatedTrack.id) {
                miniPlayerTrack = { ...miniPlayerTrack, ...updatedTrack };
                const miniCard = usersMiniPlayerEl?.querySelector(`.song-card[data-song-id="${updatedTrack.id}"]`);
                if (miniCard) {
                    const titleEl = miniCard.querySelector("[data-mini-title]");
                    if (titleEl) titleEl.textContent = miniPlayerTrack.title || "";
                    const starEl = miniCard.querySelector("[data-mini-featured-star]");
                    if (starEl) starEl.classList.toggle("hidden", !miniPlayerTrack.featured);
                    const yearEl = miniCard.querySelector("[data-mini-year]");
                    if (yearEl) {
                        yearEl.textContent = miniPlayerTrack.year ? String(miniPlayerTrack.year) : "";
                        yearEl.classList.toggle("hidden", !miniPlayerTrack.year);
                    }
                }
            }

            if (ownerId && userTracksCache.has(ownerId)) {
                const drawer = usersListEl?.querySelector(`#user-tracks-drawer-${ownerId}`);
                if (drawer) {
                    renderUserTracksDrawer(drawer, userTracksCache.get(ownerId));
                }
            }

            if (previousStatus && previousStatus !== updatedTrack.status) {
                apiGet("/api/admin/users")
                    .then((d) => {
                        allUsers = d.users || [];
                        if (usersCountBadge) usersCountBadge.textContent = String(allUsers.length);
                    })
                    .catch(() => {});
            }
            loadTags();
            return true;
        }

        const idx = currentTracks.findIndex((t) => t.id === updatedTrack.id);
        if (idx === -1) return false;

        const prev = currentTracks[idx];
        const merged = { ...prev, ...updatedTrack };
        if (merged.status !== activeStatus && activeStatus !== "featured") {
            return false;
        }
        if (activeStatus === "featured" && !merged.featured) {
            return false;
        }

        currentTracks[idx] = merged;

        const card = listEl?.querySelector(`.song-card[data-song-id="${merged.id}"]`);
        if (!card) return false;

        updateSongCardMeta(card, merged);

        const featureBtn = card.querySelector(`[data-admin-feature="${merged.id}"]`);
        if (featureBtn) {
            const isNowFeatured = Boolean(merged.featured);
            featureBtn.className = `inline-flex items-center gap-1 px-3 py-1.5 rounded border text-xs font-bold uppercase tracking-wider cursor-pointer ${
                isNowFeatured
                    ? "bg-primary text-black border-primary hover:brightness-110"
                    : "bg-white/5 text-white/75 border-white/10 hover:bg-white/10"
            }`;
            featureBtn.title = isNowFeatured ? "Remove from Featured showcase" : "Add to Featured showcase";
            const icon = featureBtn.querySelector(".material-symbols-outlined");
            if (icon) icon.style.fontVariationSettings = `'FILL' ${isNowFeatured ? 1 : 0}`;
            const label = featureBtn.querySelector("span:last-child");
            if (label) label.textContent = isNowFeatured ? "Featured" : "Feature";
        }

        userTracksCache.clear();
        loadTags();
        return true;
    }

    function setState({ panel, status } = {}) {
        if (panel && VALID_PANEL_KEYS.has(panel)) {
            activePanel = panel;
        }
        if (status && VALID_STATUS_KEYS.has(status)) {
            activeStatus = status;
        }
        applyPanelUi(activePanel);
    }

    function getState() {
        return { panel: activePanel, status: activeStatus };
    }

    async function refreshPendingBadge() {
        try {
            const data = await apiGet("/api/admin/tracks?status=pending");
            onPendingCountChanged?.(data.counts?.pending || 0);
        } catch {
            // ignore
        }
    }

    return {
        load,
        refreshPendingBadge,
        refreshPlaylists: loadPlaylists,
        updateTrackInPlace,
        resetMiniPlayer: closeUsersMiniPlayer,
        setState,
        getState,
    };
}
