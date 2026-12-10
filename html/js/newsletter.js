/*
 * Footer "Join the Saint Roman Club" signup.
 *
 * The form shipped as action="#" with no handler on all 30 pages, so the browser's default
 * GET-to-the-same-URL simply reloaded the page and the address was lost. This posts it to
 * /api/public/newsletter and reports the outcome inline.
 */
(function () {
    'use strict';

    var API_BASE = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
        ? 'http://localhost:4000/api/public'
        : 'https://saint-roman-main.onrender.com/api/public';

    document.addEventListener('DOMContentLoaded', function () {
        var form = document.getElementById('newslettersForm');
        if (!form) return;

        var input = form.querySelector('input[type="email"]');
        var button = form.querySelector('button[type="submit"]');
        if (!input) return;

        // The template markup has nowhere to report success or failure, so add one. It is
        // created here rather than in the HTML so this works on every page that has the
        // footer without touching 30 files twice.
        var status = document.createElement('p');
        status.className = 'footer-newsletter-status';
        status.setAttribute('role', 'status');      // announced by screen readers on change
        status.setAttribute('aria-live', 'polite');
        status.hidden = true;
        form.appendChild(status);

        function report(message, kind) {
            status.textContent = message;           // textContent, never innerHTML
            status.hidden = false;
            status.setAttribute('data-state', kind);
        }

        var busy = false;

        form.addEventListener('submit', function (event) {
            event.preventDefault();
            if (busy) return;

            var email = (input.value || '').trim();
            if (!email) {
                report('Please enter your email address.', 'error');
                input.focus();
                return;
            }

            busy = true;
            if (button) button.disabled = true;
            report('Subscribing…', 'pending');

            fetch(API_BASE + '/newsletter', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                // `source` records which page the signup came from, so a footer signup on a
                // product page is distinguishable from one on the journal in the admin list.
                body: JSON.stringify({ email: email, source: location.pathname })
            })
                .then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (body) {
                        return { ok: res.ok, body: body };
                    });
                })
                .then(function (result) {
                    if (!result.ok) {
                        report(result.body.error || 'That didn’t work. Please try again.', 'error');
                        return;
                    }
                    // The server answers identically for new, existing and previously
                    // unsubscribed addresses — on purpose, so this endpoint can't be used to
                    // check whether someone is on the list.
                    form.reset();
                    report('You’re on the list. Watch your inbox for the next drop.', 'success');
                })
                .catch(function (err) {
                    if (window.console && console.error) console.error('newsletter signup failed:', err);
                    report('We couldn’t reach the server. Please check your connection and try again.', 'error');
                })
                .then(function () {
                    busy = false;
                    if (button) button.disabled = false;
                });
        });
    });
})();
