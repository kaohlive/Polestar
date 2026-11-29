'use strict';

// Login against the Keycloak page Polestar ID redirects to (since 2026-11).
// Mirrors tests/test_auth_keycloak.py in kildahldev/unofficial-polestar-api#47.

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');

const { AuthManager, MfaRequiredError, REDIRECT_URI, unescapeJsUrl } = require('../clone_modules/polestar-c3/auth');

const PING = 'https://polestarid.eu.polestar.com';
const KC = 'https://auth.polestar.com';
const LOGIN_ACTION = `${KC}/realms/polestar/login-actions/authenticate`
    + '?session_code=abc&execution=exec-1&client_id=volvocars-pingfederate-client&tab_id=tab-1';

/** Minimal stand-in for the Keycloak login page with its kcContext. */
function kcPage(pageId, summary = null) {
    // Keycloak escapes "/" as "\/" and "&" as "&amp;" inside kcContext.
    const action = LOGIN_ACTION.replace(/\//g, '\\/').replace(/&/g, '&amp;');
    const message = summary ? `"message": { "summary": "${summary}", "type": "error" },` : '';
    return `<html><script>
    const kcContext = {
        "url": {
            "loginAction": "${action}",
            "loginUrl": "\\/realms/polestar/login-actions/authenticate?client_id=x",
        },
        ${message}
        "pageId": "${pageId}",
    };
    </script></html>`;
}

/** Fake identity provider: PingFederate -> Keycloak -> PingFederate -> app redirect. */
class FakePolestarId {
    constructor({ password = 'secret', afterPassword = null, legacy = false } = {}) {
        this.password = password;
        this.afterPassword = afterPassword; // e.g. "login-otp" to simulate 2FA
        this.legacy = legacy;
        this.loginForm = null;
        this.state = null;
        this.requests = [];
    }

    handle(method, rawUrl, body, config = {}) {
        const url = new URL(rawUrl);
        for (const [k, v] of Object.entries(config.params || {})) url.searchParams.set(k, v);
        const cookie = (config.headers && config.headers.cookie) || '';
        this.requests.push({ method, host: url.hostname, path: url.pathname, cookie });
        const form = new URLSearchParams(typeof body === 'string' ? body : '');
        const res = (status, data = '', headers = {}) => ({ status, data, headers });

        if (url.pathname === '/.well-known/openid-configuration') {
            return res(200, {
                authorization_endpoint: `${PING}/as/authorization.oauth2`,
                token_endpoint: `${PING}/as/token.oauth2`,
            });
        }
        if (url.hostname === 'polestarid.eu.polestar.com' && url.pathname === '/as/authorization.oauth2') {
            this.state = url.searchParams.get('state');
            if (this.legacy) {
                return res(200, '<script>var x = { action: "/as/tok/resume/as/authorization.ping" }</script>',
                    { 'set-cookie': ['PF=pf1; Path=/; Secure; HttpOnly'] });
            }
            return res(302, '', {
                location: `${KC}/realms/polestar/protocol/openid-connect/auth?x=1`,
                'set-cookie': ['PF=pf1; Path=/; Secure; HttpOnly'],
            });
        }
        if (url.hostname === 'auth.polestar.com' && url.pathname.endsWith('/openid-connect/auth')) {
            return res(200, kcPage('login'), {
                'set-cookie': [
                    'AUTH_SESSION_ID=kc1; Path=/realms/polestar/; Secure; HttpOnly',
                    'OLD=gone; Max-Age=0; Path=/',
                ],
            });
        }
        if (method === 'post' && url.pathname.endsWith('/login-actions/authenticate')) {
            assert.equal(url.searchParams.get('session_code'), 'abc');
            assert.equal(url.searchParams.get('tab_id'), 'tab-1');
            this.loginForm = Object.fromEntries(form);
            if (form.get('password') !== this.password) {
                return res(200, kcPage('login', 'Invalid username or password.'));
            }
            if (this.afterPassword) return res(200, kcPage(this.afterPassword));
            return res(302, '', { location: `${PING}/sp/abc/cb.openid?code=kc-code&state=kc` });
        }
        if (url.pathname === '/sp/abc/cb.openid') {
            // relative redirect, as PingFederate sends it
            return res(302, '', { location: '/as/resume/as/xyz/resume/as/authorization.ping' });
        }
        if (method === 'post' && url.pathname === '/as/tok/resume/as/authorization.ping') {
            assert.equal(form.get('pf.username'), 'user@example.com');
            return res(302, '', { location: `${REDIRECT_URI}?code=app-code&state=${this.state}` });
        }
        if (url.pathname.endsWith('/resume/as/authorization.ping')) {
            return res(302, '', { location: `${REDIRECT_URI}?code=app-code&state=${this.state}` });
        }
        if (url.pathname === '/as/token.oauth2') {
            assert.equal(form.get('code'), 'app-code');
            assert.equal(form.get('grant_type'), 'authorization_code');
            return res(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
        }
        return res(404, `unexpected ${method} ${url}`);
    }
}

function install(t, server) {
    const real = { get: axios.get, post: axios.post };
    axios.get = async (url, config) => server.handle('get', url, null, config);
    axios.post = async (url, body, config) => server.handle('post', url, body, config);
    t.after(() => { axios.get = real.get; axios.post = real.post; });
    return server;
}

test('keycloak login gets tokens', async (t) => {
    const server = install(t, new FakePolestarId());
    const saved = [];
    const auth = new AuthManager({ onTokens: (tokens) => saved.push(tokens) });

    await auth.authenticate('user@example.com', 'secret');

    assert.equal(auth.accessToken, 'at');
    assert.equal(saved.at(-1).refresh_token, 'rt');
    assert.deepEqual(server.loginForm, { username: 'user@example.com', password: 'secret', credentialId: '' });
});

test('cookies only go back to the host that set them', async (t) => {
    const server = install(t, new FakePolestarId());
    await new AuthManager().authenticate('user@example.com', 'secret');

    const login = server.requests.find((r) => r.path.endsWith('/login-actions/authenticate'));
    assert.equal(login.cookie, 'AUTH_SESSION_ID=kc1');
    const callback = server.requests.find((r) => r.path === '/sp/abc/cb.openid');
    assert.equal(callback.cookie, 'PF=pf1');
    const resume = server.requests.find((r) => r.path.endsWith('/resume/as/authorization.ping'));
    assert.equal(resume.host, 'polestarid.eu.polestar.com');
});

test('keycloak wrong password', async (t) => {
    install(t, new FakePolestarId());
    await assert.rejects(new AuthManager().authenticate('user@example.com', 'wrong'), /Invalid username or password/);
});

test('keycloak one-time code is reported', async (t) => {
    install(t, new FakePolestarId({ afterPassword: 'login-otp' }));
    await assert.rejects(
        new AuthManager().authenticate('user@example.com', 'secret'),
        (err) => err instanceof MfaRequiredError && /login-otp/.test(err.message),
    );
});

test('the old PingFederate form still works', async (t) => {
    install(t, new FakePolestarId({ legacy: true }));
    const auth = new AuthManager();
    await auth.authenticate('user@example.com', 'secret');
    assert.equal(auth.accessToken, 'at');
});

test('unescapeJsUrl', () => {
    assert.equal(unescapeJsUrl('https:\\/\\/a.b\\/c?x=1&amp;y=2'), 'https://a.b/c?x=1&y=2');
});
