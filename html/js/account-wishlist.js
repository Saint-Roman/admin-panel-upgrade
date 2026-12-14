document.addEventListener('DOMContentLoaded', async function () {
    var PUBLIC_API_BASE = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
        ? 'http://localhost:4000/api/public'
        : 'https://saint-roman-main.onrender.com/api/public';
    var VISITOR_STORAGE_KEY = 'saint_roman_visitor_id';

    function getVisitorId() {
        try {
            var id = localStorage.getItem(VISITOR_STORAGE_KEY);
            if (!id) {
                id = (window.crypto && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
                localStorage.setItem(VISITOR_STORAGE_KEY, id);
            }
            return id;
        } catch (e) {
            return 'v_anon_' + Date.now().toString(36);
        }
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    var visitorId = getVisitorId();
    var session = typeof SaintRomanAuth !== 'undefined'
        ? await SaintRomanAuth.getSession().catch(function () { return null; })
        : null;

    if (session) {
        // Merge any guest-session wishlist items into the authenticated customer account safely.
        await SaintRomanAuth.apiFetch('/wishlist/merge', {
            method: 'POST',
            body: JSON.stringify({ visitor_id: visitorId }),
        }).catch(function () { return null; });
    }

    await renderWishlist();

    async function fetchWishlistItems() {
        if (session) {
            var json = await SaintRomanAuth.apiFetch('/wishlist');
            return (json && json.wishlist) || [];
        }
        try {
            var res = await fetch(PUBLIC_API_BASE + '/wishlist?visitor_id=' + encodeURIComponent(visitorId));
            var guestJson = res.ok ? await res.json() : { wishlist: [] };
            return guestJson.wishlist || [];
        } catch (e) {
            return [];
        }
    }

    async function removeWishlistItem(productId) {
        if (session) {
            await SaintRomanAuth.apiFetch('/wishlist/' + productId, { method: 'DELETE' });
        } else {
            await fetch(PUBLIC_API_BASE + '/wishlist/' + encodeURIComponent(productId) + '?visitor_id=' + encodeURIComponent(visitorId), {
                method: 'DELETE',
            });
        }
    }

    async function renderWishlist() {
        var items = await fetchWishlistItems();
        var box = document.querySelector('.wishlist-content-box');
        if (!box) return;

        if (items.length === 0) {
            box.innerHTML =
                '<div class="wishlist-item-table wow fadeInUp" style="text-align:center;padding:60px 20px;">' +
                '<img src="images/icon-wishlist-primary.svg" alt="" style="width:48px;opacity:0.4;margin-bottom:16px">' +
                '<h3 style="font-size:18px;margin-bottom:8px;">Your wishlist is empty</h3>' +
                '<p style="color:#888;margin-bottom:20px;">Browse our collection and add items you love</p>' +
                '<a href="products.html" class="btn-default" style="display:inline-block">Browse Products</a>' +
                (!session ? ' <a href="login.html" class="btn-default" style="display:inline-block;margin-left:8px;">Sign In</a>' : '') +
                '</div>';
            return;
        }

        var html = '';
        if (!session) {
            html +=
                '<div style="margin-bottom:16px;padding:12px 16px;border:1px solid rgba(198,160,74,0.35);border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:12px;">' +
                '<span>Showing items saved on this device. <a href="login.html" style="text-decoration:underline;">Sign in</a> to sync your wishlist across devices.</span>' +
                '</div>';
        }

        html +=
            '<div class="wishlist-item-table wow fadeInUp">' +
            '<div class="wishlist-item-header">' +
            '<span class="wishlist-product-tag">Product</span>' +
            '<span class="wishlist-price-tag">Unit Price</span>' +
            '<span class="wishlist-status-tag">Stock Status</span>' +
            '<span class="wishlist-action-tag">Action</span>' +
            '</div>';

        items.forEach(function (item) {
            var priceHtml = '';
            if (item.compare_at_price && item.compare_at_price > item.base_price) {
                var discount = Math.round((1 - item.base_price / item.compare_at_price) * 100);
                priceHtml =
                    '<p><span>' + EllroaCurrency.format(item.compare_at_price) + '</span> ' + EllroaCurrency.format(item.base_price) + '</p>' +
                    '<p>' + discount + '% OFF</p>';
            } else {
                priceHtml = '<p>' + EllroaCurrency.format(item.base_price) + '</p>';
            }

            var stockHtml = item.status === 'active'
                ? '<p style="color:#28b76b">In Stock</p>'
                : '<p style="color:#999">Unavailable</p>';

            var imgSrc = esc(item.image_url || 'images/placeholder.jpg');
            var variantNote = item.variant_label ? ' <span style="font-size:12px;color:#888;">(' + esc(item.variant_label) + ')</span>' : '';

            html +=
                '<div class="wishlist-item">' +
                '<div class="wishlist-item-image-content">' +
                '<div class="wishlist-item-image">' +
                '<figure><a href="/product/' + esc(item.slug || '') + '"><img src="' + imgSrc + '" alt="' + esc(item.name || '') + '"></a></figure>' +
                '</div>' +
                '<div class="wishlist-item-info-content">' +
                '<div class="wishlist-item-title"><p><a href="/product/' + esc(item.slug || '') + '">' + esc(item.name || '') + '</a>' + variantNote + '</p></div>' +
                '<div class="wishlist-item-price">' + priceHtml + '</div>' +
                '</div>' +
                '</div>' +
                '<div class="wishlist-item-status-action">' +
                '<div class="wishlist-item-status">' + stockHtml + '</div>' +
                '<div class="wishlist-item-action">' +
                '<a href="#" class="wishlist-remove" data-pid="' + esc(item.id) + '"><i class="fa-regular fa-trash-can"></i></a>' +
                '</div>' +
                '</div>' +
                '</div>';
        });

        html += '</div>';

        html +=
            '<div class="back-to-shop-btn wow fadeInUp" data-wow-delay="0.2s">' +
            '<a href="products.html" class="btn-default">Back To Shop <img src="images/icon-arrow-right-black.svg" alt=""></a>' +
            '</div>';

        box.innerHTML = html;

        box.querySelectorAll('.wishlist-remove').forEach(function (btn) {
            btn.addEventListener('click', async function (e) {
                e.preventDefault();
                var pid = btn.dataset.pid;
                await removeWishlistItem(pid);
                await renderWishlist();
            });
        });
    }

    document.querySelectorAll('.my-account-sidebar-item a').forEach(function (a) {
        if (a.textContent.trim().toLowerCase() === 'logout') {
            a.addEventListener('click', function (e) { e.preventDefault(); SaintRomanAuth.logout(); });
        }
    });
});
