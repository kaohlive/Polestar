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
 * Polestar ID wants something more than the password (e.g. a one-time code by
 * SMS or e-mail). The app cannot answer that; the user has to sign in once at
 * polestar.com and then retry.
 */
class MfaRequiredError extends Error {}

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
            this._emit('password_login_failed', { phase, reason, error: err.message });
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
        const cookieHeader = () => jar.header(OIDC_PROVIDER);
        const collectCookies = (res) => jar.store(OIDC_PROVIDER, res);

        let pageUrl = this._authEndpoint;
        let r = await send('get', pageUrl, { query: params });
        // Follow redirects manually so we can keep cookies. Relative targets are
        // resolved against the page that sent them — the chain crosses hosts.
        for (let i = 0; isRedirect(r.status) && r.headers.location; i++) {
            if (i >= MAX_REDIRECTS) throw new Error('Too many redirects before the login page');
            const loc = new URL(r.headers.location, pageUrl).toString();
            if (!isHttpUrl(loc)) break;
            pageUrl = loc;
            r = await send('get', pageUrl);
        }

        const html = bodyText(r);

        const kc = html.match(KC_LOGIN_ACTION_RE);
        if (kc) {
            const loginAction = new URL(unescapeJsUrl(kc[1]), pageUrl).toString();
            return this._authorizeKeycloak(send, loginAction, email, password);
        }

        // Legacy PingFederate login form.
        const m = html.match(/(?:url|action)\s*:\s*"([^"]+)"/);
        if (!m) throw new Error(`Auth page did not contain resume URL (status ${r.status})`);
        const resumeUrl = m[1].startsWith('http') ? m[1] : OIDC_PROVIDER + m[1];

        // Step 2: post credentials.
        r = await axios.post(resumeUrl, qs.stringify({ 'pf.username': email, 'pf.pass': password }), {
            params,
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                cookie: cookieHeader(),
            },
            maxRedirects: 0,
            validateStatus: () => true,
        });
        collectCookies(r);

        if (r.status !== 302 && r.status !== 303) {
            const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
            if (body.includes('ERR001')) throw new Error('Invalid username or password');
            throw new Error(`Auth failed with status ${r.status}`);
        }

        let location = r.headers.location || '';
        let parsed = new URL(location, OIDC_PROVIDER);
        let code = parsed.searchParams.get('code');
        const uid = parsed.searchParams.get('uid');

        // Terms & Conditions flow.
        if (!code && uid) {
            r = await axios.post(resumeUrl, qs.stringify({ 'pf.submit': 'true', subject: uid }), {
                params,
                headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader() },
                maxRedirects: 0,
                validateStatus: () => true,
            });
            collectCookies(r);
            if (r.status === 302 || r.status === 303) {
                location = r.headers.location || '';
                parsed = new URL(location, OIDC_PROVIDER);
                code = parsed.searchParams.get('code');
            }
        }

        if (!code) throw new Error(`No auth code in redirect: ${location}`);
        return code;
    }

    /**
     * Log in on the Keycloak page and follow the redirects back to the app:
     * Keycloak -> PingFederate (/sp/.../cb.openid) -> PingFederate resume ->
     * app redirect URI carrying ?code=.
     */
    async _authorizeKeycloak(send, loginAction, email, password) {
        let r = await send('post', loginAction, { form: { username: email, password, credentialId: '' } });

        if (!isRedirect(r.status)) {
            const text = bodyText(r);
            const pageId = kcPageId(text);
            if (text.includes(KC_INVALID_CREDENTIALS)) throw new Error('Invalid username or password');
            if (pageId && pageId !== 'login') {
                throw new MfaRequiredError(
                    `Polestar ID asked for an additional step after the password (${pageId}), `
                    + 'e.g. a one-time code. Sign in once at polestar.com with the same account, then retry.',
                );
            }
            throw new Error(`Keycloak login failed (status ${r.status}, page ${pageId || 'unknown'})`);
        }

        let current = loginAction;
        let location = '';
        let done = false;
        for (let i = 0; i < MAX_REDIRECTS; i++) {
            location = new URL(r.headers.location || '', current).toString();
            if (!isHttpUrl(location) || location.startsWith(REDIRECT_URI)) { done = true; break; }
            current = location;
            r = await send('get', current);
            if (!isRedirect(r.status)) { done = true; break; }
        }
        if (!done) throw new Error('Too many redirects after Keycloak login');

        let code = null;
        try { code = new URL(location).searchParams.get('code'); } catch (_) { /* no usable URL */ }
        if (!code || isHttpUrl(location)) {
            // Never log the query string: it can carry session identifiers.
            let where = location;
            try { const u = new URL(location); where = `${u.host}${u.pathname}`; } catch (_) { /* keep as is */ }
            throw new Error(`No auth code after Keycloak login (status ${r.status}, at ${where})`);
        }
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

module.exports = { AuthManager, RefreshRejectedError, MfaRequiredError, CLIENT_ID, REDIRECT_URI, unescapeJsUrl };
