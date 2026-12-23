import { apiDelete, apiGet, apiPatch, apiPost } from "./api.js";
import { showToast } from "./auth.js";
import { formatTime } from "./player.js";
import { escapeHtml } from "./songRenderer.js";

export function formatDurationSummary(totalSec) {
    const sec = Math.max(0, Math.round(Number(totalSec) || 0));
    if (sec === 0) return "0:00";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
    return `${m}:${String(s).padStart(2, "0")}`;
}

export function initPlaylistEditor({ getUser, onSaved, onDeleted } = {}) {
    const dialog = document.getElementById("playlist-editor-dialog");
    const form = document.getElementById("playlist-editor-form");
    const titleHeading = document.getElementById("playlist-dialog-title");
    const closeBtn = document.getElementById("playlist-cancel-btn");
    const footerCancelBtn = document.getElementById("playlist-footer-cancel-btn");
    const saveBtn = document.getElementById("playlist-save-btn");
    const deleteBtn = document.getElementById("playlist-delete-btn");
    const copyLinkBtn = document.getElementById("playlist-copy-link-btn");

    const titleInput = document.getElementById("playlist-title-input");
    const descInput = document.getElementById("playlist-desc-input");
    const gapInput = document.getElementById("playlist-gap-input");
    const publicCheckbox = document.getElementById("playlist-public-checkbox");

    const selectedCountEl = document.getElementById("playlist-selected-count");
    const itemsListEl = document.getElementById("playlist-items-list");
    const trackFilterEl = document.getElementById("playlist-track-media-filter");
    const trackSearchInput = document.getElementById("playlist-track-search");
    const trackResultsEl = document.getElementById("playlist-track-results");

    const editorsWrap = document.getElementById("playlist-editors-wrap");
    const editorsSearchInput = document.getElementById("playlist-editors-search");
    const editorsListEl = document.getElementById("playlist-editors-list");

    let mode = "create"; // "create" | "edit"
    let editingPlaylistId = null;
    let selectedItems = []; // ordered array of track objects
    let selectedEditorIds = new Set();
    let approvedTracks = [];
    let allUsers = [];
    let trackMediaFilter = "all"; // "all" | "audio" | "video"
    let trackSearch = "";
    let editorsSearch = "";
    let dragFromIndex = null;

    function isAdmin() {
        return getUser?.()?.role === "admin";
    }

    function renderSelectedItems() {
        if (!itemsListEl) return;
        const totalDur = selectedItems.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
        if (selectedCountEl) {
            selectedCountEl.textContent = `${selectedItems.length} item${selectedItems.length === 1 ? "" : "s"} · Total ${formatDurationSummary(totalDur)}`;
        }

        if (selectedItems.length === 0) {
            itemsListEl.innerHTML = `<p class="text-xs text-white/40 text-center py-8">No tracks added yet. Pick approved audio or video tracks from the right.</p>`;
            return;
        }

        itemsListEl.innerHTML = selectedItems
            .map((track, idx) => {
                const isVideo = track.mediaType === "video";
                const dur = Number.isFinite(track.duration) && track.duration > 0 ? formatTime(track.duration) : "—";
                return `
                    <div draggable="true" data-pl-item-idx="${idx}"
                        class="flex items-center gap-2 p-2 rounded-md bg-surface-container border border-white/10 hover:border-primary/40 cursor-grab active:cursor-grabbing">
                        <span class="material-symbols-outlined text-base text-white/35 flex-shrink-0">drag_indicator</span>
                        <span class="font-mono text-[11px] text-white/45 w-5 text-center flex-shrink-0">${idx + 1}</span>
                        <div class="min-w-0 flex-1">
                            <div class="flex items-center gap-1.5 min-w-0">
                                <span class="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider flex-shrink-0 ${
                                    isVideo ? "bg-sky-500/20 text-sky-300" : "bg-white/10 text-white/70"
                                }">${isVideo ? "Video" : "Audio"}</span>
                                <span class="text-xs font-bold text-white truncate">${escapeHtml(track.title)}</span>
                            </div>
                            <div class="text-[10px] text-white/50 truncate">${escapeHtml(track.artist)} · ${dur}</div>
                        </div>
                        <div class="flex items-center gap-1 flex-shrink-0">
                            <button type="button" data-pl-move="up" data-idx="${idx}" aria-label="Move up" ${idx === 0 ? "disabled" : ""}
                                class="w-7 h-7 rounded bg-white/5 hover:bg-white/15 disabled:opacity-25 flex items-center justify-center cursor-pointer">
                                <span class="material-symbols-outlined text-sm">arrow_upward</span>
                            </button>
                            <button type="button" data-pl-move="down" data-idx="${idx}" aria-label="Move down" ${idx === selectedItems.length - 1 ? "disabled" : ""}
                                class="w-7 h-7 rounded bg-white/5 hover:bg-white/15 disabled:opacity-25 flex items-center justify-center cursor-pointer">
                                <span class="material-symbols-outlined text-sm">arrow_downward</span>
                            </button>
                            <button type="button" data-pl-remove="${idx}" aria-label="Remove track"
                                class="w-7 h-7 rounded bg-red-500/10 hover:bg-red-500/25 text-red-300 flex items-center justify-center cursor-pointer">
                                <span class="material-symbols-outlined text-sm">close</span>
                            </button>
                        </div>
                    </div>
                `;
            })
            .join("");
    }

    function renderTrackResults() {
        if (!trackResultsEl) return;
        const chosenIds = new Set(selectedItems.map((t) => t.id));
        const q = trackSearch.trim().toLowerCase();

        const filtered = approvedTracks.filter((t) => {
            if (trackMediaFilter !== "all" && t.mediaType !== trackMediaFilter) return false;
            if (!t.streamUrl) return false;
            if (q) {
                const hay = `${t.title || ""} ${t.artist || ""} ${(t.tags || []).join(" ")} ${t.year || ""}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        if (filtered.length === 0) {
            trackResultsEl.innerHTML = `<p class="text-xs text-white/40 text-center py-8">No matching approved tracks.</p>`;
            return;
        }

        trackResultsEl.innerHTML = filtered
            .slice(0, 80)
            .map((track) => {
                const isAdded = chosenIds.has(track.id);
                const isVideo = track.mediaType === "video";
                const dur = Number.isFinite(track.duration) && track.duration > 0 ? formatTime(track.duration) : "—";
                return `
                    <div class="flex items-center gap-2.5 p-2 rounded-md bg-surface-container border border-white/5 ${
                        isAdded ? "opacity-50" : "hover:border-primary/35"
                    }">
                        <div class="min-w-0 flex-1">
                            <div class="flex items-center gap-1.5 min-w-0">
                                <span class="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider flex-shrink-0 ${
                                    isVideo ? "bg-sky-500/20 text-sky-300" : "bg-white/10 text-white/70"
                                }">${isVideo ? "Video" : "Audio"}</span>
                                <span class="text-xs font-medium text-white truncate">${escapeHtml(track.title)}</span>
                            </div>
                            <div class="text-[10px] text-white/45 truncate">${escapeHtml(track.artist)}${track.year ? ` · ${track.year}` : ""} · ${dur}</div>
                        </div>
                        <button type="button" data-pl-add="${track.id}" ${isAdded ? "disabled" : ""}
                            class="px-2.5 py-1 rounded text-[10px] font-bold uppercase tracking-wider flex-shrink-0 cursor-pointer ${
                                isAdded
                                    ? "bg-white/5 text-white/40 cursor-default"
                                    : "bg-primary/20 text-primary hover:bg-primary hover:text-black border border-primary/30"
                            }">
                            ${isAdded ? "Added" : "Add"}
                        </button>
                    </div>
                `;
            })
            .join("");
    }

    function renderEditorsList() {
        if (!editorsListEl || !isAdmin()) return;
        const q = editorsSearch.trim().toLowerCase();
        const filtered = allUsers.filter((u) => {
            if (!q) return true;
            return `${u.name || ""} ${u.email || ""}`.toLowerCase().includes(q);
        });

        if (filtered.length === 0) {
            editorsListEl.innerHTML = `<p class="text-xs text-white/40 col-span-full py-4 text-center">No matching users.</p>`;
            return;
        }

        editorsListEl.innerHTML = filtered
            .map((u) => {
                const checked = selectedEditorIds.has(u.id);
                const roleTag = u.role === "admin" ? "Admin" : u.isImported ? "Imported" : "Student";
                return `
                    <label class="flex items-center gap-2.5 p-2 rounded-md bg-surface-container border ${
                        checked ? "border-primary/50 bg-primary/10" : "border-white/10"
                    } cursor-pointer">
                        <input type="checkbox" data-pl-editor="${u.id}" ${checked ? "checked" : ""} class="accent-primary flex-shrink-0" />
                        <div class="min-w-0 flex-1">
                            <div class="text-xs font-bold text-white truncate">${escapeHtml(u.name)}</div>
                            <div class="text-[10px] text-white/45 truncate">${escapeHtml(u.email)} · ${roleTag}</div>
                        </div>
                    </label>
                `;
            })
            .join("");
    }

    async function loadPickerData() {
        const requests = [apiGet("/api/tracks?limit=500")];
        if (isAdmin()) {
            requests.push(apiGet("/api/admin/users"));
        }
        const [tracksRes, usersRes] = await Promise.all(requests);
        approvedTracks = tracksRes?.tracks || [];
        if (usersRes?.users) {
            allUsers = usersRes.users;
        }
        renderTrackResults();
        if (isAdmin()) {
            renderEditorsList();
        }
    }

    function openDialogCommon() {
        const admin = isAdmin();
        if (editorsWrap) {
            editorsWrap.classList.toggle("hidden", !admin);
            editorsWrap.classList.toggle("is-open", admin);
        }
        trackMediaFilter = "all";
        trackSearch = "";
        editorsSearch = "";
        if (trackSearchInput) trackSearchInput.value = "";
        if (editorsSearchInput) editorsSearchInput.value = "";
        trackFilterEl?.querySelectorAll("[data-pl-media]").forEach((btn) => {
            const active = btn.dataset.plMedia === "all";
            btn.className = `px-2 py-0.5 rounded text-[10px] font-bold uppercase cursor-pointer ${
                active ? "bg-primary text-black" : "text-white/65 hover:text-white"
            }`;
        });
    }

    async function openCreate() {
        if (!isAdmin()) return;
        mode = "create";
        editingPlaylistId = null;
        selectedItems = [];
        selectedEditorIds = new Set();
        form?.reset();
        if (titleHeading) titleHeading.textContent = "New Kiosk Playlist";
        if (saveBtn) saveBtn.textContent = "Create Playlist";
        if (gapInput) gapInput.value = "4";
        if (publicCheckbox) publicCheckbox.checked = true;
        deleteBtn?.classList.add("hidden");
        copyLinkBtn?.classList.add("hidden");
        openDialogCommon();
        renderSelectedItems();
        dialog?.showModal();
        try {
            await loadPickerData();
        } catch (err) {
            showToast(err.message || "Failed to load tracks.", "error");
        }
    }

    async function openEdit(playlistId) {
        mode = "edit";
        editingPlaylistId = Number(playlistId);
        selectedItems = [];
        selectedEditorIds = new Set();
        form?.reset();
        if (titleHeading) titleHeading.textContent = "Edit Kiosk Playlist";
        if (saveBtn) saveBtn.textContent = "Save Playlist";
        deleteBtn?.classList.toggle("hidden", !isAdmin());
        copyLinkBtn?.classList.remove("hidden");
        openDialogCommon();
        renderSelectedItems();
        dialog?.showModal();

        try {
            const [plRes] = await Promise.all([apiGet(`/api/playlists/${editingPlaylistId}`), loadPickerData()]);
            const pl = plRes.playlist;
            if (titleInput) titleInput.value = pl.title || "";
            if (descInput) descInput.value = pl.description || "";
            if (gapInput) gapInput.value = String(pl.preloadGapSec || 4);
            if (publicCheckbox) publicCheckbox.checked = Boolean(pl.isPublic);
            selectedItems = Array.isArray(pl.tracks) ? [...pl.tracks] : [];
            selectedEditorIds = new Set((pl.editors || []).map((e) => e.id));
            renderSelectedItems();
            renderTrackResults();
            if (isAdmin()) {
                renderEditorsList();
            }
        } catch (err) {
            showToast(err.message || "Failed to load playlist.", "error");
            dialog?.close();
        }
    }

    // Event wiring
    closeBtn?.addEventListener("click", () => dialog?.close());
    footerCancelBtn?.addEventListener("click", () => dialog?.close());

    copyLinkBtn?.addEventListener("click", async () => {
        if (!editingPlaylistId) return;
        const url = `${window.location.origin}${window.location.pathname}#kiosk/${editingPlaylistId}`;
        try {
            await navigator.clipboard.writeText(url);
            showToast("Kiosk playlist link copied.", "info");
        } catch {
            showToast(`Kiosk link: #kiosk/${editingPlaylistId}`, "info");
        }
    });

    deleteBtn?.addEventListener("click", async () => {
        if (!editingPlaylistId || !isAdmin()) return;
        if (!window.confirm("Delete this playlist? Tracks themselves will NOT be deleted.")) return;
        try {
            await apiDelete(`/api/playlists/${editingPlaylistId}`);
            dialog?.close();
            showToast("Playlist deleted.", "info");
            onDeleted?.(editingPlaylistId);
        } catch (err) {
            showToast(err.message || "Failed to delete playlist.", "error");
        }
    });

    trackFilterEl?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-pl-media]");
        if (!btn) return;
        trackMediaFilter = btn.dataset.plMedia || "all";
        trackFilterEl.querySelectorAll("[data-pl-media]").forEach((el) => {
            const active = el.dataset.plMedia === trackMediaFilter;
            el.className = `px-2 py-0.5 rounded text-[10px] font-bold uppercase cursor-pointer ${
                active ? "bg-primary text-black" : "text-white/65 hover:text-white"
            }`;
        });
        renderTrackResults();
    });

    trackSearchInput?.addEventListener("input", (e) => {
        trackSearch = e.target.value || "";
        renderTrackResults();
    });

    editorsSearchInput?.addEventListener("input", (e) => {
        editorsSearch = e.target.value || "";
        renderEditorsList();
    });

    trackResultsEl?.addEventListener("click", (e) => {
        const addBtn = e.target.closest("[data-pl-add]");
        if (!addBtn) return;
        const id = Number(addBtn.dataset.plAdd);
        if (selectedItems.some((t) => t.id === id)) return;
        const track = approvedTracks.find((t) => t.id === id);
        if (!track) return;
        selectedItems.push(track);
        renderSelectedItems();
        renderTrackResults();
    });

    itemsListEl?.addEventListener("click", (e) => {
        const removeBtn = e.target.closest("[data-pl-remove]");
        if (removeBtn) {
            const idx = Number(removeBtn.dataset.plRemove);
            selectedItems.splice(idx, 1);
            renderSelectedItems();
            renderTrackResults();
            return;
        }
        const moveBtn = e.target.closest("[data-pl-move]");
        if (moveBtn) {
            const idx = Number(moveBtn.dataset.idx);
            const dir = moveBtn.dataset.plMove === "up" ? -1 : 1;
            const target = idx + dir;
            if (target < 0 || target >= selectedItems.length) return;
            const [moved] = selectedItems.splice(idx, 1);
            selectedItems.splice(target, 0, moved);
            renderSelectedItems();
        }
    });

    itemsListEl?.addEventListener("dragstart", (e) => {
        const row = e.target.closest("[data-pl-item-idx]");
        if (!row) return;
        dragFromIndex = Number(row.dataset.plItemIdx);
        e.dataTransfer.effectAllowed = "move";
    });

    itemsListEl?.addEventListener("dragover", (e) => {
        if (dragFromIndex === null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
    });

    itemsListEl?.addEventListener("drop", (e) => {
        if (dragFromIndex === null) return;
        e.preventDefault();
        const row = e.target.closest("[data-pl-item-idx]");
        if (!row) {
            dragFromIndex = null;
            return;
        }
        const toIndex = Number(row.dataset.plItemIdx);
        if (Number.isInteger(toIndex) && toIndex !== dragFromIndex) {
            const [moved] = selectedItems.splice(dragFromIndex, 1);
            selectedItems.splice(toIndex, 0, moved);
            renderSelectedItems();
        }
        dragFromIndex = null;
    });

    itemsListEl?.addEventListener("dragend", () => {
        dragFromIndex = null;
    });

    editorsListEl?.addEventListener("change", (e) => {
        const cb = e.target.closest("[data-pl-editor]");
        if (!cb) return;
        const uid = Number(cb.dataset.plEditor);
        if (cb.checked) selectedEditorIds.add(uid);
        else selectedEditorIds.delete(uid);
        renderEditorsList();
    });

    form?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = titleInput?.value.trim() || "";
        if (!title) {
            showToast("Playlist title is required.", "error");
            return;
        }
        const payload = {
            title,
            description: descInput?.value.trim() || "",
            isPublic: Boolean(publicCheckbox?.checked),
            preloadGapSec: Math.min(10, Math.max(2, Math.round(Number(gapInput?.value) || 4))),
            trackIds: selectedItems.map((t) => t.id),
        };
        if (isAdmin()) {
            payload.editorIds = Array.from(selectedEditorIds);
        }

        if (saveBtn) saveBtn.disabled = true;
        try {
            const res =
                mode === "edit" && editingPlaylistId
                    ? await apiPatch(`/api/playlists/${editingPlaylistId}`, payload)
                    : await apiPost("/api/playlists", payload);
            dialog?.close();
            showToast(mode === "edit" ? "Playlist saved." : "Playlist created.", "success");
            onSaved?.(res.playlist);
        } catch (err) {
            showToast(err.message || "Failed to save playlist.", "error");
        } finally {
            if (saveBtn) saveBtn.disabled = false;
        }
    });

    return { openCreate, openEdit };
}
