/**
 * API client helpers (same-origin cookie auth).
 */

async function handleResponse(res) {
    const contentType = res.headers.get("content-type") || "";
    let payload = null;
    if (contentType.includes("application/json")) {
        payload = await res.json().catch(() => null);
    }

    if (!res.ok) {
        const message = payload?.error || `Request failed (${res.status})`;
        const err = new Error(message);
        err.status = res.status;
        err.payload = payload;
        throw err;
    }

    return payload;
}

export async function apiGet(url) {
    const res = await fetch(url, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
    });
    return handleResponse(res);
}

export async function apiPost(url, body = {}) {
    const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
        },
        body: JSON.stringify(body),
    });
    return handleResponse(res);
}

export async function apiPatch(url, bodyOrFormData) {
    const isForm = bodyOrFormData instanceof FormData;
    const res = await fetch(url, {
        method: "PATCH",
        credentials: "same-origin",
        headers: isForm ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
        body: isForm ? bodyOrFormData : JSON.stringify(bodyOrFormData),
    });
    return handleResponse(res);
}

export async function apiDelete(url) {
    const res = await fetch(url, {
        method: "DELETE",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
    });
    return handleResponse(res);
}

/**
 * Upload FormData with progress callback using XMLHttpRequest.
 */
export function apiUploadWithProgress(url, formData, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url, true);
        xhr.withCredentials = true;
        xhr.setRequestHeader("Accept", "application/json");

        xhr.upload.addEventListener("progress", (e) => {
            if (e.lengthComputable && typeof onProgress === "function") {
                onProgress(Math.round((e.loaded / e.total) * 100));
            }
        });

        xhr.addEventListener("load", () => {
            let payload = null;
            try {
                payload = JSON.parse(xhr.responseText);
            } catch {
                payload = null;
            }
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(payload);
            } else {
                const err = new Error(payload?.error || `Upload failed (${xhr.status})`);
                err.status = xhr.status;
                reject(err);
            }
        });

        xhr.addEventListener("error", () => {
            reject(new Error("Network error during upload."));
        });

        xhr.addEventListener("abort", () => {
            reject(new Error("Upload cancelled."));
        });

        xhr.send(formData);
    });
}
