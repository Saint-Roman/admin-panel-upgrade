import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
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

  const [{ data: source }, { data: target }] = await Promise.all([
    supabaseAdmin.from('customers').select('*').eq('id', source_id).maybeSingle(),
    supabaseAdmin.from('customers').select('*').eq('id', target_id).maybeSingle(),
  ]);

  if (!source || !target) {
    return res.status(404).json({ error: 'Source or target customer not found', code: 'NOT_FOUND' });
  }

  // Reassign relational references to preserve full history
  await Promise.all([
    supabaseAdmin.from('orders').update({ customer_id: target_id }).eq('customer_id', source_id),
    supabaseAdmin.from('support_tickets').update({ customer_id: target_id }).eq('customer_id', source_id),
    supabaseAdmin.from('carts').update({ customer_id: target_id }).eq('customer_id', source_id),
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

  await supabaseAdmin.from('customers').update(targetPatch).eq('id', target_id);

  await supabaseAdmin
    .from('customer_merge_logs')
    .insert({
      source_customer_id: source_id,
      target_customer_id: target_id,
      source_snapshot: source,
      merged_by: req.user.email,
      reason,
    })
    .catch(() => {});

  const { error: deleteErr } = await supabaseAdmin.from('customers').delete().eq('id', source_id);
  if (deleteErr) {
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
});

// Unified Customer 360 & Purchase History (with line-level order_items grouped by Order ID)
router.get('/:id/360', requireAuth, requirePermission('customers.view'), async (req, res) => {
  const maskPii = !hasPermission(req.user, 'customers.view_pii');
  const id = req.params.id;

  const [{ data: customer, error }, { data: orders }, { data: tickets }] = await Promise.all([
    supabaseAdmin.from('customers').select('*').eq('id', id).maybeSingle(),
    supabaseAdmin
      .from('orders')
      .select(`
        id, order_number, status, payment_status, payment_method, subtotal, discount_amount,
        shipping_fee, total, created_at,
        order_items(id, variant_id, product_name, variant_label, quantity, unit_price, line_total,
          product_variants(product_id, sku))
      `)
      .eq('customer_id', id)
      .order('created_at', { ascending: false })
      .limit(100),
    supabaseAdmin
      .from('support_tickets')
      .select('id, ticket_number, subject, status, priority, created_at')
      .eq('customer_id', id)
      .order('created_at', { ascending: false })
      .limit(25),
  ]);

  if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });
  if (!customer) return res.status(404).json({ error: 'Customer not found', code: 'NOT_FOUND' });

  const orderList = (orders ?? []).map((o) => ({
    ...o,
    items: (o.order_items ?? []).map((item) => ({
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
  }));

  const orderIds = orderList.map((o) => o.id);
  const { data: returns } =
    orderIds.length > 0
      ? await supabaseAdmin.from('returns').select('*').in('order_id', orderIds).order('created_at', { ascending: false })
      : { data: [] };

  const safeCustomer = maskPii
    ? { ...customer, email: maskEmail(customer.email), phone: maskPhone(customer.phone) }
    : customer;

  res.json({
    customer: safeCustomer,
    orders: orderList,
    returns: returns ?? [],
    tickets: tickets ?? [],
    pii_masked: maskPii,
  });
});

// Channel-specific consent update
router.put('/:id/consent', requireAuth, requirePermission('customers.edit'), validateBody(consentSchema), async (req, res) => {
  const patch = {
    ...req.body,
    consent_updated_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabaseAdmin
    .from('customers')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message, code: 'CONSENT_UPDATE_FAILED' });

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
});

router.post('/', requireAuth, requirePermission('customers.edit'), validateBody(customerCreateSchema), async (req, res) => {
  const { name, email, phone, notes } = req.body;
  const normalizedEmail = email ? email.toLowerCase() : null;

  const { data, error } = await supabaseAdmin
    .from('customers')
    .insert({ name, email: normalizedEmail, phone: phone || null, notes: notes || null })
    .select()
    .single();

  if (error) {
    const isDuplicate = error.message?.toLowerCase().includes('duplicate');
    return res.status(isDuplicate ? 409 : 400).json({
      error: isDuplicate ? 'A customer with this email already exists' : error.message,
      code: isDuplicate ? 'DUPLICATE_CUSTOMER' : 'DB_ERROR',
    });
  }
  res.status(201).json({ customer: { ...data, order_count: 0, lifetime_value: 0 } });
});

router.put('/:id', requireAuth, requirePermission('customers.edit'), validateBody(customerUpdateSchema), async (req, res) => {
  const { name, email, phone, notes } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (name !== undefined) patch.name = name;
  if (email !== undefined) patch.email = email ? email.toLowerCase() : null;
  if (phone !== undefined) patch.phone = phone || null;
  if (notes !== undefined) patch.notes = notes;

  const { data, error } = await supabaseAdmin.from('customers').update(patch).eq('id', req.params.id).select().single();
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ customer: data });
});

router.delete('/:id', requireAuth, requirePermission('customers.edit'), async (req, res) => {
  const { error } = await supabaseAdmin.from('customers').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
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
