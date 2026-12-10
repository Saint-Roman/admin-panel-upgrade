/*
 * Store contact details and social links, rendered from /api/public/settings.
 *
 * The template shipped with the vendor's placeholder details hardcoded into all 30 pages
 * (support@fashion.com x58, "+(0) 123 458 985" x12) and four footer social icons pointing at
 * href="#". Those are gone from the markup; this fills the gaps from the settings singleton
 * so the store owner edits them once in the admin instead of in 30 files.
 *
 * Containers start `hidden` in the HTML and are only revealed when a real value arrives. A
 * blank setting therefore shows nothing at all, which is the correct state — better than an
 * empty slot, and far better than a wrong address.
 */
(function () {
    'use strict';

    var API_BASE = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
        ? 'http://localhost:4000/api/public'
        : 'https://saint-roman-main.onrender.com/api/public';

    // tel: links must be digits only (plus an optional leading +). Spaces, brackets and
    // dashes are fine to display but break dialling on some Android handsets.
    function telHref(phone) {
        var cleaned = String(phone).replace(/[^\d+]/g, '');
        return cleaned ? 'tel:' + cleaned : null;
    }

    function el(tag, attrs, text) {
        var node = document.createElement(tag);
        Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
        if (text != null) node.textContent = text;   // textContent, never innerHTML
        return node;
    }

    function renderHeaderContact(settings) {
        var box = document.querySelector('[data-store-contact]');
        if (!box) return;
        var list = box.querySelector('ul');
        if (!list) return;

        var phone = (settings.support_phone || '').trim();
        var email = (settings.support_email || '').trim();
        if (!phone && !email) return;               // stays hidden

        list.textContent = '';

        if (phone) {
            var li = el('li');
            li.appendChild(el('img', { src: 'images/icon-phone-white.svg', alt: '' }));
            li.appendChild(document.createTextNode(' '));
            var href = telHref(phone);
            li.appendChild(href ? el('a', { href: href }, phone) : el('span', {}, phone));
            list.appendChild(li);
        }

        if (email) {
            var li2 = el('li');
            li2.appendChild(el('img', { src: 'images/icon-mail-white.svg', alt: '' }));
            li2.appendChild(document.createTextNode(' '));
            li2.appendChild(el('a', { href: 'mailto:' + email }, email));
            list.appendChild(li2);
        }

        box.hidden = false;
    }

    var NETWORKS = [
        { key: 'instagram_url', icon: 'fa-instagram', label: 'Instagram' },
        { key: 'facebook_url', icon: 'fa-facebook-f', label: 'Facebook' },
        { key: 'pinterest_url', icon: 'fa-pinterest-p', label: 'Pinterest' },
        { key: 'twitter_url', icon: 'fa-x-twitter', label: 'X' }
    ];

    function renderSocial(settings) {
        // Pages can carry more than one of these — contact.html has the footer row and its own
        // "Follow Now" block — so every match is filled, not just the first.
        var boxes = document.querySelectorAll('[data-store-social]');
        if (!boxes.length) return;
        Array.prototype.forEach.call(boxes, function (box) { renderSocialInto(box, settings); });
    }

    function renderSocialInto(box, settings) {
        var list = box.querySelector('ul');
        if (!list) return;

        var any = false;
        list.textContent = '';

        NETWORKS.forEach(function (network) {
            var url = (settings[network.key] || '').trim();
            if (!url) return;                        // one blank network just omits that icon
            any = true;
            var li = el('li');
            var a = el('a', {
                href: url,
                target: '_blank',
                // noopener keeps the opened tab from reaching back via window.opener
                rel: 'noopener noreferrer',
                'aria-label': network.label
            });
            a.appendChild(el('i', { class: 'fa-brands ' + network.icon, 'aria-hidden': 'true' }));
            li.appendChild(a);
            list.appendChild(li);
        });

        if (any) box.hidden = false;
    }

    // The rows the Contact page and the FAQ sidebar both draw from, in display order.
    // Anything left blank in the admin is simply absent — no empty row, no placeholder.
    function iconNode(row) {
        return row.img
            ? el('img', { src: row.img, alt: '' })
            : el('i', { class: row.fa, 'aria-hidden': 'true' });
    }

    function contactRows(settings) {
        return [
            { label: 'E-mail us', value: (settings.support_email || '').trim(), img: 'images/icon-mail-primary.svg', link: function (v) { return 'mailto:' + v; } },
            { label: 'Talk to us', value: (settings.support_phone || '').trim(), img: 'images/icon-phone-primary.svg', link: telHref },
            { label: 'Visit us', value: (settings.business_address || '').trim(), img: 'images/icon-location-primary.svg', link: null },
            { label: 'Open hours', value: (settings.business_hours || '').trim(), fa: 'fa-regular fa-clock', link: null }
        ].filter(function (r) { return r.value; });
    }

    // Contact page: reuses the template's existing .contact-info-item structure (icon box +
    // label + value) so it inherits the page's styling rather than needing new CSS.
    function renderContactDetails(settings) {
        var box = document.querySelector('[data-store-contact-details]');
        if (!box) return;

        var rows = contactRows(settings);
        if (!rows.length) return;

        box.textContent = '';
        rows.forEach(function (row) {
            var item = el('div', { class: 'contact-info-item' });

            var iconBox = el('div', { class: 'icon-box' });
            iconBox.appendChild(iconNode(row));
            item.appendChild(iconBox);

            var content = el('div', { class: 'contact-info-item-content' });
            content.appendChild(el('p', {}, row.label));

            var h3 = el('h3');
            var href = row.link ? row.link(row.value) : null;
            if (href) {
                h3.appendChild(el('a', { href: href }, row.value));
            } else {
                // Address and hours are free text and may be multi-line; the CSS keeps
                // those line breaks rather than collapsing them to one line.
                h3.appendChild(el('span', { class: 'is-multiline' }, row.value));
            }
            content.appendChild(h3);
            item.appendChild(content);
            box.appendChild(item);
        });

        box.hidden = false;
    }

    // FAQ sidebar: the same details in the compact <ul><li><a><img>…</a></li></ul> shape that
    // the template's .sidebar-cta-box already styles. Address and hours are skipped here —
    // this is a "need help, reach us" box, not a full contact card.
    function renderInlineContact(settings) {
        var list = document.querySelector('[data-store-contact-inline]');
        if (!list) return;

        var rows = contactRows(settings).filter(function (r) { return r.link; });
        if (!rows.length) return;

        list.textContent = '';
        rows.forEach(function (row) {
            var href = row.link(row.value);
            if (!href) return;
            var li = el('li');
            var a = el('a', { href: href });
            a.appendChild(iconNode(row));
            a.appendChild(document.createTextNode(row.value));
            li.appendChild(a);
            list.appendChild(li);
        });

        list.hidden = false;
    }

    document.addEventListener('DOMContentLoaded', function () {
        // Nothing on the page depends on this resolving, so a failure is silent to the
        // visitor: the blocks simply stay hidden, exactly as they look before the fetch.
        fetch(API_BASE + '/settings')
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data) {
                var settings = (data && data.settings) || null;
                if (!settings) return;
                renderHeaderContact(settings);
                renderSocial(settings);
                renderContactDetails(settings);
                renderInlineContact(settings);
            })
            .catch(function (err) {
                if (window.console && console.error) console.error('store contact load failed:', err);
            });
    });
})();
