import express from "express";
import {
    buildGoogleAuthUrl,
    clearOAuthStateCookie,
    clearSessionCookie,
    createOAuthStateToken,
    exchangeGoogleCode,
    getOAuthStateCookie,
    isAllowedOzuAccount,
    setOAuthStateCookie,
    setSessionCookie,
    verifyOAuthStateToken,
} from "../auth.js";

export function createAuthRouter({ config, db }) {
    const router = express.Router();

    router.get("/me", (req, res) => {
        res.json({
            user: req.user ? db.formatUserSelf(req.user) : null,
            authEnabled: Boolean(config.googleClientId && config.googleClientSecret),
            devAuthEnabled: Boolean(config.devAuthBypass),
            allowedDomains: config.allowedDomains,
        });
    });

    router.get("/google", (req, res) => {
        if (!config.googleClientId || !config.googleClientSecret) {
            return res.status(503).json({ error: "Google OAuth is not configured on this server." });
        }
        const state = createOAuthStateToken(config.sessionSecret);
        setOAuthStateCookie(res, config, state);
        res.redirect(buildGoogleAuthUrl(config, state));
    });

    router.get("/google/callback", async (req, res) => {
        const { code, state, error } = req.query;
        const cookieState = getOAuthStateCookie(req);
        clearOAuthStateCookie(res, config);

        if (error) {
            return res.redirect(`/?auth_error=${encodeURIComponent(String(error))}`);
        }

        if (!code || !state || state !== cookieState || !verifyOAuthStateToken(String(state), config.sessionSecret)) {
            return res.redirect("/?auth_error=invalid_state");
        }

        try {
            const identity = await exchangeGoogleCode(String(code), config);
            if (!isAllowedOzuAccount(identity, config)) {
                return res.redirect("/?auth_error=domain_not_allowed");
            }

            const isAdmin = config.adminEmails.has(identity.email);
            const user = db.upsertOAuthUser({
                googleSub: identity.sub,
                email: identity.email,
                name: identity.name,
                avatarUrl: identity.picture,
                isAdmin,
            });

            setSessionCookie(res, config, user.id);
            res.redirect("/");
        } catch (err) {
            console.error("[auth] Google OAuth callback error:", err.message);
            res.redirect("/?auth_error=oauth_failed");
        }
    });

    router.post("/logout", (req, res) => {
        clearSessionCookie(res, config);
        res.json({ ok: true });
    });

    if (config.devAuthBypass) {
        router.post("/dev-login", (req, res) => {
            const email = String(req.body?.email || "").trim().toLowerCase();
            const name = String(req.body?.name || "").trim() || email.split("@")[0] || "Student";

            if (!email || !email.includes("@")) {
                return res.status(400).json({ error: "Valid email is required." });
            }

            const domain = email.slice(email.lastIndexOf("@") + 1);
            const isAdminEmail = config.adminEmails.has(email);
            if (!isAdminEmail && !config.allowedDomains.includes(domain)) {
                return res.status(403).json({ error: `Only ${config.allowedDomains.join(", ")} accounts are allowed.` });
            }

            const user = db.upsertOAuthUser({
                googleSub: null,
                email,
                name,
                avatarUrl: null,
                isAdmin: isAdminEmail || req.body?.role === "admin",
            });

            setSessionCookie(res, config, user.id);
            res.json({ user: db.formatUserSelf(user) });
        });
    }

    return router;
}
