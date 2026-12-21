import { Router } from 'express';
import { query, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { adjustStock, requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const LOCATION_UPDATE_COLUMNS = new Set([
  'name',
  'code',
  'address',
  'city',
  'state',
  'pincode',
  'is_default',
  'is_active',
  'updated_at',
]);

const SUPPLIER_UPDATE_COLUMNS = new Set([
  'name',
  'code',
  'contact_name',
  'email',
  'phone',
  'address',
  'lead_time_days',
  'payment_terms',
  'notes',
  'is_active',
  'updated_at',
]);

function makeDocNumber(prefix) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${ymd}-${rand}`;
}

function buildAllowlistedUpdate(table, allowedColumns, patch, id) {
  const keys = Object.keys(patch).filter((k) => allowedColumns.has(k));
  const sets = keys.map((k, idx) => `${k} = $${idx + 1}`);
  const values = keys.map((k) => patch[k]);
  values.push(id);
  return {
    text: `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
    values,
  };
}

async function ensureLocationBalanceRow(locationId, variantId) {
  const { rows: existing } = await query(
    `SELECT * FROM location_inventory WHERE location_id = $1 AND variant_id = $2 LIMIT 1`,
    [locationId, variantId]
  );

  if (existing[0]) return existing[0];

  const { rows: created } = await query(
    `INSERT INTO location_inventory (location_id, variant_id, on_hand, reserved, in_transit, damaged, quarantined)
     VALUES ($1, $2, 0, 0, 0, 0, 0)
     ON CONFLICT (location_id, variant_id) DO UPDATE SET location_id = EXCLUDED.location_id
     RETURNING *`,
    [locationId, variantId]
  );
  return created[0];
}

// ─── Locations ──────────────────────────────────────────────────────────

router.get('/locations', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  try {
    const [{ rows: locations }, { rows: balances }] = await Promise.all([
      query('SELECT * FROM inventory_locations ORDER BY is_default DESC, name ASC'),
      query('SELECT location_id, on_hand, reserved, in_transit, damaged, quarantined FROM location_inventory'),
    ]);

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
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/locations', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, address, city, state, pincode, is_default, is_active } = req.body;
  if (!name?.trim() || !code?.trim()) {
    return res.status(400).json({ error: 'Location name and code are required' });
  }

  let data;
  try {
    data = await withTransaction(async (client) => {
      if (is_default) {
        await client.query('UPDATE inventory_locations SET is_default = false WHERE is_default = true');
      }

      const { rows } = await client.query(
        `INSERT INTO inventory_locations (name, code, address, city, state, pincode, is_default, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          name.trim(),
          code.trim().toUpperCase(),
          address || null,
          city || null,
          state || null,
          pincode || null,
          Boolean(is_default),
          is_active !== false,
        ]
      );
      return rows[0];
    });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Location code already exists' });
    return res.status(400).json({ error: err.message });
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
  if (is_default !== undefined) patch.is_default = Boolean(is_default);

  try {
    const data = await withTransaction(async (client) => {
      if (patch.is_default) {
        await client.query('UPDATE inventory_locations SET is_default = false WHERE id <> $1', [req.params.id]);
      }
      const { text, values } = buildAllowlistedUpdate('inventory_locations', LOCATION_UPDATE_COLUMNS, patch, req.params.id);
      const { rows } = await client.query(text, values);
      return rows[0];
    });

    if (!data) return res.status(400).json({ error: 'Location not found' });
    res.json({ location: data });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Stock Transfers (request -> approve -> dispatch [in_transit] -> receive) ─

router.get('/transfers', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT
         st.*,
         CASE WHEN fl.id IS NOT NULL
           THEN json_build_object('id', fl.id, 'name', fl.name, 'code', fl.code)
           ELSE NULL
         END AS from_location,
         CASE WHEN tl.id IS NOT NULL
           THEN json_build_object('id', tl.id, 'name', tl.name, 'code', tl.code)
           ELSE NULL
         END AS to_location,
         CASE WHEN pv.id IS NOT NULL
           THEN json_build_object(
             'id', pv.id,
             'sku', pv.sku,
             'size', pv.size,
             'cup_size', pv.cup_size,
             'color', pv.color,
             'product', CASE WHEN p.id IS NOT NULL
               THEN json_build_object('id', p.id, 'name', p.name)
               ELSE NULL
             END
           )
           ELSE NULL
         END AS variant
       FROM stock_transfers st
       LEFT JOIN inventory_locations fl ON fl.id = st.from_location_id
       LEFT JOIN inventory_locations tl ON tl.id = st.to_location_id
       LEFT JOIN product_variants pv ON pv.id = st.variant_id
       LEFT JOIN products p ON p.id = pv.product_id
       ORDER BY st.created_at DESC`
    );

    res.json({ transfers: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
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

  let data;
  try {
    const { rows } = await query(
      `INSERT INTO stock_transfers (transfer_number, from_location_id, to_location_id, variant_id, quantity, status, note, requested_by)
       VALUES ($1, $2, $3, $4, $5, 'requested', $6, $7)
       RETURNING *`,
      [makeDocNumber('TRF'), from_location_id, to_location_id, variant_id, Math.floor(qty), note || null, req.user.id]
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let trf;
  try {
    const { rows } = await query('SELECT * FROM stock_transfers WHERE id = $1 LIMIT 1', [req.params.id]);
    trf = rows[0];
  } catch {
    trf = null;
  }
  if (!trf) return res.status(404).json({ error: 'Transfer not found' });
  if (trf.status !== 'requested') {
    return res.status(400).json({ error: `Cannot approve transfer in "${trf.status}" status` });
  }

  let data;
  try {
    const { rows } = await query(
      `UPDATE stock_transfers
       SET status = 'approved', approved_by = $1, updated_at = $2
       WHERE id = $3
       RETURNING *`,
      [req.user.id, new Date().toISOString(), trf.id]
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let trf;
  try {
    const { rows } = await query('SELECT * FROM stock_transfers WHERE id = $1 LIMIT 1', [req.params.id]);
    trf = rows[0];
  } catch {
    trf = null;
  }
  if (!trf) return res.status(404).json({ error: 'Transfer not found' });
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

  let data;
  try {
    const fromBal = await ensureLocationBalanceRow(trf.from_location_id, trf.variant_id);
    const toBal = await ensureLocationBalanceRow(trf.to_location_id, trf.variant_id);
    const now = new Date().toISOString();

    await Promise.all([
      query('UPDATE location_inventory SET on_hand = $1, updated_at = $2 WHERE id = $3', [
        Math.max(0, fromBal.on_hand - trf.quantity),
        now,
        fromBal.id,
      ]),
      query('UPDATE location_inventory SET in_transit = $1, updated_at = $2 WHERE id = $3', [
        toBal.in_transit + trf.quantity,
        now,
        toBal.id,
      ]),
    ]);

    const { rows } = await query(
      `UPDATE stock_transfers
       SET status = 'in_transit', approved_by = $1, dispatched_at = $2, updated_at = $3
       WHERE id = $4
       RETURNING *`,
      [trf.approved_by || req.user.id, now, now, trf.id]
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let trf;
  try {
    const { rows } = await query('SELECT * FROM stock_transfers WHERE id = $1 LIMIT 1', [req.params.id]);
    trf = rows[0];
  } catch {
    trf = null;
  }
  if (!trf) return res.status(404).json({ error: 'Transfer not found' });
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

  let data;
  try {
    const toBal = await ensureLocationBalanceRow(trf.to_location_id, trf.variant_id);
    const now = new Date().toISOString();

    await query(
      'UPDATE location_inventory SET in_transit = $1, on_hand = $2, updated_at = $3 WHERE id = $4',
      [Math.max(0, toBal.in_transit - trf.quantity), toBal.on_hand + trf.quantity, now, toBal.id]
    );

    const { rows } = await query(
      `UPDATE stock_transfers
       SET status = 'received', received_at = $1, updated_at = $2
       WHERE id = $3
       RETURNING *`,
      [now, now, trf.id]
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let trf;
  try {
    const { rows } = await query('SELECT * FROM stock_transfers WHERE id = $1 LIMIT 1', [req.params.id]);
    trf = rows[0];
  } catch {
    trf = null;
  }
  if (!trf) return res.status(404).json({ error: 'Transfer not found' });
  if (!['requested', 'approved'].includes(trf.status)) {
    return res.status(400).json({ error: `Cannot cancel transfer in "${trf.status}" status` });
  }

  try {
    const { rows } = await query(
      `UPDATE stock_transfers
       SET status = 'cancelled', updated_at = $1
       WHERE id = $2
       RETURNING *`,
      [new Date().toISOString(), trf.id]
    );
    res.json({ transfer: rows[0] });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Suppliers ──────────────────────────────────────────────────────────

router.get('/suppliers', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM suppliers ORDER BY name ASC');
    res.json({ suppliers: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/suppliers', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { name, code, contact_name, email, phone, address, lead_time_days, payment_terms, notes, is_active } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Supplier name is required' });

  let data;
  try {
    const { rows } = await query(
      `INSERT INTO suppliers (name, code, contact_name, email, phone, address, lead_time_days, payment_terms, notes, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        name.trim(),
        code ? String(code).trim().toUpperCase() : null,
        contact_name || null,
        email || null,
        phone || null,
        address || null,
        Number(lead_time_days) > 0 ? Math.floor(Number(lead_time_days)) : 7,
        payment_terms || null,
        notes || null,
        is_active !== false,
      ]
    );
    data = rows[0];
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Supplier code already exists' });
    return res.status(400).json({ error: err.message });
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

  try {
    const { text, values } = buildAllowlistedUpdate('suppliers', SUPPLIER_UPDATE_COLUMNS, patch, req.params.id);
    const { rows } = await query(text, values);
    if (!rows[0]) return res.status(400).json({ error: 'Supplier not found' });
    res.json({ supplier: rows[0] });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/suppliers/:id', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  try {
    await query('DELETE FROM suppliers WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Purchase Orders ────────────────────────────────────────────────────

router.get('/purchase-orders', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT
         po.*,
         CASE WHEN s.id IS NOT NULL
           THEN json_build_object('id', s.id, 'name', s.name, 'code', s.code)
           ELSE NULL
         END AS supplier,
         CASE WHEN loc.id IS NOT NULL
           THEN json_build_object('id', loc.id, 'name', loc.name, 'code', loc.code)
           ELSE NULL
         END AS location,
         COALESCE(
           (
             SELECT json_agg(
               to_jsonb(pol.*) || jsonb_build_object(
                 'variant',
                 CASE WHEN pv.id IS NOT NULL
                   THEN jsonb_build_object(
                     'id', pv.id,
                     'sku', pv.sku,
                     'size', pv.size,
                     'cup_size', pv.cup_size,
                     'color', pv.color,
                     'product', CASE WHEN p.id IS NOT NULL
                       THEN jsonb_build_object('id', p.id, 'name', p.name)
                       ELSE NULL
                     END
                   )
                   ELSE NULL
                 END
               )
               ORDER BY pol.created_at ASC
             )
             FROM purchase_order_lines pol
             LEFT JOIN product_variants pv ON pv.id = pol.variant_id
             LEFT JOIN products p ON p.id = pv.product_id
             WHERE pol.purchase_order_id = po.id
           ),
           '[]'::json
         ) AS lines
       FROM purchase_orders po
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN inventory_locations loc ON loc.id = po.location_id
       ORDER BY po.created_at DESC`
    );

    res.json({ purchase_orders: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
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

  let po;
  try {
    po = await withTransaction(async (client) => {
      const { rows: poRows } = await client.query(
        `INSERT INTO purchase_orders (po_number, supplier_id, location_id, status, expected_date, notes, total_cost, created_by)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7)
         RETURNING *`,
        [makeDocNumber('PO'), supplier_id, location_id, expected_date || null, notes || null, totalCost, req.user.id]
      );
      const createdPo = poRows[0];

      const values = [];
      const placeholders = validLines.map((l, idx) => {
        const base = idx * 4;
        values.push(createdPo.id, l.variant_id, l.ordered_qty, l.unit_cost);
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
      });

      await client.query(
        `INSERT INTO purchase_order_lines (purchase_order_id, variant_id, ordered_qty, unit_cost)
         VALUES ${placeholders.join(', ')}`,
        values
      );

      return createdPo;
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let po;
  try {
    const { rows } = await query('SELECT * FROM purchase_orders WHERE id = $1 LIMIT 1', [req.params.id]);
    po = rows[0];
  } catch {
    po = null;
  }
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (po.status !== 'draft') {
    return res.status(400).json({ error: `Cannot approve PO in "${po.status}" status` });
  }

  let data;
  try {
    data = await withTransaction(async (client) => {
      const { rows: poLines } = await client.query(
        'SELECT * FROM purchase_order_lines WHERE purchase_order_id = $1',
        [po.id]
      );

      const now = new Date().toISOString();
      // Increment inbound_quantity for each PO line once approved
      for (const line of poLines) {
        await client.query(
          `UPDATE product_variants
           SET inbound_quantity = COALESCE(inbound_quantity, 0) + $1, updated_at = $2
           WHERE id = $3`,
          [line.ordered_qty, now, line.variant_id]
        );
      }

      const { rows } = await client.query(
        `UPDATE purchase_orders
         SET status = 'approved', approved_by = $1, approved_at = $2, updated_at = $3
         WHERE id = $4
         RETURNING *`,
        [req.user.id, now, now, po.id]
      );
      return rows[0];
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  let po;
  try {
    const { rows } = await query('SELECT status, po_number FROM purchase_orders WHERE id = $1 LIMIT 1', [
      req.params.id,
    ]);
    po = rows[0];
  } catch {
    po = null;
  }
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (po.status !== 'approved') {
    return res.status(400).json({ error: 'Only approved POs can be marked as sent' });
  }

  try {
    const { rows } = await query(
      `UPDATE purchase_orders
       SET status = 'sent', updated_at = $1
       WHERE id = $2
       RETURNING *`,
      [new Date().toISOString(), req.params.id]
    );
    res.json({ purchase_order: rows[0] });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/purchase-orders/:id/close', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  let po;
  try {
    const { rows } = await query('SELECT * FROM purchase_orders WHERE id = $1 LIMIT 1', [req.params.id]);
    po = rows[0];
  } catch {
    po = null;
  }
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (['draft', 'closed', 'cancelled'].includes(po.status)) {
    return res.status(400).json({ error: `Cannot close PO in "${po.status}" status` });
  }

  try {
    const data = await withTransaction(async (client) => {
      const { rows: poLines } = await client.query(
        'SELECT * FROM purchase_order_lines WHERE purchase_order_id = $1',
        [po.id]
      );
      const now = new Date().toISOString();

      // Release any unreceived inbound_quantity if closed short
      for (const line of poLines) {
        const remaining = Math.max(0, line.ordered_qty - (line.received_qty + line.damaged_qty));
        if (remaining > 0) {
          await client.query(
            `UPDATE product_variants
             SET inbound_quantity = GREATEST(0, COALESCE(inbound_quantity, 0) - $1), updated_at = $2
             WHERE id = $3`,
            [remaining, now, line.variant_id]
          );
        }
      }

      const { rows } = await client.query(
        `UPDATE purchase_orders
         SET status = 'closed', updated_at = $1
         WHERE id = $2
         RETURNING *`,
        [now, po.id]
      );
      return rows[0];
    });

    res.json({ purchase_order: data });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/purchase-orders/:id/cancel', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  let po;
  try {
    const { rows } = await query('SELECT * FROM purchase_orders WHERE id = $1 LIMIT 1', [req.params.id]);
    po = rows[0];
  } catch {
    po = null;
  }
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  if (!['draft', 'approved', 'sent'].includes(po.status)) {
    return res.status(400).json({ error: `Cannot cancel PO in "${po.status}" status` });
  }

  try {
    const data = await withTransaction(async (client) => {
      const now = new Date().toISOString();

      if (po.status === 'approved' || po.status === 'sent') {
        const { rows: poLines } = await client.query(
          'SELECT * FROM purchase_order_lines WHERE purchase_order_id = $1',
          [po.id]
        );
        for (const line of poLines) {
          const remaining = Math.max(0, line.ordered_qty - (line.received_qty + line.damaged_qty));
          if (remaining > 0) {
            await client.query(
              `UPDATE product_variants
               SET inbound_quantity = GREATEST(0, COALESCE(inbound_quantity, 0) - $1), updated_at = $2
               WHERE id = $3`,
              [remaining, now, line.variant_id]
            );
          }
        }
      }

      const { rows } = await client.query(
        `UPDATE purchase_orders
         SET status = 'cancelled', updated_at = $1
         WHERE id = $2
         RETURNING *`,
        [now, po.id]
      );
      return rows[0];
    });

    res.json({ purchase_order: data });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Goods Received Notes (GRN) ─────────────────────────────────────────

router.get('/grns', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT
         gr.*,
         CASE WHEN po.id IS NOT NULL
           THEN json_build_object(
             'id', po.id,
             'po_number', po.po_number,
             'supplier', CASE WHEN s.id IS NOT NULL
               THEN json_build_object('id', s.id, 'name', s.name)
               ELSE NULL
             END
           )
           ELSE NULL
         END AS purchase_order,
         CASE WHEN loc.id IS NOT NULL
           THEN json_build_object('id', loc.id, 'name', loc.name, 'code', loc.code)
           ELSE NULL
         END AS location,
         COALESCE(
           (
             SELECT json_agg(
               to_jsonb(grl.*) || jsonb_build_object(
                 'variant',
                 CASE WHEN pv.id IS NOT NULL
                   THEN jsonb_build_object(
                     'id', pv.id,
                     'sku', pv.sku,
                     'size', pv.size,
                     'cup_size', pv.cup_size,
                     'color', pv.color,
                     'product', CASE WHEN p.id IS NOT NULL
                       THEN jsonb_build_object('id', p.id, 'name', p.name)
                       ELSE NULL
                     END
                   )
                   ELSE NULL
                 END
               )
               ORDER BY grl.created_at ASC
             )
             FROM goods_receipt_lines grl
             LEFT JOIN product_variants pv ON pv.id = grl.variant_id
             LEFT JOIN products p ON p.id = pv.product_id
             WHERE grl.goods_receipt_id = gr.id
           ),
           '[]'::json
         ) AS lines
       FROM goods_receipts gr
       LEFT JOIN purchase_orders po ON po.id = gr.purchase_order_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN inventory_locations loc ON loc.id = gr.location_id
       ORDER BY gr.created_at DESC`
    );

    res.json({ grns: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/grns', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { purchase_order_id, supplier_batch, notes, lines } = req.body;
  if (!purchase_order_id || !Array.isArray(lines) || lines.length === 0) {
    return res.status(400).json({ error: 'purchase_order_id and at least one GRN line are required' });
  }

  let po;
  try {
    const { rows } = await query('SELECT id, location_id, status FROM purchase_orders WHERE id = $1 LIMIT 1', [
      purchase_order_id,
    ]);
    po = rows[0];
  } catch {
    po = null;
  }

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

  try {
    const grn = await withTransaction(async (client) => {
      const { rows: grnRows } = await client.query(
        `INSERT INTO goods_receipts (grn_number, purchase_order_id, location_id, status, supplier_batch, notes, received_by)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6)
         RETURNING *`,
        [makeDocNumber('GRN'), po.id, po.location_id, supplier_batch || null, notes || null, req.user.id]
      );
      const createdGrn = grnRows[0];

      const values = [];
      const placeholders = validLines.map((l, idx) => {
        const base = idx * 6;
        values.push(createdGrn.id, l.purchase_order_line_id, l.variant_id, l.received_qty, l.damaged_qty, l.note);
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
      });

      await client.query(
        `INSERT INTO goods_receipt_lines (goods_receipt_id, purchase_order_line_id, variant_id, received_qty, damaged_qty, note)
         VALUES ${placeholders.join(', ')}`,
        values
      );

      return createdGrn;
    });

    res.status(201).json({ grn });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/grns/:id/accept', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  let grn;
  try {
    const { rows } = await query(
      `SELECT gr.*, po.po_number AS _po_number
       FROM goods_receipts gr
       LEFT JOIN purchase_orders po ON po.id = gr.purchase_order_id
       WHERE gr.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    grn = rows[0];
  } catch {
    grn = null;
  }

  if (!grn) return res.status(404).json({ error: 'GRN not found' });
  if (grn.status !== 'draft') {
    return res.status(400).json({ error: `GRN is already "${grn.status}"` });
  }

  let accepted;
  try {
    const { rows: grnLines } = await query(
      'SELECT * FROM goods_receipt_lines WHERE goods_receipt_id = $1 ORDER BY created_at ASC',
      [grn.id]
    );

    for (const line of grnLines) {
      const totalLineQty = (line.received_qty || 0) + (line.damaged_qty || 0);
      const now = new Date().toISOString();

      // 1. Add sellable received_qty via atomic adjustStock
      if (line.received_qty > 0) {
        await adjustStock({
          variantId: line.variant_id,
          delta: line.received_qty,
          reason: 'grn_receipt',
          note: `GRN ${grn.grn_number} (${grn._po_number || 'PO'})`,
          actorId: req.user.id,
          actorEmail: req.user.email,
        });

        const locBal = await ensureLocationBalanceRow(grn.location_id, line.variant_id);
        await query('UPDATE location_inventory SET on_hand = $1, updated_at = $2 WHERE id = $3', [
          locBal.on_hand + line.received_qty,
          now,
          locBal.id,
        ]);
      }

      // 2. Record damaged_qty into damaged bucket (on_hand + damaged_quantity, ATS unchanged)
      if (line.damaged_qty > 0) {
        const { rows: variantRows } = await query(
          'SELECT stock_quantity, damaged_quantity FROM product_variants WHERE id = $1 LIMIT 1',
          [line.variant_id]
        );
        const variant = variantRows[0];
        if (variant) {
          const newStock = (variant.stock_quantity || 0) + line.damaged_qty;
          await query(
            `UPDATE product_variants
             SET stock_quantity = $1, damaged_quantity = $2, updated_at = $3
             WHERE id = $4`,
            [newStock, (variant.damaged_quantity || 0) + line.damaged_qty, now, line.variant_id]
          );

          await query(
            `INSERT INTO inventory_adjustments
               (variant_id, change_quantity, reason, bucket, reference_type, reference_id, balance_after, note, created_by)
             VALUES ($1, $2, 'damage', 'damaged', 'grn', $3, $4, $5, $6)`,
            [line.variant_id, line.damaged_qty, grn.id, newStock, `Damaged on receipt ${grn.grn_number}`, req.user.id]
          );
        }
      }

      // 3. Decrement inbound_quantity
      if (totalLineQty > 0) {
        await query(
          `UPDATE product_variants
           SET inbound_quantity = GREATEST(0, COALESCE(inbound_quantity, 0) - $1), updated_at = $2
           WHERE id = $3`,
          [totalLineQty, now, line.variant_id]
        );
      }

      // 4. Update PO line counts
      if (line.purchase_order_line_id) {
        await query(
          `UPDATE purchase_order_lines
           SET received_qty = COALESCE(received_qty, 0) + $1,
               damaged_qty = COALESCE(damaged_qty, 0) + $2
           WHERE id = $3`,
          [line.received_qty || 0, line.damaged_qty || 0, line.purchase_order_line_id]
        );
      }
    }

    // Re-evaluate PO status
    const { rows: poLines } = await query(
      'SELECT ordered_qty, received_qty, damaged_qty FROM purchase_order_lines WHERE purchase_order_id = $1',
      [grn.purchase_order_id]
    );

    const now = new Date().toISOString();
    const allComplete = (poLines || []).every((l) => l.received_qty + l.damaged_qty >= l.ordered_qty);
    await query('UPDATE purchase_orders SET status = $1, updated_at = $2 WHERE id = $3', [
      allComplete ? 'received' : 'partially_received',
      now,
      grn.purchase_order_id,
    ]);

    const { rows: acceptedRows } = await query(
      `UPDATE goods_receipts
       SET status = 'accepted', accepted_at = $1, updated_at = $2
       WHERE id = $3
       RETURNING *`,
      [now, now, grn.id]
    );
    accepted = acceptedRows[0];
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }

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
  try {
    const { rows } = await query(
      `SELECT
         cc.*,
         CASE WHEN loc.id IS NOT NULL
           THEN json_build_object('id', loc.id, 'name', loc.name, 'code', loc.code)
           ELSE NULL
         END AS location,
         COALESCE(
           (
             SELECT json_agg(
               to_jsonb(ccl.*) || jsonb_build_object(
                 'variant',
                 CASE WHEN pv.id IS NOT NULL
                   THEN jsonb_build_object(
                     'id', pv.id,
                     'sku', pv.sku,
                     'size', pv.size,
                     'cup_size', pv.cup_size,
                     'color', pv.color,
                     'stock_quantity', pv.stock_quantity,
                     'product', CASE WHEN p.id IS NOT NULL
                       THEN jsonb_build_object('id', p.id, 'name', p.name)
                       ELSE NULL
                     END
                   )
                   ELSE NULL
                 END
               )
               ORDER BY ccl.created_at ASC
             )
             FROM cycle_count_lines ccl
             LEFT JOIN product_variants pv ON pv.id = ccl.variant_id
             LEFT JOIN products p ON p.id = pv.product_id
             WHERE ccl.cycle_count_id = cc.id
           ),
           '[]'::json
         ) AS lines
       FROM cycle_counts cc
       LEFT JOIN inventory_locations loc ON loc.id = cc.location_id
       ORDER BY cc.created_at DESC`
    );

    res.json({ cycle_counts: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/cycle-counts', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { location_id, variant_ids, notes } = req.body;
  if (!location_id || !Array.isArray(variant_ids) || variant_ids.length === 0) {
    return res.status(400).json({ error: 'location_id and at least one variant_id are required' });
  }

  try {
    const { rows: variants } = await query(
      'SELECT id, stock_quantity FROM product_variants WHERE id = ANY($1::uuid[])',
      [variant_ids]
    );

    const cc = await withTransaction(async (client) => {
      const { rows: ccRows } = await client.query(
        `INSERT INTO cycle_counts (count_number, location_id, status, notes, created_by)
         VALUES ($1, $2, 'in_progress', $3, $4)
         RETURNING *`,
        [makeDocNumber('CC'), location_id, notes || null, req.user.id]
      );
      const createdCc = ccRows[0];

      if (variants.length > 0) {
        const values = [];
        const placeholders = variants.map((v, idx) => {
          const base = idx * 4;
          const qty = v.stock_quantity || 0;
          values.push(createdCc.id, v.id, qty, qty);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
        });

        await client.query(
          `INSERT INTO cycle_count_lines (cycle_count_id, variant_id, expected_qty, counted_qty)
           VALUES ${placeholders.join(', ')}`,
          values
        );
      }

      return createdCc;
    });

    res.status(201).json({ cycle_count: cc });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/cycle-counts/:id/lines', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { lines, submit_for_approval } = req.body;
  let cc;
  try {
    const { rows } = await query('SELECT status FROM cycle_counts WHERE id = $1 LIMIT 1', [req.params.id]);
    cc = rows[0];
  } catch {
    cc = null;
  }
  if (!cc) return res.status(404).json({ error: 'Cycle count not found' });
  if (!['draft', 'in_progress', 'pending_approval'].includes(cc.status)) {
    return res.status(400).json({ error: 'Cycle count is locked' });
  }

  try {
    const data = await withTransaction(async (client) => {
      for (const l of lines || []) {
        if (!l.id) continue;
        const countedQty =
          l.counted_qty === null || l.counted_qty === '' ? null : Math.max(0, Math.floor(Number(l.counted_qty)));
        await client.query(
          `UPDATE cycle_count_lines
           SET counted_qty = $1, note = $2
           WHERE id = $3 AND cycle_count_id = $4`,
          [countedQty, l.note ?? null, l.id, req.params.id]
        );
      }

      const nextStatus = submit_for_approval ? 'pending_approval' : 'in_progress';
      const { rows } = await client.query(
        `UPDATE cycle_counts
         SET status = $1, updated_at = $2
         WHERE id = $3
         RETURNING *`,
        [nextStatus, new Date().toISOString(), req.params.id]
      );
      return rows[0];
    });

    res.json({ cycle_count: data });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/cycle-counts/:id/approve', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  let cc;
  try {
    const { rows } = await query('SELECT * FROM cycle_counts WHERE id = $1 LIMIT 1', [req.params.id]);
    cc = rows[0];
  } catch {
    cc = null;
  }

  if (!cc) return res.status(404).json({ error: 'Cycle count not found' });
  if (cc.status === 'approved' || cc.status === 'cancelled') {
    return res.status(400).json({ error: `Cycle count is already "${cc.status}"` });
  }

  let lines;
  try {
    const { rows } = await query(
      'SELECT * FROM cycle_count_lines WHERE cycle_count_id = $1 ORDER BY created_at ASC',
      [cc.id]
    );
    lines = rows;
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  for (const line of lines || []) {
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

  let data;
  try {
    const now = new Date().toISOString();
    const { rows } = await query(
      `UPDATE cycle_counts
       SET status = 'approved', approved_by = $1, approved_at = $2, updated_at = $3
       WHERE id = $4
       RETURNING *`,
      [req.user.id, now, now, cc.id]
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
  try {
    const [{ rows: suppliers }, { rows: pos }, { rows: poLines }] = await Promise.all([
      query('SELECT id, name, code, lead_time_days FROM suppliers ORDER BY name ASC'),
      query('SELECT id, supplier_id, status, expected_date, created_at, updated_at FROM purchase_orders'),
      query('SELECT purchase_order_id, received_qty, damaged_qty FROM purchase_order_lines'),
    ]);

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
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
