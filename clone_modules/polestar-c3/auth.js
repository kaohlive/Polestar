'use strict';

const crypto = require('crypto');
const axios = require('axios');
const qs = require('qs');

const OIDC_PROVIDER = 'https://polestarid.eu.polestar.com';
const OIDC_DISCOVERY = `${OIDC_PROVIDER}/.well-known/openid-configuration`;
const CLIENT_ID = 'lp8dyrd_10';
const REDIRECT_URI = 'polestar-explore://explore.polestar.com';
const SCOPES = 'openid profile email customer:attributes customer:attributes:write';

// Since late November 2026 Polestar ID (PingFederate) hands the login over to a
// Keycloak realm on auth.polestar.com. That page embeds a `kcContext` object
// with the form target in `loginAction` and the page type in `pageId`.
// Ported from kildahldev/unofficial-polestar-api#47.
const KC_LOGIN_ACTION_RE = /"loginAction"\s*:\s*"([^"]+)"/;
const KC_PAGE_ID_RE = /"pageId"\s*:\s*"([^"]+)"/;
const KC_INVALID_CREDENTIALS = 'Invalid username or password';
const MAX_REDIRECTS = 10;
const AUTH_TIMEOUT_MS = 30000;

function b64url(buf) {
    return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generatePkce() {
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    return { verifier, challenge };
}

function generateState() {
    return b64url(crypto.randomBytes(32));
}

/** Undo the JS/HTML escaping Keycloak applies to URLs inside `kcContext`. */
function unescapeJsUrl(value) {
    return value
        .replace(/\\\//g, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/&(?:amp|#38|#x26);/gi, '&');
}

function kcPageId(text) {
    const m = text.match(KC_PAGE_ID_RE);
    return m ? m[1] : null;
}

function isRedirect(status) {
    return [301, 302, 303, 307, 308].includes(status);
}

function isHttpUrl(url) {
    return /^https?:\/\//i.test(url);
}

function bodyText(res) {
    return typeof res.data === 'string' ? res.data : '';
}

/**
 * Minimal cookie jar. The login now hops between polestarid.eu.polestar.com
 * and auth.polestar.com, so cookies must go back only to the host (or parent
 * domain) that set them.
 */
class CookieJar {
    constructor() { this._cookies = new Map(); }

    store(url, res) {
        const setCookie = res && res.headers && res.headers['set-cookie'];
        if (!setCookie) return;
        const host = new URL(url).hostname.toLowerCase();
        for (const line of [].concat(setCookie)) {
            const parts = line.split(';');
            const pair = parts.shift();
            const eq = pair.indexOf('=');
            if (eq < 1) continue;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            let domain = host;
            let hostOnly = true;
            let expired = false;
            for (const attr of parts) {
                const i = attr.indexOf('=');
                const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
                const val = i < 0 ? '' : attr.slice(i + 1).trim();
                if (key === 'domain' && val) {
                    domain = val.replace(/^\./, '').toLowerCase();
                    hostOnly = false;
                } else if (key === 'max-age') {
                    if (Number(val) <= 0) expired = true;
                } else if (key === 'expires') {
                    const t = Date.parse(val);
                    if (!Number.isNaN(t) && t <= Date.now()) expired = true;
                }
            }
            const id = `${domain}|${name}`;
            if (expired) this._cookies.delete(id);
            else this._cookies.set(id, { name, value, domain, hostOnly });
        }
    }

    header(url) {
        const host = new URL(url).hostname.toLowerCase();
        const out = [];
        for (const c of this._cookies.values()) {
            if (host === c.domain || (!c.hostOnly && host.endsWith(`.${c.domain}`))) out.push(`${c.name}=${c.value}`);
        }
        return out.join('; ');
    }
}

/**
 * A refresh that the identity provider rejected outright (expired, revoked,
 * rotated away). Anything else — network trouble, a 5xx — is transient: the
 * refresh token is kept and the caller simply retries later, instead of
 * falling back to a password login that would fail for the same reason.
 */
class RefreshRejectedError extends Error {}

/**
 * A login failure that retrying cannot fix: the user has to act first (fix
 * the password, enter a code, accept terms on polestar.com). `requiresUser`
 * tells the device to stop automatic login attempts — posting the password
 * again would only send more one-time codes or trip Keycloak's lockout.
 */
class LoginActionRequiredError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
        this.requiresUser = true;
    }
}

/** Wrong e-mail/password, or the account is locked. Message keeps the
 *  'Invalid username or password' prefix that callers match on. */
class InvalidCredentialsError extends LoginActionRequiredError {
    constructor(detail) {
        super(`Invalid username or password${detail ? ` (Polestar ID: ${detail})` : ''}`, 'INVALID_CREDENTIALS');
    }
}

/**
 * Polestar ID wants something more than the password (e.g. a one-time code by
 * SMS or e-mail). The app cannot answer that; the user has to sign in once at
 * polestar.com and then retry.
 */
class MfaRequiredError extends LoginActionRequiredError {
    constructor(message) { super(message, 'MFA_REQUIRED'); }
}

// Keycloak pages that ask for a code or second factor.
const KC_MFA_PAGE_RE = /otp|totp|code|authenticator|webauthn|recovery/i;
// Keycloak pages that are about this login attempt, not about the account:
// expired form, lost cookie, generic error. Retrying later can succeed.
const KC_TRANSIENT_PAGES = new Set(['error', 'login-page-expired', 'info']);

/** The kcContext message ({ summary, type }), if the page carries one. */
function kcMessage(text) {
    const m = text.match(/"message"\s*:\s*\{([^}]*)\}/);
    if (!m) return null;
    const summary = (m[1].match(/"summary"\s*:\s*"([^"]*)"/) || [])[1] || null;
    const type = (m[1].match(/"type"\s*:\s*"([^"]*)"/) || [])[1] || null;
    return { summary, type };
}

/** host + path only: query strings in this flow can carry session identifiers. */
function safeWhere(url) {
    try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch (_) { return 'unknown'; }
}

/** `error` / `error_description` from an OAuth redirect, if present. */
function oauthError(url) {
    try {
        const u = new URL(url);
        const error = u.searchParams.get('error');
        if (!error) return null;
        const desc = u.searchParams.get('error_description');
        return desc ? `${error}: ${desc}` : error;
    } catch (_) { return null; }
}

class AuthManager {
    /**
     * @param {object}   [opts]
     * @param {object}   [opts.tokens]   previously persisted tokens ({ refresh_token, ... })
     * @param {function} [opts.onTokens] called with a copy of the tokens after every login/refresh
     * @param {function} [opts.onEvent]  called with (type, detail) for auth events worth logging:
     *                                   session_restored, refresh_failed, password_login,
     *                                   password_login_failed, password_unavailable
     */
    constructor({ tokens = null, onTokens = null, onEvent = null } = {}) {
        this._tokens = tokens && tokens.refresh_token ? { ...tokens, expires_at: 0 } : null;
        this._onTokens = onTokens;
        this._onEvent = onEvent;
        this._authEndpoint = null;
        this._tokenEndpoint = null;
        this._renewing = null;
        // Set once a password login failed in a way only the user can fix.
        // Every later attempt on this instance fails fast with the same error
        // instead of posting the password again.
        this._blocked = null;
    }

    get accessToken() { return this._tokens ? this._tokens.access_token : null; }
    get isExpired() {
        if (!this._tokens || !this._tokens.access_token) return true;
        if (!this._tokens.expires_at) return false;
        return Date.now() > this._tokens.expires_at - 60_000;
    }

    _emit(type, detail = {}) {
        if (!this._onEvent) return;
        try { this._onEvent(type, detail); } catch (_) { /* logging must never break auth */ }
    }

    async _discover() {
        if (this._authEndpoint && this._tokenEndpoint) return;
        const r = await axios.get(OIDC_DISCOVERY, { timeout: 30000 });
        this._authEndpoint = r.data.authorization_endpoint;
        this._tokenEndpoint = r.data.token_endpoint;
    }

    /**
     * Log in, preferring a stored refresh token over the password.
     * @param {string} email
     * @param {string|function} password  the password, or an (async) function
     *        returning it — only called when a password login is really needed.
     */
    async authenticate(email, password) {
        this._email = email;
        this._password = password;
        await this._discover();
        await this._renew('startup');
        if (!this._lastRenewWasPassword) {
            this._emit('session_restored', {
                rotated: this._tokens.refresh_rotated,
                refreshExpiresIn: this._tokens.refresh_expires_in,
            });
        }
    }

    async ensureValidToken() {
        if (!this._tokens || !this._tokens.access_token) throw new Error('Not authenticated');
        if (this.isExpired) await this._renew('runtime');
        return this._tokens.access_token;
    }

    /** Single-flight: concurrent callers share one refresh, so a rotating
     *  refresh token is never spent twice. */
    _renew(phase) {
        if (!this._renewing) {
            this._renewing = this._doRenew(phase).finally(() => { this._renewing = null; });
        }
        return this._renewing;
    }

    async _doRenew(phase) {
        this._lastRenewWasPassword = false;
        let reason = 'no_stored_token';
        if (this._tokens && this._tokens.refresh_token) {
            try {
                await this._refresh();
                return;
            } catch (err) {
                if (!(err instanceof RefreshRejectedError)) throw err; // transient: keep token, retry later
                this._emit('refresh_failed', { phase, reason: err.message });
                reason = 'refresh_rejected';
            }
        }
        await this._passwordLogin(reason, phase);
        this._lastRenewWasPassword = true;
    }

    async _passwordLogin(reason, phase) {
        if (this._blocked) throw this._blocked;
        let password = null;
        try {
            password = typeof this._password === 'function' ? await this._password() : this._password;
        } catch (err) {
            this._emit('password_unavailable', { phase, reason, error: err.message });
            throw new Error('Login required: stored password cannot be read — repair the device');
        }
        if (!this._email || !password) {
            this._emit('password_unavailable', { phase, reason });
            throw new Error('Login required: no valid session and no password stored — repair the device');
        }
        try {
            await this._fullAuth(this._email, password);
        } catch (err) {
            if (err && err.requiresUser) this._blocked = err;
            this._emit('password_login_failed', {
                phase, reason, error: err.message,
                ...(err && err.code ? { code: err.code } : {}),
                ...(err && err.requiresUser ? { requiresUser: true } : {}),
            });
            throw err;
        }
        this._emit('password_login', { phase, reason });
    }

    async _fullAuth(email, password) {
        const { verifier, challenge } = generatePkce();
        const code = await this._authorize(challenge, email, password);
        await this._exchange(code, verifier);
    }

    async _authorize(codeChallenge, email, password) {
        const state = generateState();
        const params = {
            response_type: 'code',
            client_id: CLIENT_ID,
            redirect_uri: REDIRECT_URI,
            scope: SCOPES,
            state,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            response_mode: 'query',
        };

        // Step 1: follow through to the login form, keeping cookies per host.
        const jar = new CookieJar();
        const send = async (method, url, { query, form } = {}) => {
            const headers = {};
            const cookie = jar.header(url);
            if (cookie) headers.cookie = cookie;
            const config = { maxRedirects: 0, validateStatus: () => true, timeout: AUTH_TIMEOUT_MS, headers };
            if (query) config.params = query;
            let res;
            if (method === 'post') {
                headers['content-type'] = 'application/x-www-form-urlencoded';
                res = await axios.post(url, qs.stringify(form), config);
            } else {
                res = await axios.get(url, config);
            }
            jar.store(url, res);
            return res;
        };
        let pageUrl = this._authEndpoint;
        let r = await send('get', pageUrl, { query: params });
        // Follow redirects manually so we can keep cookies. Relative targets are
        // resolved against the page that sent them — the chain crosses hosts.
        for (let i = 0; isRedirect(r.status); i++) {
            if (i >= MAX_REDIRECTS) throw new Error('Too many redirects before the login page');
            if (!r.headers.location) throw new Error(`Redirect without a location before the login page (status ${r.status}, at ${safeWhere(pageUrl)})`);
            const loc = new URL(r.headers.location, pageUrl).toString();
            if (!isHttpUrl(loc)) {
                // Straight back to the app without a login page: only happens on an error.
                const error = oauthError(loc);
                throw new Error(`Polestar ID refused the login request${error ? ` (${error})` : ''}`);
            }
            pageUrl = loc;
            r = await send('get', pageUrl);
        }

        const html = bodyText(r);

        const kc = html.match(KC_LOGIN_ACTION_RE);
        if (kc) {
            const loginAction = new URL(unescapeJsUrl(kc[1]), pageUrl).toString();
            return this._authorizeKeycloak(send, loginAction, email, password, state);
        }

        // Legacy PingFederate login form.
        const m = html.match(/(?:url|action)\s*:\s*"([^"]+)"/);
        if (!m) throw new Error(`Auth page did not contain resume URL (status ${r.status})`);
        const resumeUrl = new URL(m[1], pageUrl).toString();

        // Step 2: post credentials.
        r = await send('post', resumeUrl, { query: params, form: { 'pf.username': email, 'pf.pass': password } });

        if (r.status !== 302 && r.status !== 303) {
            const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
            if (body.includes('ERR001')) throw new InvalidCredentialsError();
            throw new Error(`Auth failed with status ${r.status}`);
        }

        let location = new URL(r.headers.location || '', resumeUrl).toString();
        const uid = new URL(location).searchParams.get('uid');

        // Terms & Conditions flow.
        if (!new URL(location).searchParams.get('code') && uid) {
            r = await send('post', resumeUrl, { query: params, form: { 'pf.submit': 'true', subject: uid } });
            if (r.status === 302 || r.status === 303) {
                location = new URL(r.headers.location || '', resumeUrl).toString();
            }
        }

        return this._codeFromRedirect(location, state, r.status);
    }

    /**
     * Log in on the Keycloak page and follow the redirects back to the app:
     * Keycloak -> PingFederate (/sp/.../cb.openid) -> PingFederate resume ->
     * app redirect URI carrying ?code=.
     */
    async _authorizeKeycloak(send, loginAction, email, password, state) {
        let r = await send('post', loginAction, { form: { username: email, password, credentialId: '' } });

        if (!isRedirect(r.status)) this._throwForKeycloakPage(r);

        let current = loginAction;
        let location = '';
        let lastResume = null;
        let acceptedTerms = false;
        let done = false;
        for (let i = 0; i < MAX_REDIRECTS; i++) {
            if (!r.headers.location) throw new Error(`Redirect without a location after Keycloak login (status ${r.status}, at ${safeWhere(current)})`);
            location = new URL(r.headers.location, current).toString();
            if (!isHttpUrl(location) || location.startsWith(REDIRECT_URI)) { done = true; break; }

            // PingFederate's Terms & Conditions step: a redirect carrying ?uid=
            // but no code, answered by posting to the resume endpoint. Same
            // handshake as on the old login form; on this path it has not been
            // seen live yet.
            const target = new URL(location);
            if (target.searchParams.get('uid') && !target.searchParams.get('code') && !acceptedTerms) {
                if (!lastResume) {
                    throw new LoginActionRequiredError('Polestar ID wants new terms accepted — sign in once at polestar.com, then retry', 'TERMS');
                }
                acceptedTerms = true;
                current = lastResume;
                r = await send('post', lastResume, { form: { 'pf.submit': 'true', subject: target.searchParams.get('uid') } });
                if (!isRedirect(r.status)) break;
                continue;
            }

            current = location;
            if (/\/resume\//.test(target.pathname)) lastResume = location;
            r = await send('get', current);
            if (!isRedirect(r.status)) {
                // A Keycloak page instead of a redirect: a required action or an error.
                if (kcPageId(bodyText(r))) this._throwForKeycloakPage(r);
                done = true;
                break;
            }
        }
        if (!done && isRedirect(r.status)) throw new Error('Too many redirects after Keycloak login');

        return this._codeFromRedirect(location, state, r.status);
    }

    /** Turn a Keycloak page shown instead of a redirect into the right error. */
    _throwForKeycloakPage(r) {
        const text = bodyText(r);
        const pageId = kcPageId(text);
        const message = kcMessage(text);
        const summary = message && message.summary;

        if (pageId === 'login' || text.includes(KC_INVALID_CREDENTIALS)) {
            // The login form again, with an error: wrong password or account
            // locked. Matched on the page type, not on the (localized) text.
            if ((message && message.type === 'error') || text.includes(KC_INVALID_CREDENTIALS)) {
                throw new InvalidCredentialsError(summary);
            }
            throw new Error(`Keycloak showed the login form again (status ${r.status})`);
        }
        if (pageId && KC_TRANSIENT_PAGES.has(pageId)) {
            throw new Error(`Keycloak login interrupted (${pageId}${summary ? `: ${summary}` : ''})`);
        }
        if (pageId && KC_MFA_PAGE_RE.test(pageId)) {
            throw new MfaRequiredError(
                `Polestar ID asked for a one-time code or second factor (${pageId}). `
                + 'Sign in once at polestar.com with the same account, then repair the device.',
            );
        }
        if (pageId) {
            // Required actions (terms, update password, verify e-mail, ...) and
            // anything unknown: something the user must do on polestar.com.
            throw new LoginActionRequiredError(
                `Polestar ID asked for an extra step (${pageId}${summary ? `: ${summary}` : ''}). `
                + 'Sign in once at polestar.com with the same account, then repair the device.',
                'LOGIN_STEP',
            );
        }
        throw new Error(`Keycloak login failed (status ${r.status}, page unknown)`);
    }

    /** Extract the code from the final app redirect, checking state and errors. */
    _codeFromRedirect(location, state, status) {
        const error = oauthError(location);
        if (error) throw new Error(`Polestar ID returned an error: ${error}`);
        let url = null;
        try { url = new URL(location); } catch (_) { /* handled below */ }
        const code = url && !isHttpUrl(location) ? url.searchParams.get('code') : null;
        if (!code) throw new Error(`No auth code after login (status ${status}, at ${safeWhere(location)})`);
        const returned = url.searchParams.get('state');
        if (returned !== null && returned !== state) throw new Error('Login response state does not match the request');
        return code;
    }
    async _exchange(code, verifier) {
        const r = await axios.post(this._tokenEndpoint, qs.stringify({
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
            client_id: CLIENT_ID,
            code_verifier: verifier,
        }), {
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            validateStatus: () => true,
            timeout: 30000,
        });
        if (r.status !== 200) throw new Error(`Token exchange failed: ${r.status} ${JSON.stringify(r.data)}`);
        this._storeTokens(r.data);
    }

    async _refresh() {
        const r = await axios.post(this._tokenEndpoint, qs.stringify({
            grant_type: 'refresh_token',
            refresh_token: this._tokens.refresh_token,
            client_id: CLIENT_ID,
        }), {
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            validateStatus: () => true,
            timeout: 30000,
        });
        if (r.status !== 200) {
            const code = r.data && typeof r.data === 'object' && r.data.error ? ` ${r.data.error}` : '';
            const msg = `Refresh failed: ${r.status}${code}`;
            // 400/401 = the IdP rejected this refresh token (invalid_grant & co).
            if (r.status === 400 || r.status === 401) throw new RefreshRejectedError(msg);
            throw new Error(msg);
        }
        this._storeTokens(r.data);
    }

    _storeTokens(data) {
        this._tokens = {
            access_token: data.access_token,
            refresh_token: data.refresh_token || (this._tokens && this._tokens.refresh_token) || null,
            token_type: data.token_type || 'Bearer',
            expires_in: data.expires_in || 0,
            expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : 0,
            // Diagnostics only: lets the auth log show how long refresh tokens live
            // and whether Polestar rotates them.
            refresh_rotated: !!data.refresh_token,
            refresh_expires_in: data.refresh_expires_in || data.refresh_token_expires_in || null,
            obtained_at: Date.now(),
        };
        if (this._onTokens) {
            try { this._onTokens({ ...this._tokens }); } catch (_) { /* persisting is best-effort */ }
        }
    }
}

module.exports = { AuthManager, RefreshRejectedError, MfaRequiredError, InvalidCredentialsError, LoginActionRequiredError, CLIENT_ID, REDIRECT_URI, unescapeJsUrl };
