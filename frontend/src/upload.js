import { apiPatch, apiUploadWithProgress } from "./api.js";
import { showToast } from "./auth.js";

const SUGGESTED_TAGS = ["Music Concrete", "Soundscape", "Field Recording", "Acousmatic", "Social", "Political", "Environmental"];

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

    let mode = "create"; // "create" | "edit"
    let editingTrackId = null;
    let sourceType = "file"; // "file" | "gdrive"
    let measuredClientLufs = null;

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
                lufsPreviewEl.textContent = `Estimated loudness: ${lufs.toFixed(1)} LUFS (server verifies via EBU R128)`;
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

        SUGGESTED_TAGS.forEach((tag) => {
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

    tagsInput?.addEventListener("input", renderSuggestedTagButtons);
    tabFileBtn?.addEventListener("click", () => setSourceType("file"));
    tabGdriveBtn?.addEventListener("click", () => setSourceType("gdrive"));
    cancelBtn?.addEventListener("click", () => dialog?.close());

    function resetProgress() {
        progressWrap?.classList.add("hidden");
        if (progressBar) progressBar.style.width = "0%";
        if (progressText) progressText.textContent = "0%";
    }

    function openCreate() {
        mode = "create";
        editingTrackId = null;
        measuredClientLufs = null;
        form?.reset();
        resetProgress();
        lufsPreviewEl?.classList.add("hidden");
        if (heading) heading.textContent = "Submit Track";
        if (submitBtn) submitBtn.textContent = "Submit Track";
        sourceTabs?.classList.remove("hidden");
        setSourceType("file");
        if (yearInput) yearInput.value = String(new Date().getFullYear());
        if (tagsInput) tagsInput.value = "Music Concrete, Soundscape";
        renderSuggestedTagButtons();

        const user = getUser?.();
        const isAdmin = user?.role === "admin";
        adminPublishWrap?.classList.toggle("hidden", !isAdmin);
        if (adminPublishCheckbox) adminPublishCheckbox.checked = false;

        dialog?.showModal();
    }

    function openEdit(track) {
        mode = "edit";
        editingTrackId = track.id;
        measuredClientLufs = null;
        form?.reset();
        resetProgress();
        lufsPreviewEl?.classList.add("hidden");
        if (heading) heading.textContent = "Edit Track Metadata";
        if (submitBtn) submitBtn.textContent = "Save Changes";
        sourceTabs?.classList.add("hidden");
        filePanel?.classList.add("hidden");
        gdrivePanel?.classList.add("hidden");
        adminPublishWrap?.classList.add("hidden");

        titleInput.value = track.title || "";
        yearInput.value = track.year || new Date().getFullYear();
        tagsInput.value = (track.tags || []).join(", ");
        descInput.value = track.description || "";
        renderSuggestedTagButtons();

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

                await apiPatch(`/api/tracks/${editingTrackId}`, formData);
                dialog.close();
                showToast("Track updated.", "success");
                onTrackSaved?.();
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

            if (sourceType === "file") {
                progressWrap?.classList.remove("hidden");
            }

            const result = await apiUploadWithProgress("/api/tracks", formData, (pct) => {
                if (progressBar) progressBar.style.width = `${pct}%`;
                if (progressText) progressText.textContent = pct < 100 ? `Uploading ${pct}%` : "Processing audio…";
            });

            dialog.close();
            const isApproved = result.track?.status === "approved";
            showToast(
                isApproved
                    ? "Track submitted and processing."
                    : "Uploaded! Your track is processing and will go live after instructor approval.",
                "success",
            );
            onTrackSaved?.(result.track);
        } catch (err) {
            showToast(err.message, "error");
        } finally {
            submitBtn.disabled = false;
        }
    });

    return { openCreate, openEdit };
}
