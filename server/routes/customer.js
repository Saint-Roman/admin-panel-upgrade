import { Router } from 'express';
import { supabaseAdmin, supabaseAnon } from '../config/supabase.js';
import { query, withTransaction } from '../config/db.js';

const router = Router();

// Every route here is a storefront customer acting on their own data — verifies the Supabase
// access token (same mechanism as the admin panel's requireAuth) and resolves it to a `customers`
// row via `customers.auth_user_id`. Deliberately NOT reusing server/middleware/auth.js's
// requireAuth as-is: that middleware also reads `profiles.role`, which doesn't apply to
// customers and would be a wasted/irrelevant lookup here.
export async function requireCustomer(req, res, next) {
    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
        return res.status(401).json({ error: 'Missing bearer token' });
    }

    const { data, error } = await supabaseAnon.auth.getUser(token);
    if (error || !data?.user) {
        return res.status(401).json({ error: 'Invalid or expired session' });
    }

    let customer = null;
    try {
        const { rows } = await query(
            'SELECT * FROM customers WHERE auth_user_id = $1 LIMIT 1',
            [data.user.id]
        );
        customer = rows[0] ?? null;

        // Supabase's on_auth_user_created trigger does not fire against AWS RDS, so lazily
        // link an existing unlinked customer row by email or insert a new one matching
        // the original handle_new_user() logic.
        if (!customer && (data.user.user_metadata?.account_type === 'customer' || data.user.email)) {
            const meta = data.user.user_metadata || {};
            const firstName = meta.first_name ?? null;
            const lastName = meta.last_name ?? null;
            const email = data.user.email || null;

            if (email) {
                const linked = await query(
                    `UPDATE customers
                     SET auth_user_id = $1,
                         first_name = COALESCE($2, first_name),
                         last_name = COALESCE($3, last_name),
                         updated_at = NOW()
                     WHERE LOWER(email) = LOWER($4) AND auth_user_id IS NULL
                     RETURNING *`,
                    [data.user.id, firstName, lastName, email]
                );
                customer = linked.rows[0] ?? null;
            }

            if (!customer) {
                const fullName =
                    [firstName, lastName].filter(Boolean).join(' ').trim() || email || 'Customer';
                try {
                    const inserted = await query(
                        `INSERT INTO customers (auth_user_id, first_name, last_name, name, email)
                         VALUES ($1, $2, $3, $4, $5)
                         RETURNING *`,
                        [data.user.id, firstName, lastName, fullName, email]
                    );
                    customer = inserted.rows[0] ?? null;
                } catch (insertErr) {
                    if (insertErr.code === '23505') {
                        const retry = await query(
                            'SELECT * FROM customers WHERE auth_user_id = $1 LIMIT 1',
                            [data.user.id]
                        );
                        customer = retry.rows[0] ?? null;
                    } else {
                        throw insertErr;
                    }
                }
            }
        }
    } catch {
        return res.status(500).json({ error: 'Failed to load customer account' });
    }

    if (!customer) {
        return res.status(404).json({ error: 'No customer account found for this login' });
    }

    req.authUser = data.user;
    req.customer = customer;
    next();
}

router.use(requireCustomer);

// ── Profile ── matches account-details.js / account-dashboard.js, which read
// first_name / last_name / display_name / email / phone directly off the response.
router.get('/profile', (req, res) => {
    const { id, first_name, last_name, display_name, email, phone, created_at } = req.customer;
    res.json({ id, first_name, last_name, display_name, email, phone, created_at });
});

router.put('/profile', async (req, res) => {
    const { first_name, last_name, display_name, phone } = req.body;
    const updates = { updated_at: new Date().toISOString() };
    if (first_name !== undefined) updates.first_name = first_name;
    if (last_name !== undefined) updates.last_name = last_name;
    if (display_name !== undefined) updates.display_name = display_name;
    if (phone !== undefined) updates.phone = phone;
    // Keep the legacy `name` column (used elsewhere, e.g. admin order records) roughly in sync.
    if (first_name !== undefined || last_name !== undefined) {
        updates.name = [first_name ?? req.customer.first_name, last_name ?? req.customer.last_name]
            .filter(Boolean)
            .join(' ')
            .trim() || req.customer.name;
    }

    const setClauses = [];
    const params = [];
    for (const [col, val] of Object.entries(updates)) {
        params.push(val);
        setClauses.push(`${col} = $${params.length}`);
    }
    params.push(req.customer.id);

    try {
        const { rows } = await query(
            `UPDATE customers
             SET ${setClauses.join(', ')}
             WHERE id = $${params.length}
             RETURNING id, first_name, last_name, display_name, email, phone, created_at`,
            params
        );
        if (!rows[0]) return res.status(500).json({ error: 'Failed to update profile' });
        res.json(rows[0]);
    } catch {
        return res.status(500).json({ error: 'Failed to update profile' });
    }
});

// account-details.js sends { new_password }, and reads res.success / res.error.
router.put('/password', async (req, res) => {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const { error } = await supabaseAdmin.auth.admin.updateUserById(req.authUser.id, {
        password: new_password,
    });
    if (error) return res.status(500).json({ error: error.message || 'Failed to update password' });
    res.json({ success: true });
});

// ── Addresses ── account-addresses.js expects exactly ONE billing + ONE shipping address,
// returned as { billing, shipping }, and upserts one of them at a time via PUT with { type, ... }.
router.get('/addresses', async (req, res) => {
    try {
        const { rows: data } = await query(
            'SELECT * FROM customer_addresses WHERE customer_id = $1',
            [req.customer.id]
        );
        const billing = data.find((a) => a.type === 'billing') || null;
        const shipping = data.find((a) => a.type === 'shipping') || null;
        res.json({ billing, shipping });
    } catch {
        return res.status(500).json({ error: 'Failed to load addresses' });
    }
});

router.put('/addresses', async (req, res) => {
    const { type, full_name, phone, address_line1, address_line2, city, state, postal_code, country } = req.body;

    if (type !== 'billing' && type !== 'shipping') {
        return res.status(400).json({ error: 'type must be "billing" or "shipping"' });
    }
    if (!full_name || !address_line1 || !city || !state || !postal_code) {
        return res.status(400).json({ error: 'Missing required address fields' });
    }

    try {
        const { rows } = await query(
            `INSERT INTO customer_addresses (
                customer_id, type, full_name, phone, address_line1, address_line2,
                city, state, postal_code, country, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (customer_id, type) DO UPDATE SET
                full_name = EXCLUDED.full_name,
                phone = EXCLUDED.phone,
                address_line1 = EXCLUDED.address_line1,
                address_line2 = EXCLUDED.address_line2,
                city = EXCLUDED.city,
                state = EXCLUDED.state,
                postal_code = EXCLUDED.postal_code,
                country = EXCLUDED.country,
                updated_at = EXCLUDED.updated_at
             RETURNING *`,
            [
                req.customer.id,
                type,
                full_name,
                phone || null,
                address_line1,
                address_line2 || null,
                city,
                state,
                postal_code,
                country || 'India',
                new Date().toISOString(),
            ]
        );
        res.json(rows[0]);
    } catch {
        return res.status(500).json({ error: 'Failed to save address' });
    }
});

// ── Orders (read-only — order creation happens through checkout, not here) ──
// account-orders.js expects { orders: [...] }.
router.get('/orders', async (req, res) => {
    try {
        const { rows: orders } = await query(
            `SELECT id, order_number, status, total, created_at
             FROM orders
             WHERE customer_id = $1
             ORDER BY created_at DESC`,
            [req.customer.id]
        );

        if (orders.length === 0) {
            return res.json({ orders: [] });
        }

        const orderIds = orders.map((o) => o.id);
        const { rows: items } = await query(
            `SELECT id, order_id, product_name, variant_label, quantity, unit_price, line_total
             FROM order_items
             WHERE order_id = ANY($1)`,
            [orderIds]
        );

        const itemsByOrder = new Map();
        for (const item of items) {
            if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
            itemsByOrder.get(item.order_id).push({
                id: item.id,
                product_name: item.product_name,
                variant_label: item.variant_label,
                quantity: item.quantity,
                unit_price: item.unit_price,
                line_total: item.line_total,
            });
        }

        const data = orders.map((o) => ({
            ...o,
            order_items: itemsByOrder.get(o.id) || [],
        }));

        res.json({ orders: data });
    } catch {
        return res.status(500).json({ error: 'Failed to load orders' });
    }
});

router.get('/orders/:id', async (req, res) => {
    try {
        const { rows: orderRows } = await query(
            'SELECT * FROM orders WHERE id = $1 AND customer_id = $2 LIMIT 1',
            [req.params.id, req.customer.id]
        );
        const order = orderRows[0];
        if (!order) return res.status(404).json({ error: 'Order not found' });

        const { rows: orderItems } = await query(
            'SELECT * FROM order_items WHERE order_id = $1',
            [order.id]
        );
        res.json({ ...order, order_items: orderItems });
    } catch {
        return res.status(500).json({ error: 'Failed to load order' });
    }
});

// ── Wishlist ── account-wishlist.js expects { wishlist: [...] } with product fields
// flattened directly onto each item, and item.id used as the DELETE /wishlist/:id product id.
router.get('/wishlist', async (req, res) => {
    try {
        const { rows: wishlist } = await query(
            `SELECT
                p.id, p.name, p.slug, p.image_url, p.base_price, p.compare_at_price, p.status,
                w.created_at AS wishlisted_at
             FROM customer_wishlist w
             INNER JOIN products p ON p.id = w.product_id
             WHERE w.customer_id = $1
             ORDER BY w.created_at DESC`,
            [req.customer.id]
        );
        res.json({ wishlist });
    } catch {
        return res.status(500).json({ error: 'Failed to load wishlist' });
    }
});

router.post('/wishlist', async (req, res) => {
    const { product_id } = req.body;
    if (!product_id) return res.status(400).json({ error: 'product_id is required' });

    try {
        await query(
            'INSERT INTO customer_wishlist (customer_id, product_id) VALUES ($1, $2)',
            [req.customer.id, product_id]
        );
    } catch (error) {
        // Already wishlisted — treat as success rather than a 500 (unique constraint on customer_id+product_id).
        if (error.code !== '23505') {
            return res.status(500).json({ error: 'Failed to add to wishlist' });
        }
    }
    res.status(201).json({ success: true });
});

router.delete('/wishlist/:productId', async (req, res) => {
    try {
        const result = await query(
            'DELETE FROM customer_wishlist WHERE product_id = $1 AND customer_id = $2',
            [req.params.productId, req.customer.id]
        );
        if (!result.rowCount) return res.status(404).json({ error: 'Not in wishlist' });
        res.json({ success: true });
    } catch {
        return res.status(500).json({ error: 'Failed to remove from wishlist' });
    }
});

// ── Cart sync ── the storefront cart itself still lives entirely in the browser's localStorage
// (html/js/saint-roman-cart.js) — this just mirrors it server-side on every mutation (best-effort,
// fire-and-forget from the client) so the admin Abandoned Carts page and reminder scheduler
// (server/lib/abandonedCarts.js) have something to read. Full-replace, not a diff/patch, since
// the client always sends its complete current cart.
router.post('/cart', async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const rows = items
        .filter((i) => i && i.variant_id && Number(i.quantity) > 0)
        .map((i) => ({ variant_id: i.variant_id, quantity: Math.floor(Number(i.quantity)) }));

    if (rows.length === 0) {
        // Empty cart — nothing to abandon.
        try {
            await query('DELETE FROM carts WHERE customer_id = $1', [req.customer.id]);
            return res.json({ success: true });
        } catch {
            return res.status(500).json({ error: 'Failed to sync cart' });
        }
    }

    try {
        await withTransaction(async (client) => {
            const { rows: cartRows } = await client.query(
                `INSERT INTO carts (customer_id, notified_at, updated_at)
                 VALUES ($1, NULL, $2)
                 ON CONFLICT (customer_id) DO UPDATE SET
                    notified_at = NULL,
                    updated_at = EXCLUDED.updated_at
                 RETURNING id`,
                [req.customer.id, new Date().toISOString()]
            );
            const cartId = cartRows[0].id;

            await client.query('DELETE FROM cart_items WHERE cart_id = $1', [cartId]);

            const values = [];
            const placeholders = rows.map((r, idx) => {
                const base = idx * 3;
                values.push(cartId, r.variant_id, r.quantity);
                return `($${base + 1}, $${base + 2}, $${base + 3})`;
            });
            await client.query(
                `INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ${placeholders.join(', ')}`,
                values
            );
        });
        res.json({ success: true });
    } catch {
        return res.status(500).json({ error: 'Failed to sync cart' });
    }
});

// Self-service promotional communication preferences (unchecked by default on storefront/app;
// strictly separate from transactional order notifications).
router.put('/consent', async (req, res) => {
    const patch = {
        consent_updated_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
    };
    if (typeof req.body.whatsapp_marketing_consent === 'boolean') {
        patch.whatsapp_marketing_consent = req.body.whatsapp_marketing_consent;
        patch.whatsapp_opted_out = !req.body.whatsapp_marketing_consent;
    }
    if (typeof req.body.email_marketing_consent === 'boolean') {
        patch.email_marketing_consent = req.body.email_marketing_consent;
    }
    if (typeof req.body.sms_marketing_consent === 'boolean') {
        patch.sms_marketing_consent = req.body.sms_marketing_consent;
    }
    if (typeof req.body.source === 'string' && req.body.source.trim()) {
        patch.whatsapp_consent_source = req.body.source.trim().slice(0, 60);
    }

    const setClauses = [];
    const params = [];
    for (const [col, val] of Object.entries(patch)) {
        params.push(val);
        setClauses.push(`${col} = $${params.length}`);
    }
    params.push(req.customer.id);

    try {
        const { rows } = await query(
            `UPDATE customers
             SET ${setClauses.join(', ')}
             WHERE id = $${params.length}
             RETURNING id, whatsapp_marketing_consent, email_marketing_consent, sms_marketing_consent,
                       whatsapp_opted_out, whatsapp_consent_source, consent_updated_at`,
            params
        );
        if (!rows[0]) return res.status(400).json({ error: 'Customer not found' });
        res.json({ consent: rows[0] });
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }
});

export default router;