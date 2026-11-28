import { apiDelete, apiGet, apiPost } from "./api.js";
import { showToast } from "./auth.js";
import { destroyAllPlayers, initPlayer, togglePlay, toggleSpectrogram } from "./player.js";
import { escapeHtml, renderSongCard } from "./songRenderer.js";

const STATUS_TABS = [
    { key: "pending", label: "Pending" },
    { key: "approved", label: "Approved" },
    { key: "rejected", label: "Rejected" },
    { key: "processing", label: "Processing" },
    { key: "failed", label: "Failed" },
];

export function initAdminView({ onEditTrack, onArchiveChanged, onPendingCountChanged, onViewUserProfile }) {
    const section = document.getElementById("admin-section");
    const sectionTitle = document.getElementById("admin-section-title");
    const sectionSubtitle = document.getElementById("admin-section-subtitle");

    const tabQueueBtn = document.getElementById("admin-tab-queue");
    const tabUsersBtn = document.getElementById("admin-tab-users");
    const usersCountBadge = document.getElementById("admin-users-count");
    const backfillLufsBtn = document.getElementById("admin-backfill-lufs-btn");

    const queuePanel = document.getElementById("admin-queue-panel");
    const tabsEl = document.getElementById("admin-status-tabs");
    const listEl = document.getElementById("admin-track-list");
    const emptyEl = document.getElementById("admin-empty");

    const usersPanel = document.getElementById("admin-users-panel");
    const usersSearchInput = document.getElementById("admin-users-search");
    const usersFilterTabs = document.getElementById("admin-users-filter-tabs");
    const usersListEl = document.getElementById("admin-users-list");
    const usersEmptyEl = document.getElementById("admin-users-empty");

    const rejectDialog = document.getElementById("reject-dialog");
    const rejectForm = document.getElementById("reject-form");
    const rejectNoteInput = document.getElementById("reject-note-input");
    const rejectCancelBtn = document.getElementById("reject-cancel-btn");

    let activePanel = "queue"; // "queue" | "users"
    let activeStatus = "pending";
    let currentTracks = [];
    let allUsers = [];
    let userFilter = "all";
    let userSearch = "";
    let rejectingTrackId = null;

    rejectCancelBtn?.addEventListener("click", () => rejectDialog?.close());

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

    function switchAdminPanel(panel) {
        activePanel = panel;
        const isQueue = panel === "queue";

        queuePanel?.classList.toggle("hidden", !isQueue);
        usersPanel?.classList.toggle("hidden", isQueue);

        if (tabQueueBtn && tabUsersBtn) {
            tabQueueBtn.className = `px-4 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer ${
                isQueue ? "bg-primary text-black" : "text-white/70 hover:text-white"
            }`;
            tabUsersBtn.className = `px-4 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer flex items-center gap-1.5 ${
                !isQueue ? "bg-primary text-black" : "text-white/70 hover:text-white"
            }`;
        }

        if (sectionTitle) sectionTitle.textContent = isQueue ? "Review Queue" : "Registered Users";
        if (sectionSubtitle) {
            sectionSubtitle.textContent = isQueue
                ? "Listen to student submissions, inspect spectrograms, and approve tracks to publish them to the archive."
                : "All student and instructor accounts stored in the archive database.";
        }

        if (isQueue) {
            loadQueue();
        } else {
            destroyAllPlayers();
            loadUsers();
        }
    }

    tabQueueBtn?.addEventListener("click", () => switchAdminPanel("queue"));
    tabUsersBtn?.addEventListener("click", () => switchAdminPanel("users"));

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
                loadQueue();
            });
            tabsEl.appendChild(btn);
        });
    }

    async function loadQueue() {
        if (!section || !listEl) return;
        destroyAllPlayers();
        listEl.innerHTML = "";
        emptyEl?.classList.add("hidden");

        try {
            const data = await apiGet(`/api/admin/tracks?status=${encodeURIComponent(activeStatus)}`);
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

                const actionsHtml = `
                    ${approveBtn}
                    ${rejectBtn}
                    ${retryBtn}
                    <button type="button" data-admin-edit="${track.id}" class="px-3 py-1.5 rounded bg-white/5 text-white/80 border border-white/10 hover:bg-white/10 text-xs font-bold uppercase tracking-wider cursor-pointer">Edit</button>
                    ${originalLink}
                    <button type="button" data-admin-delete="${track.id}" class="px-3 py-1.5 rounded bg-red-500/15 text-red-300 border border-red-500/25 hover:bg-red-500/25 text-xs font-bold uppercase tracking-wider cursor-pointer">Delete</button>
                `;

                renderSongCard(track, listEl, {
                    showStatus: true,
                    showAdminMeta: true,
                    actionsHtml,
                    idPrefix: "",
                });
            });

            currentTracks.forEach((track) => {
                if (track.streamUrl && track.status !== "processing" && track.status !== "failed") {
                    initPlayer(track, `#admin-track-list #waveform-${track.id}`);
                }
            });
        } catch (err) {
            showToast(err.message, "error");
        }
    }

    function renderUsersList() {
        if (!usersListEl) return;
        usersListEl.innerHTML = "";

        const filtered = allUsers.filter((u) => {
            if (userFilter === "registered" && u.isImported) return false;
            if (userFilter === "imported" && !u.isImported) return false;
            if (userSearch) {
                const q = userSearch;
                return (
                    (u.name || "").toLowerCase().includes(q) ||
                    (u.email || "").toLowerCase().includes(q)
                );
            }
            return true;
        });

        usersEmptyEl?.classList.toggle("hidden", filtered.length > 0);

        filtered.forEach((u) => {
            const row = document.createElement("div");
            row.className =
                "p-4 rounded-lg bg-surface-container-low border border-white/5 flex flex-col sm:flex-row sm:items-center justify-between gap-4";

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
                : `<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] uppercase tracking-wider font-bold">Google OZU</span>`;

            row.innerHTML = `
                <div class="flex items-center gap-3.5 min-w-0">
                    ${avatarHtml}
                    <div class="min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                            <button type="button" data-admin-user-id="${u.id}" class="font-headline font-bold text-white hover:text-primary transition-colors text-left truncate cursor-pointer">${escapeHtml(u.name)}</button>
                            ${roleBadge}
                            ${sourceBadge}
                        </div>
                        <p class="text-xs text-white/50 truncate">${escapeHtml(u.email)}</p>
                    </div>
                </div>
                <div class="flex items-center gap-4 text-xs font-mono text-white/60 flex-shrink-0">
                    <span title="Approved tracks"><strong class="text-emerald-300">${u.approvedTracks ?? 0}</strong> approved</span>
                    <span title="Pending tracks"><strong class="text-primary">${u.pendingTracks ?? 0}</strong> pending</span>
                    <span title="Total tracks"><strong class="text-white">${u.totalTracks ?? 0}</strong> total</span>
                </div>
            `;
            usersListEl.appendChild(row);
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

    usersSearchInput?.addEventListener("input", (e) => {
        userSearch = e.target.value.toLowerCase().trim();
        renderUsersList();
    });

    usersFilterTabs?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-user-filter]");
        if (!btn) return;
        userFilter = btn.dataset.userFilter;
        usersFilterTabs.querySelectorAll(".user-filter-btn").forEach((el) => {
            const active = el.dataset.userFilter === userFilter;
            el.className = `user-filter-btn px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider cursor-pointer ${
                active
                    ? "bg-primary text-black"
                    : "bg-surface-container text-white/70 border border-white/10"
            }`;
        });
        renderUsersList();
    });

    usersListEl?.addEventListener("click", (e) => {
        const userBtn = e.target.closest("[data-admin-user-id]");
        if (userBtn) {
            onViewUserProfile?.(Number(userBtn.dataset.adminUserId));
        }
    });

    listEl?.addEventListener("click", async (e) => {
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

        const approveBtn = e.target.closest("[data-admin-approve]");
        if (approveBtn) {
            const id = Number(approveBtn.dataset.adminApprove);
            try {
                await apiPost(`/api/admin/tracks/${id}/approve`, {});
                showToast("Track approved and published.", "success");
                await loadQueue();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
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

        const deleteBtn = e.target.closest("[data-admin-delete]");
        if (deleteBtn) {
            const id = Number(deleteBtn.dataset.adminDelete);
            if (!window.confirm("Permanently delete this track and its audio files?")) return;
            try {
                await apiDelete(`/api/tracks/${id}`);
                showToast("Track deleted.", "info");
                await loadQueue();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
        }
    });

    async function load() {
        await loadUsers();
        if (activePanel === "queue") {
            await loadQueue();
        }
    }

    async function refreshPendingBadge() {
        try {
            const data = await apiGet("/api/admin/tracks?status=pending");
            onPendingCountChanged?.(data.counts?.pending || 0);
        } catch {
            // ignore
        }
    }

    return { load, refreshPendingBadge };
}
