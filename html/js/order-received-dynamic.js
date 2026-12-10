// Wires html/order-received.html to the real order via server/routes/public.js
// GET /api/public/orders/:orderNumber.
//
// Before this, the page shipped the template's demo order ("Sophia Brown", "Digital Product
// - 01", a fabricated "Tax: ₹350" line with no backing column on `orders`) and, once that
// was replaced with live data, still had three problems a customer would hit on their very
// first order: the parallax banner said "Order received" while the body underneath could say
// "Order not found"; "No order specified." printed twice; and a confirmed order answered
// none of the questions anyone actually has after paying — when it arrives, what happens
// next, how much to have ready for the courier, who to contact.
(function () {
    var API_BASE = 'https://saint-roman-main.onrender.com/api/public';
    var orderNumber = SaintRomanRoute.param(/^\/order-confirmation\/([^/?#]+)/, 'order');

    var rootEl = document.getElementById('order-confirmation');
    var numberEl = document.getElementById('order-number-value');
    var thanksEl = document.getElementById('order-thanks');
    var emailNoteEl = document.getElementById('order-email-note');
    var paylineEl = document.getElementById('order-payline');
    var paylineLabelEl = document.getElementById('order-payline-label');
    var paylineAmountEl = document.getElementById('order-payline-amount');
    var placedDateEl = document.getElementById('order-step-placed-date');
    var deliveryEstimateEl = document.getElementById('order-step-delivery-estimate');
    var shippingListEl = document.getElementById('shipping-address-list');
    var itemsListEl = document.getElementById('order-receive-list');
    var missingReasonEl = document.getElementById('order-missing-reason');
    var stepsEl = document.getElementById('order-steps');

    var PAYMENT_METHOD_LABELS = { cod: 'Cash on Delivery' };

    // How far the order has already travelled, so the three steps aren't all equally grey on
    // an order that has in fact already shipped (the link stays valid and gets revisited).
    var STATUS_STEP = {
        pending: 0, confirmed: 0, processing: 0,
        packed: 1, ready_to_ship: 1, shipped: 1,
        delivered: 2,
    };

    function setState(state) {
        if (rootEl) rootEl.setAttribute('data-order-state', state);
    }

    function text(tag, value, className) {
        var el = document.createElement(tag);
        el.textContent = value;
        if (className) el.className = className;
        return el;
    }

    // Every value below is customer-supplied and stored, so it is written with textContent or
    // createTextNode. The previous version concatenated product names, order notes, phone and
    // email straight into innerHTML, including inside href attributes.
    function row(label, value, className) {
        var li = document.createElement('li');
        if (className) li.className = className;
        li.appendChild(document.createTextNode(label));
        var span = document.createElement('span');
        span.textContent = value;
        li.appendChild(span);
        return li;
    }

    function formatDate(value) {
        if (!value) return '';
        var d = new Date(value);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
    }

    // Working days, Monday to Saturday — the couriers that serve most Indian pincodes do not
    // deliver on Sundays, so counting plain calendar days would quietly promise a day early.
    function addWorkingDays(from, days) {
        var d = new Date(from.getTime());
        var added = 0;
        while (added < days) {
            d.setDate(d.getDate() + 1);
            if (d.getDay() !== 0) added++;
        }
        return d;
    }

    function shortDate(d) {
        return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    }

    function showMissing(message) {
        if (missingReasonEl) missingReasonEl.textContent = message;
        setState('missing');
    }

    if (!orderNumber) {
        showMissing('This page needs an order number. Open the link from your confirmation email, or find the order in your order history.');
        return;
    }

    fetch(API_BASE + '/orders/' + encodeURIComponent(orderNumber))
        .then(function (res) {
            if (res.status === 404) throw new Error('not-found');
            if (!res.ok) throw new Error('unavailable');
            return res.json();
        })
        .then(function (data) {
            var order = data.order;
            var items = order.order_items || [];
            var paymentMethodLabel = order.payment_method
                ? (PAYMENT_METHOD_LABELS[order.payment_method] || order.payment_method)
                : 'Not recorded';

            if (numberEl) numberEl.textContent = order.order_number;

            // Greet by first name when there is one, rather than a generic line.
            var firstName = String(order.customer_name || '').trim().split(/\s+/)[0];
            if (thanksEl && firstName) {
                thanksEl.textContent = 'Thank you, ' + firstName + ' — your order is confirmed';
            }

            if (emailNoteEl && order.customer_email) {
                emailNoteEl.textContent = ' · confirmation sent to ' + order.customer_email;
            }

            // Cash on delivery: say the amount to keep ready, in words the customer acts on.
            if (paylineEl && order.payment_method === 'cod') {
                paylineLabelEl.textContent = 'Keep ready for the courier (cash on delivery)';
                paylineAmountEl.textContent = EllroaCurrency.format(order.total);
                paylineEl.hidden = false;
            }

            if (placedDateEl) placedDateEl.textContent = formatDate(order.created_at) || 'Just now';

            // Mark how far along the order already is.
            if (stepsEl) {
                var reached = STATUS_STEP[order.status];
                if (typeof reached !== 'number') reached = 0;
                stepsEl.querySelectorAll('.order-step').forEach(function (step, i) {
                    step.setAttribute('data-done', i <= reached ? 'true' : 'false');
                });
            }

            // ── Order summary ──
            itemsListEl.textContent = '';
            itemsListEl.appendChild(row('Product', 'Total', 'order-receive-content-list-title'));
            items.forEach(function (item) {
                var label = item.product_name +
                    (item.variant_label ? ' (' + item.variant_label + ')' : '') +
                    ' × ' + item.quantity;
                itemsListEl.appendChild(row(label, EllroaCurrency.format(item.line_total)));
            });
            itemsListEl.appendChild(row('Subtotal', EllroaCurrency.format(order.subtotal)));
            if (order.discount_amount > 0) {
                itemsListEl.appendChild(row(
                    'Discount' + (order.coupon_code ? ' (' + order.coupon_code + ')' : ''),
                    '-' + EllroaCurrency.format(order.discount_amount)
                ));
            }
            // POST /orders never sets shipping_fee, so this reads "Free" for every order placed
            // through the storefront; the branch is here for orders raised in the admin, which
            // can carry one.
            itemsListEl.appendChild(row(
                'Delivery',
                order.shipping_fee > 0 ? EllroaCurrency.format(order.shipping_fee) : 'Free'
            ));
            itemsListEl.appendChild(row('Total', EllroaCurrency.format(order.total), 'order-receive-total'));
            itemsListEl.appendChild(row('Payment', paymentMethodLabel));
            if (order.notes) itemsListEl.appendChild(row('Your note', order.notes));

            // ── Delivery address ──
            var addr = order.shipping_address || {};
            shippingListEl.textContent = '';
            if (order.customer_name) shippingListEl.appendChild(text('li', order.customer_name));
            // district is kept for orders placed before the checkout form moved to a State field.
            var addressParts = [addr.address, addr.landmark, addr.city, addr.state || addr.district, addr.pincode, addr.country].filter(Boolean);
            if (addressParts.length) {
                shippingListEl.appendChild(text('li', addressParts.join(', ')));
            } else {
                shippingListEl.appendChild(text('li', 'No address on file for this order.'));
            }
            if (order.customer_phone) {
                var phoneLi = document.createElement('li');
                var tel = document.createElement('a');
                tel.href = 'tel:' + String(order.customer_phone).replace(/[^\d+]/g, '');
                tel.textContent = order.customer_phone;
                phoneLi.appendChild(tel);
                shippingListEl.appendChild(phoneLi);
            }

            setState('found');

            // The delivery window is admin-set (settings.delivery_estimate_min_days /
            // _max_days, phase21). Unset means no estimate is shown at all — the page must
            // never invent a date nobody at Saint Roman has committed to.
            renderDeliveryEstimate(order);
        })
        .catch(function (err) {
            if (err && err.message === 'not-found') {
                showMissing('We have no order with that number. Check the link in your confirmation email, or open your order history.');
            } else {
                showMissing('We couldn’t reach our system just now. Your order is safe — try again in a moment, or open your order history.');
            }
        });

    function renderDeliveryEstimate(order) {
        if (!deliveryEstimateEl) return;

        fetch(API_BASE + '/settings')
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data) {
                var s = (data && data.settings) || null;
                if (!s) return;

                var min = Number(s.delivery_estimate_min_days);
                var max = Number(s.delivery_estimate_max_days);
                if (!isFinite(min) || !isFinite(max) || min <= 0 || max <= 0 || max < min) return;

                var placed = new Date(order.created_at);
                if (isNaN(placed.getTime())) return;

                var from = addWorkingDays(placed, min);
                var to = addWorkingDays(placed, max);
                var window = min === max ? shortDate(to) : shortDate(from) + ' – ' + shortDate(to);

                deliveryEstimateEl.textContent = 'Expected ' + window + '. Pay the courier when it arrives.';
            })
            .catch(function () { /* No estimate is better than a guessed one. */ });
    }
})();
