const VALID_ADMIN_PANELS = new Set(["queue", "users", "tags", "playlists"]);
const VALID_ADMIN_STATUSES = new Set(["pending", "approved", "featured", "rejected", "processing", "failed"]);

/**
 * Parse a location hash into normalized navigation state.
 */
export function parseRouteHash(rawHash = "") {
    const clean = String(rawHash || "")
        .replace(/^#\/?/, "")
        .replace(/\/+$/, "")
        .trim();

    const baseState = {
        view: "featured",
        profileUserId: null,
        videoId: null,
        playlistId: null,
        adminPanel: "queue",
        adminStatus: "pending",
    };

    if (!clean || clean === "featured") {
        return baseState;
    }

    const parts = clean.split("/").filter(Boolean);
    const head = parts[0]?.toLowerCase();

    if (head === "feed") {
        return { ...baseState, view: "feed" };
    }

    if (head === "videos") {
        return { ...baseState, view: "videos" };
    }

    if (head === "kiosk") {
        if (parts[1]) {
            const pid = Number(parts[1]);
            if (Number.isInteger(pid) && pid > 0) {
                return { ...baseState, view: "kiosk", playlistId: pid };
            }
        }
        return { ...baseState, view: "kiosk" };
    }

    if (head === "video" && parts[1]) {
        const vid = Number(parts[1]);
        if (Number.isInteger(vid) && vid > 0) {
            return { ...baseState, view: "video", videoId: vid };
        }
        return { ...baseState, view: "videos" };
    }

    if (head === "profile" && parts[1]) {
        const uid = Number(parts[1]);
        if (Number.isInteger(uid) && uid > 0) {
            return { ...baseState, view: "feed", profileUserId: uid };
        }
        return baseState;
    }

    if (head === "mine") {
        return { ...baseState, view: "mine" };
    }

    if (head === "admin") {
        const sub = parts[1]?.toLowerCase() || "queue";
        if (sub === "users" || sub === "tags" || sub === "playlists") {
            return { ...baseState, view: "admin", adminPanel: sub };
        }
        if (sub === "queue") {
            const st = parts[2]?.toLowerCase() || "pending";
            return {
                ...baseState,
                view: "admin",
                adminPanel: "queue",
                adminStatus: VALID_ADMIN_STATUSES.has(st) ? st : "pending",
            };
        }
        if (VALID_ADMIN_STATUSES.has(sub)) {
            return { ...baseState, view: "admin", adminPanel: "queue", adminStatus: sub };
        }
        return { ...baseState, view: "admin", adminPanel: "queue", adminStatus: "pending" };
    }

    return baseState;
}

/**
 * Serialize navigation state into a canonical location hash string.
 */
export function buildRouteHash({
    view = "featured",
    profileUserId = null,
    videoId = null,
    playlistId = null,
    adminPanel = "queue",
    adminStatus = "pending",
} = {}) {
    if (view === "admin") {
        const panel = VALID_ADMIN_PANELS.has(adminPanel) ? adminPanel : "queue";
        if (panel === "users") return "#admin/users";
        if (panel === "tags") return "#admin/tags";
        if (panel === "playlists") return "#admin/playlists";
        const status = VALID_ADMIN_STATUSES.has(adminStatus) ? adminStatus : "pending";
        return `#admin/queue/${status}`;
    }

    if (view === "kiosk") {
        const pid = Number(playlistId);
        if (Number.isInteger(pid) && pid > 0) {
            return `#kiosk/${pid}`;
        }
        return "#kiosk";
    }

    if (view === "mine") {
        return "#mine";
    }

    if (view === "videos") {
        return "#videos";
    }

    if (view === "video") {
        const vid = Number(videoId);
        if (Number.isInteger(vid) && vid > 0) {
            return `#video/${vid}`;
        }
        return "#videos";
    }

    if (view === "feed") {
        const uid = Number(profileUserId);
        if (Number.isInteger(uid) && uid > 0) {
            return `#profile/${uid}`;
        }
        return "#feed";
    }

    return "#featured";
}
