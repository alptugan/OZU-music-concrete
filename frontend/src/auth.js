import { apiGet, apiPatch, apiPost } from "./api.js";
import { escapeHtml } from "./songRenderer.js";

function getToastHost() {
    const openDialogs = document.querySelectorAll("dialog[open]");
    const topDialog = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null;
    if (topDialog) {
        let host = topDialog.querySelector("[data-dialog-toast-host]");
        if (!host) {
            host = document.createElement("div");
            host.dataset.dialogToastHost = "true";
            host.className =
                "fixed top-5 left-1/2 -translate-x-1/2 z-[100] flex flex-col items-center gap-2 pointer-events-none w-[min(92vw,28rem)]";
            topDialog.appendChild(host);
        }
        return host;
    }
    return document.getElementById("toast-container");
}

export function showToast(message, type = "info") {
    const container = getToastHost();
    if (!container) return;

    const toast = document.createElement("div");
    const colorCls =
        type === "error"
            ? "bg-red-950/95 border-red-500/40 text-red-100"
            : type === "success"
              ? "bg-emerald-950/95 border-emerald-500/40 text-emerald-100"
              : "bg-surface-container border-white/15 text-white";

    toast.className = `pointer-events-auto px-4 py-3 rounded-lg border shadow-2xl text-sm backdrop-blur-md transition-all duration-300 max-w-md ${colorCls}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = "0";
        setTimeout(() => toast.remove(), 300);
    }, 4500);
}

export async function fetchAuthState() {
    return apiGet("/api/auth/me");
}

export function initAuthUi({ authState, onUserUpdated, onOpenUpload, onNavigate }) {
    const authControls = document.getElementById("auth-controls");
    const navMyTracks = document.getElementById("nav-my-tracks");
    const navAdmin = document.getElementById("nav-admin");
    const mobileMyTracks = document.getElementById("mobile-my-tracks");
    const mobileAdmin = document.getElementById("mobile-admin");

    const profileDialog = document.getElementById("profile-dialog");
    const profileForm = document.getElementById("profile-form");
    const profileNameInput = document.getElementById("profile-name");
    const profileBioInput = document.getElementById("profile-bio");
    const profileEmailLabel = document.getElementById("profile-email");
    const profileAvatarInput = document.getElementById("profile-avatar");
    const profileAvatarSlot = document.getElementById("profile-avatar-slot");
    const logoutBtn = document.getElementById("logout-btn");
    const profileCancelBtn = document.getElementById("profile-cancel-btn");

    const devDialog = document.getElementById("dev-login-dialog");
    const devForm = document.getElementById("dev-login-form");
    const devCancelBtn = document.getElementById("dev-login-cancel-btn");

    // Check URL auth_error query param once
    const urlParams = new URLSearchParams(window.location.search);
    const authError = urlParams.get("auth_error");
    if (authError) {
        if (authError === "domain_not_allowed") {
            showToast("Only @ozu.edu.tr / @ozyegin.edu.tr Google accounts are permitted to sign in.", "error");
        } else {
            showToast(`Sign-in failed (${authError}). Please try again.`, "error");
        }
        urlParams.delete("auth_error");
        const nextUrl = `${window.location.pathname}${urlParams.toString() ? `?${urlParams}` : ""}`;
        window.history.replaceState({}, "", nextUrl);
    }

    function renderControls(state) {
        const { user, authEnabled, devAuthEnabled } = state;

        const isLoggedIn = Boolean(user);
        const isAdmin = user?.role === "admin";

        if (navMyTracks) navMyTracks.classList.toggle("hidden", !isLoggedIn);
        if (mobileMyTracks) mobileMyTracks.classList.toggle("hidden", !isLoggedIn);
        if (navAdmin) navAdmin.classList.toggle("hidden", !isAdmin);
        if (mobileAdmin) mobileAdmin.classList.toggle("hidden", !isAdmin);

        if (!authControls) return;

        if (!isLoggedIn) {
            const googleBtn = authEnabled
                ? `<a href="/api/auth/google" class="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-primary text-black text-xs font-bold uppercase tracking-wider hover:brightness-110 transition-all">
                     <span class="material-symbols-outlined text-base">login</span>
                     <span class="hidden sm:inline">Sign in with ÖZÜ</span>
                     <span class="sm:hidden">Sign in</span>
                   </a>`
                : "";

            const devBtn = devAuthEnabled
                ? `<button id="open-dev-login-btn" type="button" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white/10 hover:bg-white/15 text-white text-xs font-bold uppercase tracking-wider transition-all cursor-pointer">
                     Dev Login
                   </button>`
                : "";

            authControls.innerHTML = `${googleBtn}${devBtn}`;

            const openDevBtn = document.getElementById("open-dev-login-btn");
            if (openDevBtn && devDialog) {
                openDevBtn.addEventListener("click", () => devDialog.showModal());
            }
            return;
        }

        const initials = (user.name || "U").slice(0, 1).toUpperCase();
        const avatarHtml = user.avatarUrl
            ? `<img src="${escapeHtml(user.avatarUrl)}" alt="${escapeHtml(user.name)}" class="w-8 h-8 rounded-full object-cover border border-white/15" />`
            : `<div class="w-8 h-8 rounded-full bg-primary/20 text-primary border border-primary/30 flex items-center justify-center text-xs font-black">${escapeHtml(initials)}</div>`;

        authControls.innerHTML = `
          <button id="open-upload-btn" type="button" class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-primary text-black text-xs font-bold uppercase tracking-wider hover:brightness-110 transition-all cursor-pointer">
            <span class="material-symbols-outlined text-base">add</span>
            <span class="hidden sm:inline">Submit Track</span>
          </button>
          <button id="open-profile-btn" type="button" class="inline-flex items-center gap-2 px-2 py-1 rounded-full hover:bg-white/5 transition-colors cursor-pointer" title="Profile & Account">
            ${avatarHtml}
            <span class="hidden lg:inline text-xs font-medium text-white/80 max-w-32 truncate">${escapeHtml(user.name)}</span>
          </button>
        `;

        document.getElementById("open-upload-btn")?.addEventListener("click", () => {
            onOpenUpload?.();
        });

        document.getElementById("open-profile-btn")?.addEventListener("click", () => {
            openProfileModal(state.user);
        });
    }

    function openProfileModal(user) {
        if (!profileDialog || !user) return;
        if (profileEmailLabel) profileEmailLabel.textContent = user.email || "";
        if (profileNameInput) profileNameInput.value = user.name || "";
        if (profileBioInput) profileBioInput.value = user.bio || "";
        if (profileAvatarInput) profileAvatarInput.value = "";
        if (profileAvatarSlot) {
            profileAvatarSlot.innerHTML = "";
            if (user.avatarUrl) {
                const img = document.createElement("img");
                img.src = user.avatarUrl;
                img.alt = user.name || "Your avatar";
                img.className = "w-full h-full object-cover";
                profileAvatarSlot.appendChild(img);
                profileAvatarSlot.classList.remove("hidden");
            } else {
                profileAvatarSlot.classList.add("hidden");
            }
        }
        profileDialog.showModal();
    }

    profileAvatarInput?.addEventListener("change", () => {
        const file = profileAvatarInput.files?.[0];
        if (file && profileAvatarSlot) {
            profileAvatarSlot.innerHTML = "";
            const img = document.createElement("img");
            img.src = URL.createObjectURL(file);
            img.alt = "Selected avatar preview";
            img.className = "w-full h-full object-cover";
            profileAvatarSlot.appendChild(img);
            profileAvatarSlot.classList.remove("hidden");
        }
    });

    profileCancelBtn?.addEventListener("click", () => profileDialog?.close());

    profileForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const formData = new FormData();
        formData.append("name", profileNameInput.value.trim());
        formData.append("bio", profileBioInput.value.trim());
        if (profileAvatarInput.files?.[0]) {
            formData.append("avatar", profileAvatarInput.files[0]);
        }

        try {
            const data = await apiPatch("/api/users/me", formData);
            authState.user = data.user;
            renderControls(authState);
            profileDialog.close();
            showToast("Profile updated.", "success");
            onUserUpdated?.(data.user);
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    logoutBtn?.addEventListener("click", async () => {
        try {
            await apiPost("/api/auth/logout", {});
            authState.user = null;
            profileDialog?.close();
            renderControls(authState);
            showToast("Signed out.", "info");
            onUserUpdated?.(null);
            onNavigate?.("feed");
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    devCancelBtn?.addEventListener("click", () => devDialog?.close());
    devForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const email = document.getElementById("dev-login-email").value.trim();
        const name = document.getElementById("dev-login-name").value.trim();
        const role = document.getElementById("dev-login-role").value;

        try {
            const data = await apiPost("/api/auth/dev-login", { email, name, role });
            authState.user = data.user;
            devDialog.close();
            renderControls(authState);
            showToast(`Signed in as ${data.user.name}`, "success");
            onUserUpdated?.(data.user);
        } catch (err) {
            showToast(err.message, "error");
        }
    });

    renderControls(authState);

    return {
        refreshControls: () => renderControls(authState),
    };
}
