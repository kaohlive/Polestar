# Keycloak login fix — notes

> **AI-generated code.** This change was written by an AI assistant (Anthropic's
> Claude, working through Claude.ai / Claude Code) at the request of a Homey user,
> not by a human developer. The user does not write code themselves. It was
> reviewed only by running automated tests and by trying it on one real Homey.
> Please review it as you would any untrusted contribution before merging or
> shipping it.

## The problem

Since **26 November 2026** the Polestar ID authorization endpoint
(`polestarid.eu.polestar.com`, PingFederate) no longer shows its own login form.
It redirects to a **Keycloak** login page on `auth.polestar.com`.

`clone_modules/polestar-c3/auth.js` only understood the PingFederate form. It looks
for `url: "..."` / `action: "..."` in the page, does not find it, and every
password login fails with:

```
Auth page did not contain resume URL (status 200)
```

Stored sessions (refresh tokens) keep working until they expire or are rejected.
After that the device cannot log in again, and new pairing and repair fail.

The same breakage was reported for the Home Assistant integration that uses the
same Polestar ID client (`lp8dyrd_10`). This change is a port of the fix proposed
there:
[kildahldev/unofficial-polestar-api#47](https://github.com/kildahldev/unofficial-polestar-api/pull/47)
("Support the Keycloak login page Polestar ID now redirects to").
**That pull request was still open and unreviewed** when this port was made, so the
approach is not confirmed by that project's maintainer either.

## What changed

All code changes are in `clone_modules/polestar-c3/auth.js`. A new test file is
`test/auth-keycloak.test.js`.

1. **Keycloak login.** After following the redirects from the authorization
   endpoint, the login page is checked for Keycloak's embedded `kcContext`. If
   `"loginAction"` is found, its URL is un-escaped (`\/` → `/`, `&amp;` → `&`) and
   the credentials are posted to it as `username`, `password` and
   `credentialId=""`.
2. **Redirect chain back to the app.** The redirects after the password are
   followed by hand: Keycloak → PingFederate `/sp/.../cb.openid` → PingFederate
   resume → the app redirect URI `polestar-explore://explore.polestar.com?code=...`.
   The `code` is taken from that last URL. At most 10 redirects are followed.
   Relative `Location` headers are resolved against the URL that sent them.
3. **Cookies per host.** The login now crosses two hosts. The old code kept one
   flat list of cookies and sent all of it to `polestarid.eu.polestar.com`. It now
   uses a small cookie jar that sends a cookie only back to the host (or parent
   domain, when `Domain=` is set) that set it, and drops cookies that are expired
   or have `Max-Age=0`.
4. **Errors** (reworked by the maintainer on top of this PR). Errors the user
   has to resolve carry `requiresUser = true` and a `code`; the device then stops
   all automatic login attempts until it is repaired, because retrying would post
   the password again (more one-time codes sent, or Keycloak's brute-force lockout).
   - The login form again with an error message (`pageId` `login` + a
     `kcContext` message of type `error`, in any language) →
     `InvalidCredentialsError` (`INVALID_CREDENTIALS`). The message still starts
     with 'Invalid username or password' and adds Keycloak's own text.
   - A code or second-factor page (`pageId` matching otp / code / authenticator /
     webauthn / recovery) → `MfaRequiredError` (`MFA_REQUIRED`).
   - An expired or interrupted login (`error`, `login-page-expired`, `info`) →
     a plain, retryable `Error` with Keycloak's summary.
   - Any other page (required actions such as `terms`, `login-update-password`,
     `login-verify-email`, or unknown ones) → `LoginActionRequiredError`
     (`LOGIN_STEP`): sign in once at polestar.com, then repair.
   - Other failures include the HTTP status and the Keycloak page id. When no code
     is found, only the host and path are reported, never the query string, so
     session identifiers do not end up in logs. An OAuth `error` /
     `error_description` in the final redirect is reported; a `state` that does
     not match the request is rejected.
5. **The old PingFederate flow is unchanged** and is still used when the login
   page has no `kcContext`.
6. **Unchanged:** client id, redirect URI, scopes, PKCE, token exchange, token
   refresh, the stored-session logic and the auth event log.
7. **Exports.** `MfaRequiredError` and `unescapeJsUrl` are now exported (the
   latter for tests).

8. **Follow-up by the maintainer:** the old PingFederate path now goes through
   the same request helper (cookies per host, timeout on every request, relative
   resume URL resolved against the page), a redirect without `Location` fails
   clearly, and gRPC decompression is capped at 4 MB per message with unary calls
   decoding only the frame they use.

## How it was tested

- **Unit tests:** `test/auth-keycloak.test.js` simulates Polestar ID in memory
  (PingFederate → Keycloak → PingFederate → app redirect) by replacing
  `axios.get` / `axios.post`. It covers a successful login, cookies going only to
  the right host, wrong password, a one-time-code page, the old PingFederate
  form, and URL un-escaping. It mirrors the tests in the Home Assistant PR.
- **Full test suite:** `node --test test/*.test.js` passes 39 of 39 tests with
  Node.js 22 and the dependencies from `npm install`.
- **Real device:** installed with `homey app install` on one **Homey Pro (Early
  2019)** with one Polestar account. After installing, the user confirmed the app
  works again. This account was **not** asked for a one-time code, so the
  `MfaRequiredError` path has only been tested against the simulated server.
- **Not tested:** Homey Pro (2023) / Homey Pro mini, accounts in other markets,
  accounts with two-factor login, the Terms & Conditions step on the Keycloak
  path, and long-term behaviour (refresh-token expiry followed by a password login
  days later).

## Known problems and limitations

- **The legacy backend is not fixed.** `clone_modules/polestar.js` (the
  `kaohlive/polestar.js` submodule) has its own PingFederate-only login with a
  different client id. It is used when `c3_backend_disabled` is set and by
  `_tryLegacyFallback()` in `drivers/vehicle/driver.js` when C3 lists no vehicles.
  Those paths will still fail to log in. Fixing them needs a change in that
  separate repository.
- **One-time codes are not supported.** If Polestar asks for one, the login stops
  with `MfaRequiredError`. The device becomes unavailable with a "sign in at
  polestar.com first, then repair" message and stops retrying; pairing and repair
  show the reason in an alert (English only).
- **Fragile by nature.** The fix depends on the current HTML of Polestar's
  Keycloak page (`"loginAction"` and `"pageId"` inside `kcContext`) and on the
  current redirect chain. Polestar can change either at any time without notice.
- **Minimal cookie jar.** It ignores the `Path`, `Secure` and `SameSite`
  attributes and does not limit the number of cookies. That is enough for this
  short login exchange but is not a general-purpose implementation.
- **The Terms & Conditions step.** PingFederate's step (a redirect with `uid`
  and no `code`) is answered on both paths by posting `pf.submit` to the resume
  endpoint. On the Keycloak path that endpoint is the last `/resume/` URL seen in
  the redirect chain; this has only been tested against the simulated server. A
  terms page shown by Keycloak itself (`pageId` `terms`) is not accepted
  automatically: it surfaces as `LoginActionRequiredError`.

## If you change this later

- Keep the PingFederate fallback unless Polestar has clearly retired it.
- If Polestar changes the Keycloak page, the first thing to check is the regexes
  `KC_LOGIN_ACTION_RE` and `KC_PAGE_ID_RE` at the top of `auth.js`.
- Update this note when behaviour changes.
