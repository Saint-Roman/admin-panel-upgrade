// Saint Roman storefront auth — defines window.SaintRomanAuth.
// Loaded on every account page (after the supabase-js CDN script, before the page's own
// account-*.js), which already calls SaintRomanAuth.getSession() / requireLogin() / login() /
// register() / logout() / apiFetch(). This file was previously empty, which is why every
// account page threw "SaintRomanAuth is not defined" and none of the dynamic logic ever ran.

var SaintRomanAuth = (function () {
    var SUPABASE_URL = 'https://gxbebydzhrmjvnkyryub.supabase.co';
    var SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imd4YmVieWR6aHJtanZua3lyeXViIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ1MzIyNzgsImV4cCI6MjEwMDEwODI3OH0.vKT-2syR9-2ZKU9z5HnA74vbvfWa657-Re4434Gb1jE';
    var isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    var API_BASE = isLocal
        ? 'http://localhost:4000/api/customer'
        : 'https://saint-roman-main.onrender.com/api/customer';

    // supabase-js comes from a CDN. If that request is blocked (corporate proxy, ad
    // blocker, regional outage) window.supabase is undefined and this line used to throw at
    // script-eval time, so SaintRomanAuth was never defined and every account page's
    // "SaintRomanAuth.requireLogin()" threw too — leaving the page on its loading state with
    // nothing in the UI to explain it. Degrade to a stub that behaves like "logged out" and
    // says so on the page, instead of failing silently.
    var client = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

    function reportUnavailable() {
        if (document.querySelector('.auth-unavailable')) return;
        var host = document.querySelector('.account-dashboard-detail-box')
            || document.querySelector('.account-address-content-box')
            || document.querySelector('.account-addresses-content-box')
            || document.querySelector('main')
            || document.body;
        if (!host) return;
        var note = document.createElement('p');
        note.className = 'auth-unavailable';
        note.textContent = 'We can\u2019t reach our sign-in service right now. Please refresh, or try again in a few minutes.';
        host.insertBefore(note, host.firstChild);
    }

    // How long to wait for the session check before treating the visitor as logged out.
    // Long enough not to misfire on a slow mobile connection, short enough that a stalled
    // request doesn't leave an account page on "Loading…" forever.
    var SESSION_TIMEOUT_MS = 8000;

    // Returns the current session (or null), no redirect. Used by login.html to check
    // "already logged in?" before showing the form.
    async function getSession() {
        // Never throws, and never hangs. Reaching Supabase can fail two ways: the call can
        // reject (caught below) or it can stall with no response at all, which a try/catch
        // cannot see. Either one used to leave requireLogin() unresolved, so every account
        // page sat on its loading state indefinitely. Both now resolve to "no session",
        // which sends the visitor to the login page where they can actually do something.
        if (!client) {
            reportUnavailable();
            return null;
        }
        try {
            var result = await Promise.race([
                client.auth.getSession(),
                new Promise(function (resolve) {
                    setTimeout(function () { resolve({ data: { session: null }, timedOut: true }); }, SESSION_TIMEOUT_MS);
                })
            ]);
            if (result && result.timedOut && window.console && console.warn) {
                console.warn('session check timed out after ' + SESSION_TIMEOUT_MS + 'ms');
            }
            return (result && result.data && result.data.session) || null;
        } catch (err) {
            if (window.console && console.error) console.error('session check failed:', err);
            return null;
        }
    }

    // Same as getSession(), but redirects to login.html and returns null if there's no session.
    // Used at the top of every protected account page.
    async function requireLogin() {
        var session = await getSession();
        if (!session) {
            // Don't bounce to login.html when the SDK itself failed to load — that page
            // needs the same script, so the redirect would loop. getSession() has already
            // put an explanation on the page in that case.
            if (client) window.location.href = 'login.html';
            return null;
        }
        return session;
    }

    async function login(email, password) {
        var result = await client.auth.signInWithPassword({ email: email, password: password });
        if (result.error) return { error: result.error.message };
        return { session: result.data.session };
    }

    // Tags the signup as a storefront customer (account_type: 'customer') so the
    // handle_new_user() DB trigger creates a `customers` row instead of an admin `profiles` row.
    async function register(email, password, firstName, lastName) {
        var result = await client.auth.signUp({
            email: email,
            password: password,
            options: {
                data: {
                    account_type: 'customer',
                    first_name: firstName || '',
                    last_name: lastName || '',
                }
            }
        });
        if (result.error) return { error: result.error.message };
        // If email confirmations are off, Supabase returns a session immediately and the
        // caller logs the user straight in. If confirmations are required, session is null
        // and the caller shows a "check your email" message instead.
        if (result.data.session) return { session: result.data.session };
        return {};
    }

    async function logout() {
        await client.auth.signOut();
        window.location.href = 'login.html';
    }

    // Attaches the bearer token and calls API_BASE + path. Returns the parsed JSON body on
    // success or on a handled error (so callers can read .error), or null if the session is
    // missing/invalid (and redirects to login.html) or the request fails outright.
    async function apiFetch(path, options) {
        var session = await getSession();
        if (!session) {
            window.location.href = 'login.html';
            return null;
        }

        options = options || {};
        var headers = Object.assign(
            {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + session.access_token,
            },
            options.headers || {}
        );

        var res;
        try {
            res = await fetch(API_BASE + path, Object.assign({}, options, { headers: headers }));
        } catch (e) {
            return null; // network error
        }

        if (res.status === 401) {
            // Session expired/invalid server-side — send back to login rather than
            // silently failing.
            window.location.href = 'login.html';
            return null;
        }

        var json;
        try {
            json = await res.json();
        } catch (e) {
            json = null;
        }

        return json;
    }

    return {
        getSession: getSession,
        requireLogin: requireLogin,
        login: login,
        register: register,
        logout: logout,
        apiFetch: apiFetch,
        // Exposed for html/js/saint-roman-cart.js's background cart sync, which deliberately does a
        // raw fetch instead of apiFetch() — apiFetch redirects to login.html on a missing/expired
        // session, which is exactly wrong for a silent best-effort sync that should never
        // interrupt someone browsing.
        apiBase: API_BASE,
    };
})();
