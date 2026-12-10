/*
 * My Account dashboard.
 *
 * The markup carries no name or order data — the page used to ship "Hello Sophia Brown
 * ( not Sophia Brown? Log out )" hardcoded, which every logged-out visitor saw until the
 * async session check redirected them, and permanently if that check failed. Everything
 * below is written only after requireLogin() has confirmed a session.
 */
document.addEventListener('DOMContentLoaded', async function () {
    var session = await SaintRomanAuth.requireLogin();
    if (!session) return;   // requireLogin() has already redirected to login.html

    var box = document.querySelector('.account-dashboard-detail-box');
    if (!box) return;

    var titleEl = box.querySelector('.account-dashboard-detail-title');
    var descEl = box.querySelector('.account-dashboard-detail-desc');
    var summaryEl = box.querySelector('.account-dashboard-summary');

    var profile = await SaintRomanAuth.apiFetch('/profile');
    if (!profile) {
        if (titleEl) titleEl.textContent = 'Welcome back';
        if (descEl) descEl.textContent = 'We could not load your details just now. Please refresh the page.';
        return;
    }

    var name = profile.display_name || profile.first_name || profile.email || 'there';

    // Built with textContent and real elements rather than innerHTML: display_name is
    // customer-supplied and goes straight into this line, so string-concatenating it into
    // innerHTML (as this file did) is a stored-XSS sink.
    if (titleEl) {
        titleEl.textContent = '';
        titleEl.appendChild(document.createTextNode('Hello '));
        var strong = document.createElement('b');
        strong.textContent = name;
        titleEl.appendChild(strong);
        titleEl.appendChild(document.createTextNode(' — not you? '));
        var logout = document.createElement('a');
        logout.href = '#';
        logout.id = 'dash-logout';
        logout.textContent = 'Log out';
        titleEl.appendChild(logout);
        logout.addEventListener('click', function (e) {
            e.preventDefault();
            SaintRomanAuth.logout();
        });
    }

    if (descEl) {
        descEl.textContent = '';
        descEl.appendChild(document.createTextNode('From here you can track your '));
        descEl.appendChild(link('/account-order', 'orders'));
        descEl.appendChild(document.createTextNode(', manage your '));
        descEl.appendChild(link('/account-addresses', 'delivery addresses'));
        descEl.appendChild(document.createTextNode(', and '));
        descEl.appendChild(link('/account-details', 'update your details'));
        descEl.appendChild(document.createTextNode('.'));
    }

    function link(href, text) {
        var a = document.createElement('a');
        a.href = href;
        a.textContent = text;
        return a;
    }

    // --- Real order data -----------------------------------------------------------
    // The dashboard previously said only "From your account dashboard you can view your
    // recent orders…" and showed nothing. The one question someone opens this page to
    // answer is "where is my order", so answer it here.
    if (!summaryEl) return;

    var data = await SaintRomanAuth.apiFetch('/orders');
    var orders = (data && data.orders) || [];

    summaryEl.textContent = '';

    if (!orders.length) {
        var empty = document.createElement('p');
        empty.className = 'account-dashboard-empty';
        empty.appendChild(document.createTextNode('You haven’t placed an order yet. '));
        empty.appendChild(link('/products', 'Start shopping'));
        empty.appendChild(document.createTextNode('.'));
        summaryEl.appendChild(empty);
        summaryEl.hidden = false;
        return;
    }

    // Statuses that mean the order is finished, one way or another — anything else is
    // still moving and is what the shopper wants to see at the top.
    var CLOSED = ['delivered', 'cancelled', 'refunded', 'refund_completed'];
    var open = orders.filter(function (o) { return CLOSED.indexOf(String(o.status)) === -1; });

    var stats = document.createElement('div');
    stats.className = 'account-dashboard-stats';
    [
        { label: 'Orders placed', value: String(orders.length) },
        { label: 'In progress', value: String(open.length) }
    ].forEach(function (stat) {
        var item = document.createElement('div');
        item.className = 'account-dashboard-stat';
        var v = document.createElement('strong');
        v.textContent = stat.value;
        var l = document.createElement('span');
        l.textContent = stat.label;
        item.appendChild(v);
        item.appendChild(l);
        stats.appendChild(item);
    });
    summaryEl.appendChild(stats);

    var latest = orders[0];
    var card = document.createElement('div');
    card.className = 'account-dashboard-latest';

    var heading = document.createElement('h3');
    heading.textContent = 'Latest order';
    card.appendChild(heading);

    var meta = document.createElement('p');
    meta.className = 'account-dashboard-latest-meta';
    var num = document.createElement('strong');
    num.textContent = latest.order_number;
    meta.appendChild(num);
    meta.appendChild(document.createTextNode(' · ' + formatDate(latest.created_at) + ' · ' + formatMoney(latest.total)));
    card.appendChild(meta);

    var status = document.createElement('p');
    status.className = 'account-dashboard-latest-status';
    status.setAttribute('data-status', String(latest.status || '').toLowerCase());
    status.textContent = readableStatus(latest.status);
    card.appendChild(status);

    var items = (latest.order_items || []).map(function (i) {
        return i.product_name + (i.variant_label ? ' (' + i.variant_label + ')' : '') + ' × ' + i.quantity;
    });
    if (items.length) {
        var list = document.createElement('p');
        list.className = 'account-dashboard-latest-items';
        list.textContent = items.join(', ');
        card.appendChild(list);
    }

    var view = link('/account/orders/' + latest.id, 'View order details');
    view.className = 'account-dashboard-latest-link';
    card.appendChild(view);

    summaryEl.appendChild(card);
    summaryEl.hidden = false;

    function formatDate(iso) {
        var d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    function formatMoney(value) {
        var n = Number(value);
        if (isNaN(n)) return '';
        return '₹' + n.toLocaleString('en-IN');
    }

    function readableStatus(raw) {
        var map = {
            pending: 'Order placed — we’re getting it ready',
            confirmed: 'Confirmed — being packed',
            packed: 'Packed — awaiting pickup',
            shipped: 'Shipped — on its way to you',
            out_for_delivery: 'Out for delivery',
            delivered: 'Delivered',
            cancelled: 'Cancelled',
            refunded: 'Refunded',
            refund_completed: 'Refunded'
        };
        var key = String(raw || '').toLowerCase();
        // Unknown statuses fall back to the raw value tidied up, rather than showing nothing.
        return map[key] || key.replace(/_/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); });
    }

    // Sidebar logout
    document.querySelectorAll('.my-account-sidebar-item a').forEach(function (a) {
        if (a.textContent.trim().toLowerCase() === 'logout') {
            a.addEventListener('click', function (e) {
                e.preventDefault();
                SaintRomanAuth.logout();
            });
        }
    });
});
