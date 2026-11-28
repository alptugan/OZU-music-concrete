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

export function initAdminView({ onEditTrack, onArchiveChanged, onPendingCountChanged }) {
    const section = document.getElementById("admin-section");
    const tabsEl = document.getElementById("admin-status-tabs");
    const listEl = document.getElementById("admin-track-list");
    const emptyEl = document.getElementById("admin-empty");

    const rejectDialog = document.getElementById("reject-dialog");
    const rejectForm = document.getElementById("reject-form");
    const rejectNoteInput = document.getElementById("reject-note-input");
    const rejectCancelBtn = document.getElementById("reject-cancel-btn");

    let activeStatus = "pending";
    let currentTracks = [];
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
            await load();
            onArchiveChanged?.();
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    function renderTabs(counts) {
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
                load();
            });
            tabsEl.appendChild(btn);
        });
    }

    async function load() {
        if (!section || !listEl) return;
        destroyAllPlayers();
        listEl.innerHTML = "";
        emptyEl?.classList.add("hidden");

        try {
            const data = await apiGet(`/api/admin/tracks?status=${encodeURIComponent(activeStatus)}`);
            currentTracks = data.tracks || [];
            renderTabs(data.counts);
            onPendingCountChanged?.(data.counts?.pending || 0);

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
                    initPlayer(track, `#waveform-${track.id}`);
                }
            });
        } catch (err) {
            showToast(err.message, "error");
        }
    }

    listEl?.addEventListener("click", async (e) => {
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
                await load();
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
                await load();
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
                await load();
                onArchiveChanged?.();
            } catch (err) {
                showToast(err.message, "error");
            }
        }
    });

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
