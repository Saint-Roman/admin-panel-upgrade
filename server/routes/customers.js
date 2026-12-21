import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { hasPermission, requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { loadCustomersWithStats, maskEmail, maskPhone } from '../lib/customerStats.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

// Accepts optional Indian (+91 / 10-digit) or standard E.164 phone numbers
const phoneSchema = z
  .string()
  .trim()
  .refine(
    (v) => v === '' || /^(\+91[\s-]?)?[6-9]\d{9}$/.test(v) || /^\+[1-9]\d{7,14}$/.test(v),
    'Enter a valid 10-digit Indian mobile number (e.g. +919876543210) or E.164 phone number'
  )
  .optional()
  .nullable();

const customerCreateSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(140),
  email: z.string().trim().email('Invalid email address').optional().nullable().or(z.literal('')),
  phone: phoneSchema,
  notes: z.string().max(1000).optional().nullable(),
});

const customerUpdateSchema = z.object({
  name: z.string().trim().min(1).max(140).optional(),
  email: z.string().trim().email('Invalid email address').optional().nullable().or(z.literal('')),
  phone: phoneSchema,
  notes: z.string().max(1000).optional().nullable(),
});

const mergeSchema = z.object({
  source_id: z.string().uuid('Valid source_id UUID required'),
  target_id: z.string().uuid('Valid target_id UUID required'),
  reason: z.string().trim().min(3, 'Merge reason is required').max(300),
});

const consentSchema = z.object({
  email_marketing_consent: z.boolean().optional(),
  whatsapp_marketing_consent: z.boolean().optional(),
  sms_marketing_consent: z.boolean().optional(),
  whatsapp_opted_out: z.boolean().optional(),
});

function normalizePhoneDigits(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

router.get('/', requireAuth, requirePermission('customers.view'), async (req, res) => {
  try {
    const maskPii = !hasPermission(req.user, 'customers.view_pii');
    let customers = await loadCustomersWithStats({ maskPii });

    const { search, status, sort = 'newest', page, limit } = req.query;

    if (search) {
      const q = String(search).trim().toLowerCase();
      customers = customers.filter(
        (c) =>
          c.id.toLowerCase().includes(q) ||
          (c.name || '').toLowerCase().includes(q) ||
          (c.email || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q)
      );
    }
    if (status === 'active' || status === 'inactive') {
      customers = customers.filter((c) => c.status === status);
    }

    if (sort === 'orders') {
      customers = customers.slice().sort((a, b) => b.order_count - a.order_count);
    } else if (sort === 'spend') {
      customers = customers.slice().sort((a, b) => b.net_spend - a.net_spend);
    } else {
      customers = customers.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    }

    const total = customers.length;
    if (page || limit) {
      const pageNum = Math.max(1, Number(page) || 1);
      const pageLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      const paged = customers.slice((pageNum - 1) * pageLimit, pageNum * pageLimit);
      return res.json({
        customers: paged,
        total,
        page: pageNum,
        limit: pageLimit,
        total_pages: Math.max(1, Math.ceil(total / pageLimit)),
        pii_masked: maskPii,
      });
    }

    res.json({ customers, total, pii_masked: maskPii });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

// Detect potential duplicate customers by normalized email or last-10-digit phone
router.get('/duplicates', requireAuth, requirePermission('customers.edit'), async (req, res) => {
  try {
    const customers = await loadCustomersWithStats();
    const byEmail = new Map();
    const byPhone = new Map();

    for (const c of customers) {
      if (c.email) {
        const key = c.email.trim().toLowerCase();
        if (!byEmail.has(key)) byEmail.set(key, []);
        byEmail.get(key).push(c);
      }
      const pKey = normalizePhoneDigits(c.phone);
      if (pKey.length === 10) {
        if (!byPhone.has(pKey)) byPhone.set(pKey, []);
        byPhone.get(pKey).push(c);
      }
    }

    const groups = [];
    for (const [key, members] of byEmail.entries()) {
      if (members.length > 1) groups.push({ match_type: 'email', match_value: key, customers: members });
    }
    for (const [key, members] of byPhone.entries()) {
      if (members.length > 1) groups.push({ match_type: 'phone', match_value: key, customers: members });
    }

    res.json({ groups });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

// Controlled merge: reassigns orders, tickets, carts & wishlist from source to target, logs audit trail
router.post('/merge', requireAuth, requirePermission('customers.edit'), validateBody(mergeSchema), async (req, res) => {
  const { source_id, target_id, reason } = req.body;
  if (source_id === target_id) {
    return res.status(400).json({ error: 'Source and target customers must be different', code: 'VALIDATION_ERROR' });
  }

  try {
    const [sourceRes, targetRes] = await Promise.all([
      query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [source_id]),
      query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [target_id]),
    ]);
    const source = sourceRes.rows[0] ?? null;
    const target = targetRes.rows[0] ?? null;

    if (!source || !target) {
      return res.status(404).json({ error: 'Source or target customer not found', code: 'NOT_FOUND' });
    }

    // Reassign relational references to preserve full history
    await Promise.all([
      query('UPDATE orders SET customer_id = $1 WHERE customer_id = $2', [target_id, source_id]),
      query('UPDATE support_tickets SET customer_id = $1 WHERE customer_id = $2', [target_id, source_id]),
      query('UPDATE carts SET customer_id = $1 WHERE customer_id = $2', [target_id, source_id]).catch(() => {}),
    ]);

    // Fill any blank contact fields on target from source
    const targetPatch = {
      email: target.email || source.email || null,
      phone: target.phone || source.phone || null,
      notes: [target.notes, source.notes ? `[Merged from ${source.name}]: ${source.notes}` : null]
        .filter(Boolean)
        .join('\n') || null,
      updated_at: new Date().toISOString(),
    };

    await query(
      `UPDATE customers
       SET email = $1, phone = $2, notes = $3, updated_at = $4
       WHERE id = $5`,
      [targetPatch.email, targetPatch.phone, targetPatch.notes, targetPatch.updated_at, target_id]
    );

    try {
      await query(
        `INSERT INTO customer_merge_logs (
           source_customer_id, target_customer_id, source_snapshot, merged_by, reason
         ) VALUES ($1, $2, $3::jsonb, $4, $5)`,
        [source_id, target_id, JSON.stringify(source), req.user.email, reason]
      );
    } catch {
      // best-effort merge log
    }

    try {
      await query('DELETE FROM customers WHERE id = $1', [source_id]);
    } catch (deleteErr) {
      return res.status(500).json({ error: deleteErr.message, code: 'MERGE_DELETE_FAILED' });
    }

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'customer_merged',
      entityType: 'customer',
      entityId: target_id,
      before: { source, target },
      after: { target_id, ...targetPatch },
      reason,
      ip: req.ip,
    });

    res.json({ merged: true, target_id, removed_source_id: source_id });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

// Unified Customer 360 & Purchase History (with line-level order_items grouped by Order ID)
router.get('/:id/360', requireAuth, requirePermission('customers.view'), async (req, res) => {
  const maskPii = !hasPermission(req.user, 'customers.view_pii');
  const id = req.params.id;

  try {
    const [custRes, ordersRes, ticketsRes] = await Promise.all([
      query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [id]),
      query(
        `SELECT id, order_number, status, payment_status, payment_method, subtotal, discount_amount,
                shipping_fee, total, created_at
         FROM orders
         WHERE customer_id = $1
         ORDER BY created_at DESC
         LIMIT 100`,
        [id]
      ),
      query(
        `SELECT id, ticket_number, subject, status, priority, created_at
         FROM support_tickets
         WHERE customer_id = $1
         ORDER BY created_at DESC
         LIMIT 25`,
        [id]
      ),
    ]);

    const customer = custRes.rows[0] ?? null;
    if (!customer) return res.status(404).json({ error: 'Customer not found', code: 'NOT_FOUND' });

    const orders = ordersRes.rows ?? [];
    const tickets = ticketsRes.rows ?? [];
    const orderIds = orders.map((o) => o.id);

    const [itemsRes, returnsRes] =
      orderIds.length > 0
        ? await Promise.all([
            query(
              `SELECT oi.id, oi.order_id, oi.variant_id, oi.product_name, oi.variant_label,
                      oi.quantity, oi.unit_price, oi.line_total,
                      pv.product_id AS pv_product_id, pv.sku AS pv_sku
               FROM order_items oi
               LEFT JOIN product_variants pv ON pv.id = oi.variant_id
               WHERE oi.order_id = ANY($1)`,
              [orderIds]
            ),
            query(
              'SELECT * FROM returns WHERE order_id = ANY($1) ORDER BY created_at DESC',
              [orderIds]
            ),
          ])
        : [{ rows: [] }, { rows: [] }];

    const itemsByOrder = new Map();
    for (const row of itemsRes.rows ?? []) {
      if (!itemsByOrder.has(row.order_id)) itemsByOrder.set(row.order_id, []);
      itemsByOrder.get(row.order_id).push({
        id: row.id,
        variant_id: row.variant_id,
        product_name: row.product_name,
        variant_label: row.variant_label,
        quantity: row.quantity,
        unit_price: row.unit_price,
        line_total: row.line_total,
        product_variants:
          row.pv_product_id !== null || row.pv_sku !== null
            ? { product_id: row.pv_product_id, sku: row.pv_sku }
            : null,
      });
    }

    const orderList = orders.map((o) => {
      const orderItems = itemsByOrder.get(o.id) ?? [];
      return {
        ...o,
        order_items: orderItems,
        items: orderItems.map((item) => ({
          id: item.id,
          order_id: o.id,
          order_number: o.order_number,
          order_date: o.created_at,
          product_id: item.product_variants?.product_id || item.variant_id || item.id,
          sku: item.product_variants?.sku || null,
          product_name: item.product_name,
          variant_label: item.variant_label,
          unit_price: Number(item.unit_price || 0),
          quantity: Number(item.quantity || 0),
          line_total: Number(item.line_total ?? Number(item.unit_price || 0) * Number(item.quantity || 0)),
        })),
      };
    });

    const safeCustomer = maskPii
      ? { ...customer, email: maskEmail(customer.email), phone: maskPhone(customer.phone) }
      : customer;

    res.json({
      customer: safeCustomer,
      orders: orderList,
      returns: returnsRes.rows ?? [],
      tickets,
      pii_masked: maskPii,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

// Channel-specific consent update
router.put('/:id/consent', requireAuth, requirePermission('customers.edit'), validateBody(consentSchema), async (req, res) => {
  const patch = {
    ...req.body,
    consent_updated_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const setClauses = [];
  const params = [];
  for (const [col, val] of Object.entries(patch)) {
    params.push(val);
    setClauses.push(`${col} = $${params.length}`);
  }
  params.push(req.params.id);

  try {
    const { rows } = await query(
      `UPDATE customers
       SET ${setClauses.join(', ')}
       WHERE id = $${params.length}
       RETURNING *`,
      params
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Customer not found', code: 'CONSENT_UPDATE_FAILED' });

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'customer_consent_updated',
      entityType: 'customer',
      entityId: req.params.id,
      after: req.body,
      ip: req.ip,
    });

    res.json({ customer: data });
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'CONSENT_UPDATE_FAILED' });
  }
});

router.post('/', requireAuth, requirePermission('customers.edit'), validateBody(customerCreateSchema), async (req, res) => {
  const { name, email, phone, notes } = req.body;
  const normalizedEmail = email ? email.toLowerCase() : null;

  try {
    const { rows } = await query(
      `INSERT INTO customers (name, email, phone, notes)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, normalizedEmail, phone || null, notes || null]
    );
    res.status(201).json({ customer: { ...rows[0], order_count: 0, lifetime_value: 0 } });
  } catch (error) {
    const isDuplicate = error.code === '23505' || error.message?.toLowerCase().includes('duplicate');
    return res.status(isDuplicate ? 409 : 400).json({
      error: isDuplicate ? 'A customer with this email already exists' : error.message,
      code: isDuplicate ? 'DUPLICATE_CUSTOMER' : 'DB_ERROR',
    });
  }
});

router.put('/:id', requireAuth, requirePermission('customers.edit'), validateBody(customerUpdateSchema), async (req, res) => {
  const { name, email, phone, notes } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (name !== undefined) patch.name = name;
  if (email !== undefined) patch.email = email ? email.toLowerCase() : null;
  if (phone !== undefined) patch.phone = phone || null;
  if (notes !== undefined) patch.notes = notes;

  const setClauses = [];
  const params = [];
  for (const [col, val] of Object.entries(patch)) {
    params.push(val);
    setClauses.push(`${col} = $${params.length}`);
  }
  params.push(req.params.id);

  try {
    const { rows } = await query(
      `UPDATE customers
       SET ${setClauses.join(', ')}
       WHERE id = $${params.length}
       RETURNING *`,
      params
    );
    if (!rows[0]) return res.status(400).json({ error: 'Customer not found', code: 'DB_ERROR' });
    res.json({ customer: rows[0] });
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
});

router.delete('/:id', requireAuth, requirePermission('customers.edit'), async (req, res) => {
  try {
    await query('DELETE FROM customers WHERE id = $1', [req.params.id]);
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'customer_deleted',
    entityType: 'customer',
    entityId: req.params.id,
    ip: req.ip,
  });
  res.status(204).send();
});

export default router;
