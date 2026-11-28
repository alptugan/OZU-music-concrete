import crypto from "node:crypto";

export const SESSION_COOKIE = "ozu_session";
const OAUTH_STATE_COOKIE = "ozu_oauth_state";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const OAUTH_STATE_MAX_AGE_SECONDS = 10 * 60;

export function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    const parts = cookieHeader.split(";");
    for (const part of parts) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (name) {
            try {
                out[name] = decodeURIComponent(val);
            } catch {
                out[name] = val;
            }
        }
    }
    return out;
}

function signPayload(payloadObj, secret) {
    const encoded = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
}

function verifyPayload(token, secret) {
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;

    const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
    }

    try {
        const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        if (!parsed || typeof parsed !== "object") return null;
        if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
        return parsed;
    } catch {
        return null;
    }
}

export function createSessionToken(user, secret) {
    return signPayload(
        {
            uid: user.id,
            email: String(user.email || "").trim().toLowerCase(),
            exp: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
        },
        secret,
    );
}

export function verifySessionToken(token, secret) {
    const payload = verifyPayload(token, secret);
    if (!payload || typeof payload.uid !== "number" || typeof payload.email !== "string" || !payload.email) {
        return null;
    }
    return {
        uid: payload.uid,
        email: payload.email.trim().toLowerCase(),
    };
}

export function createOAuthStateToken(secret) {
    return signPayload(
        {
            nonce: crypto.randomBytes(16).toString("hex"),
            exp: Date.now() + OAUTH_STATE_MAX_AGE_SECONDS * 1000,
        },
        secret,
    );
}

export function verifyOAuthStateToken(token, secret) {
    const payload = verifyPayload(token, secret);
    return Boolean(payload && payload.nonce);
}

function cookieOptions(config, maxAgeSeconds) {
    const isSecure = config.baseUrl.startsWith("https://") || config.nodeEnv === "production";
    return {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: maxAgeSeconds * 1000,
        secure: isSecure,
    };
}

export function setSessionCookie(res, config, user) {
    const token = createSessionToken(user, config.sessionSecret);
    res.cookie(SESSION_COOKIE, token, cookieOptions(config, SESSION_MAX_AGE_SECONDS));
}

export function clearSessionCookie(res, config) {
    res.clearCookie(SESSION_COOKIE, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: config.baseUrl.startsWith("https://") || config.nodeEnv === "production",
    });
}

export function setOAuthStateCookie(res, config, stateToken) {
    res.cookie(OAUTH_STATE_COOKIE, stateToken, cookieOptions(config, OAUTH_STATE_MAX_AGE_SECONDS));
}

export function getOAuthStateCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    return cookies[OAUTH_STATE_COOKIE] || "";
}

export function clearOAuthStateCookie(res, config) {
    res.clearCookie(OAUTH_STATE_COOKIE, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: config.baseUrl.startsWith("https://") || config.nodeEnv === "production",
    });
}

export function buildGoogleAuthUrl(config, state) {
    const params = new URLSearchParams({
        client_id: config.googleClientId,
        redirect_uri: `${config.baseUrl}/api/auth/google/callback`,
        response_type: "code",
        scope: "openid email profile",
        prompt: "select_account",
        state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function isAllowedOzuAccount({ email, hd, emailVerified }, config) {
    if (!email || !emailVerified) return false;
    const cleanEmail = email.trim().toLowerCase();
    if (config.adminEmails.has(cleanEmail)) return true;

    const atIdx = cleanEmail.lastIndexOf("@");
    if (atIdx === -1) return false;
    const emailDomain = cleanEmail.slice(atIdx + 1);
    const cleanHd = (hd || "").trim().toLowerCase();

    return config.allowedDomains.includes(emailDomain) && config.allowedDomains.includes(cleanHd);
}

/**
 * Exchange Google authorization code for verified user identity.
 */
export async function exchangeGoogleCode(code, config) {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            code,
            client_id: config.googleClientId,
            client_secret: config.googleClientSecret,
            redirect_uri: `${config.baseUrl}/api/auth/google/callback`,
            grant_type: "authorization_code",
        }),
    });

    const tokenJson = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenJson?.access_token || !tokenJson?.id_token) {
        throw new Error(tokenJson?.error_description || "Failed to exchange Google OAuth code.");
    }

    const tokenInfoRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`,
    );
    const tokenInfo = await tokenInfoRes.json().catch(() => null);
    if (!tokenInfoRes.ok || !tokenInfo) {
        throw new Error("Failed to verify Google ID token.");
    }

    if (tokenInfo.aud !== config.googleClientId) {
        throw new Error("Google ID token audience mismatch.");
    }

    const userInfoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const userInfo = await userInfoRes.json().catch(() => ({}));

    const email = (tokenInfo.email || userInfo.email || "").trim().toLowerCase();
    const hd = (tokenInfo.hd || userInfo.hd || "").trim().toLowerCase();
    const emailVerified = tokenInfo.email_verified === "true" || tokenInfo.email_verified === true;
    const sub = tokenInfo.sub || userInfo.sub;
    const name = userInfo.name || tokenInfo.name || email.split("@")[0];
    const picture = userInfo.picture || tokenInfo.picture || null;

    return { sub, email, hd, emailVerified, name, picture };
}

export function createAuthMiddleware({ config, db }) {
    function attachUser(req, res, next) {
        req.user = null;
        const cookies = parseCookies(req.headers.cookie);
        const token = cookies[SESSION_COOKIE];
        if (token) {
            const session = verifySessionToken(token, config.sessionSecret);
            const user = session ? db.getUserById(session.uid) : null;
            if (user && user.email.trim().toLowerCase() === session.email) {
                req.user = user;
            } else {
                clearSessionCookie(res, config);
            }
        }
        next();
    }

    function requireAuth(req, res, next) {
        if (!req.user) {
            return res.status(401).json({ error: "Authentication required. Please sign in with your @ozu.edu.tr account." });
        }
        next();
    }

    function requireAdmin(req, res, next) {
        if (!req.user) {
            return res.status(401).json({ error: "Authentication required." });
        }
        if (req.user.role !== "admin") {
            return res.status(403).json({ error: "Instructor permissions required." });
        }
        next();
    }

    return { attachUser, requireAuth, requireAdmin };
}
