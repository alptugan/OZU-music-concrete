import { apiDelete, apiGet, apiPatch, apiPost, apiUploadWithProgress } from "./api.js";
import { showToast } from "./auth.js";
import { generatePseudoTitle } from "./pseudoTitle.js";

const DEFAULT_TAGS = [
    "Music Concrete",
    "Soundscape",
    "Field Recording",
    "Acousmatic",
    "Social",
    "Political",
    "Environmental",
];

const DAVINCI_TUTORIAL_URL = "https://www.youtube.com/watch?v=HSWdMz3Iwpc";

/**
 * Estimate integrated loudness (LUFS) in-browser using ITU-R BS.1770-4 K-weighting filters.
 */
async function measureFileLufsClient(file) {
    const maxClientBytes = 60 * 1024 * 1024;
    if (!file || file.size > maxClientBytes) return null;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!AudioCtx || !OfflineCtx) return null;

    const arrayBuffer = await file.arrayBuffer();
    const decodeCtx = new AudioCtx();
    let decoded;
    try {
        decoded = await decodeCtx.decodeAudioData(arrayBuffer);
    } finally {
        await decodeCtx.close().catch(() => {});
    }

    const offline = new OfflineCtx(decoded.numberOfChannels, decoded.length, decoded.sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;

    // Stage 1: +4 dB high-shelf at 1500 Hz
    const shelf = offline.createBiquadFilter();
    shelf.type = "highshelf";
    shelf.frequency.value = 1500;
    shelf.Q.value = Math.SQRT1_2;
    shelf.gain.value = 4.0;

    // Stage 2: 38 Hz high-pass
    const hp = offline.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 38;
    hp.Q.value = 0.5;

    source.connect(shelf);
    shelf.connect(hp);
    hp.connect(offline.destination);
    source.start(0);

    const kWeighted = await offline.startRendering();
    const blockSamples = Math.max(1, Math.floor(0.4 * kWeighted.sampleRate));
    const stepSamples = Math.max(1, Math.floor(0.1 * kWeighted.sampleRate));

    const channels = [];
    for (let ch = 0; ch < kWeighted.numberOfChannels; ch++) {
        channels.push(kWeighted.getChannelData(ch));
    }

    const blockEnergies = [];
    for (let start = 0; start + blockSamples <= kWeighted.length; start += stepSamples) {
        let sumEnergy = 0;
        for (let ch = 0; ch < channels.length; ch++) {
            const data = channels[ch];
            let sq = 0;
            for (let i = start; i < start + blockSamples; i++) {
                sq += data[i] * data[i];
            }
            const weight = ch >= 3 ? 1.41 : 1.0;
            sumEnergy += weight * (sq / blockSamples);
        }
        const loudness = -0.691 + 10 * Math.log10(Math.max(sumEnergy, 1e-12));
        if (loudness > -70) {
            blockEnergies.push(sumEnergy);
        }
    }

    if (blockEnergies.length === 0) return null;
    const meanAbs = blockEnergies.reduce((a, b) => a + b, 0) / blockEnergies.length;
    const relThreshold = -0.691 + 10 * Math.log10(Math.max(meanAbs, 1e-12)) - 10;

    const gated = blockEnergies.filter((e) => -0.691 + 10 * Math.log10(Math.max(e, 1e-12)) >= relThreshold);
    const finalEnergy = gated.length > 0 ? gated.reduce((a, b) => a + b, 0) / gated.length : meanAbs;
    const lufs = -0.691 + 10 * Math.log10(Math.max(finalEnergy, 1e-12));

    if (!Number.isFinite(lufs)) return null;
    return Math.round(lufs * 10) / 10;
}

export function initUploadModal({ getUser, onTrackSaved }) {
    const dialog = document.getElementById("upload-dialog");
    const form = document.getElementById("upload-form");
    const formFieldsWrap = document.getElementById("upload-form-fields");
    const heading = document.getElementById("upload-dialog-title");
    const cancelBtn = document.getElementById("upload-cancel-btn");
    const submitBtn = document.getElementById("upload-submit-btn");

    const sourceTabs = document.getElementById("upload-source-tabs");
    const tabFileBtn = document.getElementById("tab-source-file");
    const tabGdriveBtn = document.getElementById("tab-source-gdrive");
    const filePanel = document.getElementById("source-file-panel");
    const gdrivePanel = document.getElementById("source-gdrive-panel");

    const audioInput = document.getElementById("track-audio-input");
    const lufsPreviewEl = document.getElementById("upload-lufs-preview");
    const gdriveInput = document.getElementById("track-gdrive-input");
    const titleInput = document.getElementById("track-title-input");
    const pseudoTitleBtn = document.getElementById("track-pseudo-title-btn");
    const yearInput = document.getElementById("track-year-input");
    const tagsInput = document.getElementById("track-tags-input");
    const suggestedTagsEl = document.getElementById("suggested-tags");
    const descInput = document.getElementById("track-desc-input");
    const coverInput = document.getElementById("track-cover-input");
    const adminPublishWrap = document.getElementById("admin-publish-wrap");
    const adminPublishCheckbox = document.getElementById("track-publish-immediately");

    const progressWrap = document.getElementById("upload-progress-wrap");
    const progressBar = document.getElementById("upload-progress-bar");
    const progressText = document.getElementById("upload-progress-text");
    const formFooter = document.getElementById("upload-form-footer");

    const lufsGatePanel = document.getElementById("upload-lufs-gate");

    let mode = "create"; // "create" | "edit"
    let editingTrackId = null;
    let sourceType = "file"; // "file" | "gdrive"
    let measuredClientLufs = null;
    let availableTags = [...DEFAULT_TAGS];
    let pendingConfirmTrackId = null;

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
        measuredClientLufs = null;
        const file = audioInput.files?.[0];
        if (!file || !lufsPreviewEl) {
            lufsPreviewEl?.classList.add("hidden");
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

    function setSourceType(next) {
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

        availableTags.forEach((tag) => {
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

    tagsInput?.addEventListener("input", renderSuggestedTagButtons);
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
        await cleanupUnconfirmedIfNeeded();
        dialog?.close();
    });
    document.getElementById("upload-footer-cancel-btn")?.addEventListener("click", async () => {
        await cleanupUnconfirmedIfNeeded();
        dialog?.close();
    });
    dialog?.addEventListener("cancel", () => {
        cleanupUnconfirmedIfNeeded();
    });

    function resetProgress() {
        progressWrap?.classList.add("hidden");
        if (progressBar) progressBar.style.width = "0%";
        if (progressText) progressText.textContent = "0%";
    }

    function openCreate() {
        mode = "create";
        editingTrackId = null;
        measuredClientLufs = null;
        pendingConfirmTrackId = null;
        form?.reset();
        resetProgress();
        showFormView();
        lufsPreviewEl?.classList.add("hidden");
        if (heading) heading.textContent = "Submit Track";
        if (submitBtn) submitBtn.textContent = "Submit Track";
        sourceTabs?.classList.remove("hidden");
        setSourceType("file");
        if (yearInput) yearInput.value = String(new Date().getFullYear());
        if (tagsInput) tagsInput.value = "Music Concrete, Soundscape";
        refreshAvailableTags();

        const user = getUser?.();
        const isAdmin = user?.role === "admin";
        adminPublishWrap?.classList.toggle("hidden", !isAdmin);
        pseudoTitleBtn?.classList.toggle("hidden", !isAdmin);
        if (adminPublishCheckbox) adminPublishCheckbox.checked = false;

        dialog?.showModal();
    }

    function openEdit(track) {
        mode = "edit";
        editingTrackId = track.id;
        measuredClientLufs = null;
        pendingConfirmTrackId = null;
        form?.reset();
        resetProgress();
        showFormView();
        lufsPreviewEl?.classList.add("hidden");
        if (heading) heading.textContent = "Edit Track Metadata";
        if (submitBtn) submitBtn.textContent = "Save Changes";
        sourceTabs?.classList.add("hidden");
        filePanel?.classList.add("hidden");
        gdrivePanel?.classList.add("hidden");
        adminPublishWrap?.classList.add("hidden");
        pseudoTitleBtn?.classList.toggle("hidden", getUser?.()?.role !== "admin");

        titleInput.value = track.title || "";
        yearInput.value = track.year || new Date().getFullYear();
        tagsInput.value = (track.tags || []).join(", ");
        descInput.value = track.description || "";
        refreshAvailableTags();

        dialog?.showModal();
    }

    form?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = titleInput.value.trim();
        if (!title) {
            showToast("Please enter a track title.", "error");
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

                const res = await apiPatch(`/api/tracks/${editingTrackId}`, formData);
                dialog.close();
                showToast("Track updated.", "success");
                onTrackSaved?.({ action: "edit", track: res?.track || null });
                return;
            }

            // Create mode
            const formData = new FormData();
            formData.append("title", title);
            formData.append("year", yearInput.value.trim() || String(new Date().getFullYear()));
            formData.append("tags", tagsInput.value.trim());
            formData.append("description", descInput.value.trim());

            if (sourceType === "file") {
                const audioFile = audioInput.files?.[0];
                if (!audioFile) {
                    showToast("Please choose an audio file to upload.", "error");
                    return;
                }
                formData.append("audio", audioFile);
                if (measuredClientLufs !== null) {
                    formData.append("clientLufs", String(measuredClientLufs));
                }
            } else {
                const gdriveUrl = gdriveInput.value.trim();
                if (!gdriveUrl) {
                    showToast("Please paste a Google Drive share link.", "error");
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

            progressWrap?.classList.remove("hidden");
            if (progressBar) progressBar.style.width = sourceType === "file" ? "0%" : "100%";
            if (progressText) progressText.textContent = sourceType === "file" ? "Uploading 0%" : "Importing & measuring LUFS…";

            const createdRes = await apiUploadWithProgress("/api/tracks", formData, (pct) => {
                if (progressBar) progressBar.style.width = `${pct}%`;
                if (progressText) {
                    progressText.textContent = pct < 100 ? `Uploading ${pct}%` : "Processing audio & measuring LUFS…";
                }
            });

            if (progressText) progressText.textContent = "Measuring loudness (EBU R128)…";
            const finalStatus = await pollProcessingStatus(createdRes.track.id);

            if (finalStatus.status === "rejected_too_quiet") {
                showLufsGateError(finalStatus.lufs);
                return;
            }

            if (finalStatus.status === "awaiting_lufs_confirm") {
                showLufsGateConfirm(finalStatus.track);
                return;
            }

            dialog.close();
            const isApproved = finalStatus.track?.status === "approved";
            const lufsSuffix =
                typeof finalStatus.track?.lufs === "number" ? ` (${finalStatus.track.lufs.toFixed(1)} LUFS)` : "";
            showToast(
                isApproved
                    ? `Track published${lufsSuffix}.`
                    : `Uploaded${lufsSuffix}! It will go live after instructor approval.`,
                "success",
            );
            onTrackSaved?.(finalStatus.track);
        } catch (err) {
            showToast(err.message, "error");
        } finally {
            submitBtn.disabled = false;
        }
    });

    return { openCreate, openEdit };
}
