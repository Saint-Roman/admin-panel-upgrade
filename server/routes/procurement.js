import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { adjustStock, requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

function makeDocNumber(prefix) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${ymd}-${rand}`;
}

async function ensureLocationBalanceRow(locationId, variantId) {
  const { data: existing } = await supabaseAdmin
    .from('location_inventory')
    .select('*')
    .eq('location_id', locationId)
    .eq('variant_id', variantId)
    .maybeSingle();

  if (existing) return existing;

  const { data: created, error } = await supabaseAdmin
    .from('location_inventory')
    .insert({ location_id: locationId, variant_id: variantId, on_hand: 0, reserved: 0, in_transit: 0, damaged: 0, quarantined: 0 })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return created;
}

// ─── Locations ──────────────────────────────────────────────────────────

router.get('/locations', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const [{ data: locations, error }, { data: balances }] = await Promise.all([
    supabaseAdmin.from('inventory_locations').select('*').order('is_default', { ascending: false }).order('name'),
    supabaseAdmin.from('location_inventory').select('location_id, on_hand, reserved, in_transit, damaged, quarantined'),
  ]);
  if (error) return res.status(500).json({ error: error.message });

  const totalsByLoc = new Map();
  for (const b of balances || []) {
    const cur = totalsByLoc.get(b.location_id) || { on_hand: 0, reserved: 0, in_transit: 0, damaged: 0, quarantined: 0 };
    cur.on_hand += b.on_hand || 0;
    cur.reserved += b.reserved || 0;
    cur.in_transit += b.in_transit || 0;
    cur.damaged += b.damaged || 0;
    cur.quarantined += b.quarantined || 0;
    totalsByLoc.set(b.location_id, cur);
  }

  const decorated = (locations || []).map((l) => ({
    ...l,
    stock_totals: totalsByLoc.get(l.id) || { on_hand: 0, reserved: 0, in_transit: 0, damaged: 0, quarantined: 0 },
  }));

  res.json({ locations: decorated });
});

router.post('/locations', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, address, city, state, pincode, is_default, is_active } = req.body;
  if (!name?.trim() || !code?.trim()) {
    return res.status(400).json({ error: 'Location name and code are required' });
  }

  if (is_default) {
    await supabaseAdmin.from('inventory_locations').update({ is_default: false }).eq('is_default', true);
  }

  const { data, error } = await supabaseAdmin
    .from('inventory_locations')
    .insert({
      name: name.trim(),
      code: code.trim().toUpperCase(),
      address: address || null,
      city: city || null,
      state: state || null,
      pincode: pincode || null,
      is_default: Boolean(is_default),
      is_active: is_active !== false,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Location code already exists' });
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'create',
    entityType: 'inventory_location',
    entityId: data.id,
    details: { name: data.name, code: data.code },
  });

  res.status(201).json({ location: data });
});

router.put('/locations/:id', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, address, city, state, pincode, is_default, is_active } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (name !== undefined) patch.name = String(name).trim();
  if (code !== undefined) patch.code = String(code).trim().toUpperCase();
  if (address !== undefined) patch.address = address || null;
  if (city !== undefined) patch.city = city || null;
  if (state !== undefined) patch.state = state || null;
  if (pincode !== undefined) patch.pincode = pincode || null;
  if (is_active !== undefined) patch.is_active = Boolean(is_active);
  if (is_default !== undefined) {
    patch.is_default = Boolean(is_default);
    if (patch.is_default) {
      await supabaseAdmin.from('inventory_locations').update({ is_default: false }).neq('id', req.params.id);
    }
  }

  const { data, error } = await supabaseAdmin
    .from('inventory_locations')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ location: data });
});

// ─── Stock Transfers (request -> approve -> dispatch [in_transit] -> receive) ─

router.get('/transfers', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .select(
      '*, from_location:inventory_locations!stock_transfers_from_location_id_fkey(id, name, code), to_location:inventory_locations!stock_transfers_to_location_id_fkey(id, name, code), variant:product_variants(id, sku, size, cup_size, color, product:products(id, name))'
    )
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ transfers: data });
});

router.post('/transfers', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { from_location_id, to_location_id, variant_id, quantity, note } = req.body;
  const qty = Number(quantity);

  if (!from_location_id || !to_location_id || !variant_id || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: 'from_location_id, to_location_id, variant_id and positive quantity are required' });
  }
  if (from_location_id === to_location_id) {
    return res.status(400).json({ error: 'Source and destination locations must be different' });
  }

  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .insert({
      transfer_number: makeDocNumber('TRF'),
      from_location_id,
      to_location_id,
      variant_id,
      quantity: Math.floor(qty),
      status: 'requested',
      note: note || null,
      requested_by: req.user.id,
    })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'create_transfer',
    entityType: 'stock_transfer',
    entityId: data.id,
    details: { transfer_number: data.transfer_number, variant_id, quantity: qty },
  });

  res.status(201).json({ transfer: data });
});

router.post('/transfers/:id/approve', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: trf, error: fetchErr } = await supabaseAdmin
    .from('stock_transfers')
    .select('*')
    .eq('id', req.params.id)
    .single();
  if (fetchErr || !trf) return res.status(404).json({ error: 'Transfer not found' });
  if (trf.status !== 'requested') {
    return res.status(400).json({ error: `Cannot approve transfer in "${trf.status}" status` });
  }

  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .update({ status: 'approved', approved_by: req.user.id, updated_at: new Date().toISOString() })
    .eq('id', trf.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  logAudit({
    actorEmail: req.user.email,
    action: 'approve_transfer',
    entityType: 'stock_transfer',
    entityId: trf.id,
    details: { transfer_number: trf.transfer_number },
  });
  res.json({ transfer: data });
});

router.post('/transfers/:id/dispatch', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: trf, error: fetchErr } = await supabaseAdmin
    .from('stock_transfers')
    .select('*')
    .eq('id', req.params.id)
    .single();
  if (fetchErr || !trf) return res.status(404).json({ error: 'Transfer not found' });
  if (trf.status !== 'approved' && trf.status !== 'requested') {
    return res.status(400).json({ error: `Cannot dispatch transfer in "${trf.status}" status` });
  }

  // Deduct from sellable ATS during transit so neither location counts in-transit stock as available
  try {
    await adjustStock({
      variantId: trf.variant_id,
      delta: -trf.quantity,
      reason: 'transfer_out',
      note: `Dispatched ${trf.transfer_number} (in transit)`,
      actorId: req.user.id,
      actorEmail: req.user.email,
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
  }

  const fromBal = await ensureLocationBalanceRow(trf.from_location_id, trf.variant_id);
  const toBal = await ensureLocationBalanceRow(trf.to_location_id, trf.variant_id);

  await Promise.all([
    supabaseAdmin
      .from('location_inventory')
      .update({ on_hand: Math.max(0, fromBal.on_hand - trf.quantity), updated_at: new Date().toISOString() })
      .eq('id', fromBal.id),
    supabaseAdmin
      .from('location_inventory')
      .update({ in_transit: toBal.in_transit + trf.quantity, updated_at: new Date().toISOString() })
      .eq('id', toBal.id),
  ]);

  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .update({
      status: 'in_transit',
      approved_by: trf.approved_by || req.user.id,
      dispatched_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', trf.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'dispatch_transfer',
    entityType: 'stock_transfer',
    entityId: trf.id,
    details: { transfer_number: trf.transfer_number, quantity: trf.quantity },
  });

  res.json({ transfer: data });
});

router.post('/transfers/:id/receive', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: trf, error: fetchErr } = await supabaseAdmin
    .from('stock_transfers')
    .select('*')
    .eq('id', req.params.id)
    .single();
  if (fetchErr || !trf) return res.status(404).json({ error: 'Transfer not found' });
  if (trf.status !== 'in_transit') {
    return res.status(400).json({ error: `Cannot receive transfer in "${trf.status}" status` });
  }

  try {
    await adjustStock({
      variantId: trf.variant_id,
      delta: trf.quantity,
      reason: 'transfer_in',
      note: `Received ${trf.transfer_number} at destination`,
      actorId: req.user.id,
      actorEmail: req.user.email,
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
  }

  const toBal = await ensureLocationBalanceRow(trf.to_location_id, trf.variant_id);
  await supabaseAdmin
    .from('location_inventory')
    .update({
      in_transit: Math.max(0, toBal.in_transit - trf.quantity),
      on_hand: toBal.on_hand + trf.quantity,
      updated_at: new Date().toISOString(),
    })
    .eq('id', toBal.id);

  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .update({
      status: 'received',
      received_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', trf.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'receive_transfer',
    entityType: 'stock_transfer',
    entityId: trf.id,
    details: { transfer_number: trf.transfer_number, quantity: trf.quantity },
  });

  res.json({ transfer: data });
});

router.post('/transfers/:id/cancel', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: trf } = await supabaseAdmin.from('stock_transfers').select('*').eq('id', req.params.id).maybeSingle();
  if (!trf) return res.status(404).json({ error: 'Transfer not found' });
  if (!['requested', 'approved'].includes(trf.status)) {
    return res.status(400).json({ error: `Cannot cancel transfer in "${trf.status}" status` });
  }

  const { data, error } = await supabaseAdmin
    .from('stock_transfers')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', trf.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ transfer: data });
});

// ─── Suppliers ──────────────────────────────────────────────────────────

router.get('/suppliers', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin.from('suppliers').select('*').order('name');
  if (error) return res.status(500).json({ error: error.message });
  res.json({ suppliers: data });
});

router.post('/suppliers', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, contact_name, email, phone, address, lead_time_days, payment_terms, notes, is_active } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Supplier name is required' });

  const { data, error } = await supabaseAdmin
    .from('suppliers')
    .insert({
      name: name.trim(),
      code: code ? String(code).trim().toUpperCase() : null,
      contact_name: contact_name || null,
      email: email || null,
      phone: phone || null,
      address: address || null,
      lead_time_days: Number(lead_time_days) > 0 ? Math.floor(Number(lead_time_days)) : 7,
      payment_terms: payment_terms || null,
      notes: notes || null,
      is_active: is_active !== false,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Supplier code already exists' });
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'create',
    entityType: 'supplier',
    entityId: data.id,
    details: { name: data.name, code: data.code },
  });

  res.status(201).json({ supplier: data });
});

router.put('/suppliers/:id', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, contact_name, email, phone, address, lead_time_days, payment_terms, notes, is_active } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (name !== undefined) patch.name = String(name).trim();
  if (code !== undefined) patch.code = code ? String(code).trim().toUpperCase() : null;
  if (contact_name !== undefined) patch.contact_name = contact_name || null;
  if (email !== undefined) patch.email = email || null;
  if (phone !== undefined) patch.phone = phone || null;
  if (address !== undefined) patch.address = address || null;
  if (lead_time_days !== undefined) patch.lead_time_days = Math.max(1, Math.floor(Number(lead_time_days) || 7));
  if (payment_terms !== undefined) patch.payment_terms = payment_terms || null;
  if (notes !== undefined) patch.notes = notes || null;
  if (is_active !== undefined) patch.is_active = Boolean(is_active);

  const { data, error } = await supabaseAdmin.from('suppliers').update(patch).eq('id', req.params.id).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ supplier: data });
});

router.delete('/suppliers/:id', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { error } = await supabaseAdmin.from('suppliers').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

// ─── Purchase Orders ────────────────────────────────────────────────────

router.get('/purchase-orders', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('purchase_orders')
    .select(
      '*, supplier:suppliers(id, name, code), location:inventory_locations(id, name, code), lines:purchase_order_lines(*, variant:product_variants(id, sku, size, cup_size, color, product:products(id, name)))'
    )
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ purchase_orders: data });
});

router.post('/purchase-orders', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { supplier_id, location_id, expected_date, notes, lines } = req.body;
  if (!supplier_id || !location_id || !Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ error: 'supplier_id, location_id, and at least one line item are required' });
  }

  const validLines = lines
    .map((l) => ({
      variant_id: l.variant_id,
      ordered_qty: Math.floor(Number(l.ordered_qty)),
      unit_cost: Number(l.unit_cost) || 0,
    }))
    .filter((l) => l.variant_id && l.ordered_qty > 0);

  if (validLines.length === 0) {
    return res.status(400).json({ error: 'All PO lines must have a variant and positive ordered quantity' });
  }

  const totalCost = validLines.reduce((sum, l) => sum + l.ordered_qty * l.unit_cost, 0);

  const { data: po, error: poErr } = await supabaseAdmin
    .from('purchase_orders')
    .insert({
      po_number: makeDocNumber('PO'),
      supplier_id,
      location_id,
      status: 'draft',
      expected_date: expected_date || null,
      notes: notes || null,
      total_cost: totalCost,
      created_by: req.user.id,
    })
    .select()
    .single();

  if (poErr) return res.status(400).json({ error: poErr.message });

  const { error: lineErr } = await supabaseAdmin
    .from('purchase_order_lines')
    .insert(validLines.map((l) => ({ ...l, purchase_order_id: po.id })));

  if (lineErr) return res.status(400).json({ error: lineErr.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'create_po',
    entityType: 'purchase_order',
    entityId: po.id,
    details: { po_number: po.po_number, line_count: validLines.length, total_cost: totalCost },
  });

  res.status(201).json({ purchase_order: po });
});

router.post('/purchase-orders/:id/approve', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: po, error: fetchErr } = await supabaseAdmin
    .from('purchase_orders')
    .select('*, lines:purchase_order_lines(*)')
    .eq('id', req.params.id)
    .single();
  if (fetchErr || !po) return res.status(404).json({ error: 'Purchase order not found' });
  if (po.status !== 'draft') {
    return res.status(400).json({ error: `Cannot approve PO in "${po.status}" status` });
  }

  // Increment inbound_quantity for each PO line once approved
  for (const line of po.lines || []) {
    const { data: v } = await supabaseAdmin
      .from('product_variants')
      .select('inbound_quantity')
      .eq('id', line.variant_id)
      .single();
    if (v) {
      await supabaseAdmin
        .from('product_variants')
        .update({
          inbound_quantity: (v.inbound_quantity || 0) + line.ordered_qty,
          updated_at: new Date().toISOString(),
        })
        .eq('id', line.variant_id);
    }
  }

  const { data, error } = await supabaseAdmin
    .from('purchase_orders')
    .update({
      status: 'approved',
      approved_by: req.user.id,
      approved_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', po.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'approve_po',
    entityType: 'purchase_order',
    entityId: po.id,
    details: { po_number: po.po_number },
  });

  res.json({ purchase_order: data });
});

router.post('/purchase-orders/:id/send', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: po } = await supabaseAdmin.from('purchase_orders').select('status, po_number').eq('id', req.params.id).maybeSingle();
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (po.status !== 'approved') {
    return res.status(400).json({ error: 'Only approved POs can be marked as sent' });
  }

  const { data, error } = await supabaseAdmin
    .from('purchase_orders')
    .update({ status: 'sent', updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ purchase_order: data });
});

router.post('/purchase-orders/:id/close', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: po } = await supabaseAdmin
    .from('purchase_orders')
    .select('*, lines:purchase_order_lines(*)')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (['draft', 'closed', 'cancelled'].includes(po.status)) {
    return res.status(400).json({ error: `Cannot close PO in "${po.status}" status` });
  }

  // Release any unreceived inbound_quantity if closed short
  for (const line of po.lines || []) {
    const remaining = Math.max(0, line.ordered_qty - (line.received_qty + line.damaged_qty));
    if (remaining > 0) {
      const { data: v } = await supabaseAdmin
        .from('product_variants')
        .select('inbound_quantity')
        .eq('id', line.variant_id)
        .single();
      if (v) {
        await supabaseAdmin
          .from('product_variants')
          .update({
            inbound_quantity: Math.max(0, (v.inbound_quantity || 0) - remaining),
            updated_at: new Date().toISOString(),
          })
          .eq('id', line.variant_id);
      }
    }
  }

  const { data, error } = await supabaseAdmin
    .from('purchase_orders')
    .update({ status: 'closed', updated_at: new Date().toISOString() })
    .eq('id', po.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ purchase_order: data });
});

router.post('/purchase-orders/:id/cancel', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: po } = await supabaseAdmin
    .from('purchase_orders')
    .select('*, lines:purchase_order_lines(*)')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (!['draft', 'approved', 'sent'].includes(po.status)) {
    return res.status(400).json({ error: `Cannot cancel PO in "${po.status}" status` });
  }

  if (po.status === 'approved' || po.status === 'sent') {
    for (const line of po.lines || []) {
      const remaining = Math.max(0, line.ordered_qty - (line.received_qty + line.damaged_qty));
      if (remaining > 0) {
        const { data: v } = await supabaseAdmin
          .from('product_variants')
          .select('inbound_quantity')
          .eq('id', line.variant_id)
          .single();
        if (v) {
          await supabaseAdmin
            .from('product_variants')
            .update({
              inbound_quantity: Math.max(0, (v.inbound_quantity || 0) - remaining),
              updated_at: new Date().toISOString(),
            })
            .eq('id', line.variant_id);
        }
      }
    }
  }

  const { data, error } = await supabaseAdmin
    .from('purchase_orders')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', po.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ purchase_order: data });
});

// ─── Goods Received Notes (GRN) ─────────────────────────────────────────

router.get('/grns', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('goods_receipts')
    .select(
      '*, purchase_order:purchase_orders(id, po_number, supplier:suppliers(id, name)), location:inventory_locations(id, name, code), lines:goods_receipt_lines(*, variant:product_variants(id, sku, size, cup_size, color, product:products(id, name)))'
    )
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ grns: data });
});

router.post('/grns', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { purchase_order_id, supplier_batch, notes, lines } = req.body;
  if (!purchase_order_id || !Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ error: 'purchase_order_id and at least one GRN line are required' });
  }

  const { data: po } = await supabaseAdmin
    .from('purchase_orders')
    .select('id, location_id, status')
    .eq('id', purchase_order_id)
    .maybeSingle();

  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (!['approved', 'sent', 'partially_received'].includes(po.status)) {
    return res.status(400).json({ error: `Cannot create GRN for PO in "${po.status}" status` });
  }

  const validLines = lines
    .map((l) => ({
      purchase_order_line_id: l.purchase_order_line_id || null,
      variant_id: l.variant_id,
      received_qty: Math.max(0, Math.floor(Number(l.received_qty) || 0)),
      damaged_qty: Math.max(0, Math.floor(Number(l.damaged_qty) || 0)),
      note: l.note || null,
    }))
    .filter((l) => l.variant_id && (l.received_qty > 0 || l.damaged_qty > 0));

  if (validLines.length === 0) {
    return res.status(400).json({ error: 'Enter at least one received or damaged quantity' });
  }

  const { data: grn, error: grnErr } = await supabaseAdmin
    .from('goods_receipts')
    .insert({
      grn_number: makeDocNumber('GRN'),
      purchase_order_id: po.id,
      location_id: po.location_id,
      status: 'draft',
      supplier_batch: supplier_batch || null,
      notes: notes || null,
      received_by: req.user.id,
    })
    .select()
    .single();

  if (grnErr) return res.status(400).json({ error: grnErr.message });

  const { error: lineErr } = await supabaseAdmin
    .from('goods_receipt_lines')
    .insert(validLines.map((l) => ({ ...l, goods_receipt_id: grn.id })));
  if (lineErr) return res.status(400).json({ error: lineErr.message });

  res.status(201).json({ grn });
});

router.post('/grns/:id/accept', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: grn, error: fetchErr } = await supabaseAdmin
    .from('goods_receipts')
    .select('*, lines:goods_receipt_lines(*), purchase_order:purchase_orders(id, po_number)')
    .eq('id', req.params.id)
    .single();

  if (fetchErr || !grn) return res.status(404).json({ error: 'GRN not found' });
  if (grn.status !== 'draft') {
    return res.status(400).json({ error: `GRN is already "${grn.status}"` });
  }

  for (const line of grn.lines || []) {
    const totalLineQty = (line.received_qty || 0) + (line.damaged_qty || 0);

    // 1. Add sellable received_qty via atomic adjustStock
    if (line.received_qty > 0) {
      await adjustStock({
        variantId: line.variant_id,
        delta: line.received_qty,
        reason: 'grn_receipt',
        note: `GRN ${grn.grn_number} (${grn.purchase_order?.po_number || 'PO'})`,
        actorId: req.user.id,
        actorEmail: req.user.email,
      });

      const locBal = await ensureLocationBalanceRow(grn.location_id, line.variant_id);
      await supabaseAdmin
        .from('location_inventory')
        .update({ on_hand: locBal.on_hand + line.received_qty, updated_at: new Date().toISOString() })
        .eq('id', locBal.id);
    }

    // 2. Record damaged_qty into damaged bucket (on_hand + damaged_quantity, ATS unchanged)
    if (line.damaged_qty > 0) {
      const { data: variant } = await supabaseAdmin
        .from('product_variants')
        .select('stock_quantity, damaged_quantity')
        .eq('id', line.variant_id)
        .single();
      if (variant) {
        const newStock = (variant.stock_quantity || 0) + line.damaged_qty;
        await supabaseAdmin
          .from('product_variants')
          .update({
            stock_quantity: newStock,
            damaged_quantity: (variant.damaged_quantity || 0) + line.damaged_qty,
            updated_at: new Date().toISOString(),
          })
          .eq('id', line.variant_id);

        await supabaseAdmin.from('inventory_adjustments').insert({
          variant_id: line.variant_id,
          change_quantity: line.damaged_qty,
          reason: 'damage',
          bucket: 'damaged',
          reference_type: 'grn',
          reference_id: grn.id,
          balance_after: newStock,
          note: `Damaged on receipt ${grn.grn_number}`,
          created_by: req.user.id,
        });
      }
    }

    // 3. Decrement inbound_quantity
    if (totalLineQty > 0) {
      const { data: v } = await supabaseAdmin
        .from('product_variants')
        .select('inbound_quantity')
        .eq('id', line.variant_id)
        .single();
      if (v) {
        await supabaseAdmin
          .from('product_variants')
          .update({
            inbound_quantity: Math.max(0, (v.inbound_quantity || 0) - totalLineQty),
            updated_at: new Date().toISOString(),
          })
          .eq('id', line.variant_id);
      }
    }

    // 4. Update PO line counts
    if (line.purchase_order_line_id) {
      const { data: poLine } = await supabaseAdmin
        .from('purchase_order_lines')
        .select('received_qty, damaged_qty')
        .eq('id', line.purchase_order_line_id)
        .maybeSingle();
      if (poLine) {
        await supabaseAdmin
          .from('purchase_order_lines')
          .update({
            received_qty: (poLine.received_qty || 0) + (line.received_qty || 0),
            damaged_qty: (poLine.damaged_qty || 0) + (line.damaged_qty || 0),
          })
          .eq('id', line.purchase_order_line_id);
      }
    }
  }

  // Re-evaluate PO status
  const { data: poLines } = await supabaseAdmin
    .from('purchase_order_lines')
    .select('ordered_qty, received_qty, damaged_qty')
    .eq('purchase_order_id', grn.purchase_order_id);

  const allComplete = (poLines || []).every((l) => l.received_qty + l.damaged_qty >= l.ordered_qty);
  await supabaseAdmin
    .from('purchase_orders')
    .update({
      status: allComplete ? 'received' : 'partially_received',
      updated_at: new Date().toISOString(),
    })
    .eq('id', grn.purchase_order_id);

  const { data: accepted, error: updErr } = await supabaseAdmin
    .from('goods_receipts')
    .update({
      status: 'accepted',
      accepted_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', grn.id)
    .select()
    .single();

  if (updErr) return res.status(400).json({ error: updErr.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'accept_grn',
    entityType: 'goods_receipt',
    entityId: grn.id,
    details: { grn_number: grn.grn_number, po_id: grn.purchase_order_id },
  });

  res.json({ grn: accepted });
});

// ─── Cycle Counts ───────────────────────────────────────────────────────

router.get('/cycle-counts', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('cycle_counts')
    .select(
      '*, location:inventory_locations(id, name, code), lines:cycle_count_lines(*, variant:product_variants(id, sku, size, cup_size, color, stock_quantity, product:products(id, name)))'
    )
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ cycle_counts: data });
});

router.post('/cycle-counts', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { location_id, variant_ids, notes } = req.body;
  if (!location_id || !Array.isArray(variant_ids) || variant_ids.length === 0) {
    return res.status(400).json({ error: 'location_id and at least one variant_id are required' });
  }

  const { data: variants, error: varErr } = await supabaseAdmin
    .from('product_variants')
    .select('id, stock_quantity')
    .in('id', variant_ids);
  if (varErr) return res.status(400).json({ error: varErr.message });

  const { data: cc, error: ccErr } = await supabaseAdmin
    .from('cycle_counts')
    .insert({
      count_number: makeDocNumber('CC'),
      location_id,
      status: 'in_progress',
      notes: notes || null,
      created_by: req.user.id,
    })
    .select()
    .single();

  if (ccErr) return res.status(400).json({ error: ccErr.message });

  const lineRows = (variants || []).map((v) => ({
    cycle_count_id: cc.id,
    variant_id: v.id,
    expected_qty: v.stock_quantity || 0,
    counted_qty: v.stock_quantity || 0,
  }));

  const { error: lineErr } = await supabaseAdmin.from('cycle_count_lines').insert(lineRows);
  if (lineErr) return res.status(400).json({ error: lineErr.message });

  res.status(201).json({ cycle_count: cc });
});

router.put('/cycle-counts/:id/lines', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { lines, submit_for_approval } = req.body;
  const { data: cc } = await supabaseAdmin.from('cycle_counts').select('status').eq('id', req.params.id).maybeSingle();
  if (!cc) return res.status(404).json({ error: 'Cycle count not found' });
  if (!['draft', 'in_progress', 'pending_approval'].includes(cc.status)) {
    return res.status(400).json({ error: 'Cycle count is locked' });
  }

  for (const l of lines || []) {
    if (!l.id) continue;
    await supabaseAdmin
      .from('cycle_count_lines')
      .update({
        counted_qty: l.counted_qty === null || l.counted_qty === '' ? null : Math.max(0, Math.floor(Number(l.counted_qty))),
        note: l.note ?? null,
      })
      .eq('id', l.id)
      .eq('cycle_count_id', req.params.id);
  }

  const nextStatus = submit_for_approval ? 'pending_approval' : 'in_progress';
  const { data, error } = await supabaseAdmin
    .from('cycle_counts')
    .update({ status: nextStatus, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ cycle_count: data });
});

router.post('/cycle-counts/:id/approve', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { data: cc, error: fetchErr } = await supabaseAdmin
    .from('cycle_counts')
    .select('*, lines:cycle_count_lines(*)')
    .eq('id', req.params.id)
    .single();

  if (fetchErr || !cc) return res.status(404).json({ error: 'Cycle count not found' });
  if (cc.status === 'approved' || cc.status === 'cancelled') {
    return res.status(400).json({ error: `Cycle count is already "${cc.status}"` });
  }

  for (const line of cc.lines || []) {
    const variance = Number(line.variance ?? 0);
    if (variance !== 0) {
      try {
        await adjustStock({
          variantId: line.variant_id,
          delta: variance,
          reason: 'cycle_count',
          note: `Cycle count ${cc.count_number}${line.note ? ` — ${line.note}` : ''}`,
          actorId: req.user.id,
          actorEmail: req.user.email,
        });
      } catch (err) {
        return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
      }
    }
  }

  const { data, error } = await supabaseAdmin
    .from('cycle_counts')
    .update({
      status: 'approved',
      approved_by: req.user.id,
      approved_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', cc.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'approve_cycle_count',
    entityType: 'cycle_count',
    entityId: cc.id,
    details: { count_number: cc.count_number },
  });

  res.json({ cycle_count: data });
});

router.get('/supplier-scorecard', requireAuth, requirePermission('inventory.view'), async (_req, res) => {
  const [{ data: suppliers, error: sErr }, { data: pos, error: pErr }, { data: poLines, error: lErr }] =
    await Promise.all([
      supabaseAdmin.from('suppliers').select('id, name, code, lead_time_days').order('name'),
      supabaseAdmin.from('purchase_orders').select('id, supplier_id, status, expected_date, created_at, updated_at'),
      supabaseAdmin.from('purchase_order_lines').select('purchase_order_id, received_qty, damaged_qty'),
    ]);

  if (sErr || pErr || lErr) {
    return res.status(500).json({ error: (sErr || pErr || lErr).message });
  }

  const poById = new Map((pos || []).map((po) => [po.id, po]));
  const stats = new Map(
    (suppliers || []).map((s) => [
      s.id,
      {
        supplier_id: s.id,
        name: s.name,
        code: s.code,
        configured_lead_time_days: s.lead_time_days ?? 7,
        total_pos: 0,
        received_pos: 0,
        on_time_pos: 0,
        total_received_units: 0,
        total_damaged_units: 0,
        lead_time_samples: [],
      },
    ])
  );

  for (const po of pos || []) {
    const entry = stats.get(po.supplier_id);
    if (!entry) continue;
    entry.total_pos += 1;
    if (po.status === 'received' || po.status === 'partially_received') {
      entry.received_pos += 1;
      const receivedAt = po.updated_at ? new Date(po.updated_at) : null;
      const expectedAt = po.expected_date ? new Date(po.expected_date) : null;
      if (receivedAt && expectedAt && receivedAt <= expectedAt) {
        entry.on_time_pos += 1;
      }
      if (receivedAt && po.created_at) {
        const days = Math.max(0, (receivedAt.getTime() - new Date(po.created_at).getTime()) / (1000 * 60 * 60 * 24));
        entry.lead_time_samples.push(days);
      }
    }
  }

  for (const line of poLines || []) {
    const po = line.purchase_order_id ? poById.get(line.purchase_order_id) : null;
    if (!po) continue;
    const entry = stats.get(po.supplier_id);
    if (!entry) continue;
    entry.total_received_units += Number(line.received_qty || 0);
    entry.total_damaged_units += Number(line.damaged_qty || 0);
  }

  const scorecard = Array.from(stats.values()).map((s) => ({
    supplier_id: s.supplier_id,
    name: s.name,
    code: s.code,
    total_pos: s.total_pos,
    received_pos: s.received_pos,
    on_time_rate: s.received_pos > 0 ? Math.round((s.on_time_pos / s.received_pos) * 100) : null,
    damaged_rate:
      s.total_received_units > 0 ? Math.round((s.total_damaged_units / s.total_received_units) * 1000) / 10 : 0,
    avg_lead_time_days:
      s.lead_time_samples.length > 0
        ? Math.round((s.lead_time_samples.reduce((a, b) => a + b, 0) / s.lead_time_samples.length) * 10) / 10
        : s.configured_lead_time_days,
  }));

  res.json({ scorecard });
});

export default router;
