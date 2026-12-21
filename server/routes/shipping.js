import { Router } from 'express';
import { query, withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { safeEmitAdminAlert, optionalPermission } from '../lib/razorpay.js';
import {
  isCourierConfigured,
  getCourierConfigStatus,
  verifyShiprocketWebhookToken,
  createShipment,
  generateAwbAndLabel,
  cancelShipment,
  trackShipment,
  normalizeWebhookEvent,
} from '../lib/courier.js';
import { sendTransactionalOrderNotification } from '../lib/orderNotifications.js';

const router = Router();

const SHIPMENT_TO_ORDER_STATUS = {
  in_transit: 'shipped',
  out_for_delivery: 'shipped',
  delivered: 'delivered',
  rto_delivered: 'returned',
};

export function mapShipmentStatusToOrderStatus(normalizedStatus) {
  return SHIPMENT_TO_ORDER_STATUS[normalizedStatus] || null;
}

async function propagateTrackingStatusToOrder({ order, shipment, normalizedStatus, awb, courierName, actorEmail, source = 'system' }) {
  if (!order || !normalizedStatus) return { updated: false, orderStatus: order?.status || null };

  const mappedOrderStatus = mapShipmentStatusToOrderStatus(normalizedStatus);
  if (!mappedOrderStatus || mappedOrderStatus === order.status) {
    return { updated: false, orderStatus: order.status };
  }

  const nowIso = new Date().toISOString();
  const orderPatch = {
    status: mappedOrderStatus,
    updated_at: nowIso,
  };
  if (mappedOrderStatus === 'shipped' && !order.shipped_at) orderPatch.shipped_at = nowIso;
  if (mappedOrderStatus === 'delivered' && !order.delivered_at) orderPatch.delivered_at = nowIso;

  const { setSql, values, nextIndex } = buildUpdateSet(orderPatch, ORDER_WEBHOOK_PATCH_COLUMNS);
  values.push(order.id);
  await query(`UPDATE orders SET ${setSql} WHERE id = $${nextIndex}`, values);

  logAudit({
    actorEmail: actorEmail || 'shiprocket-sync',
    action: 'status_change',
    entityType: 'order',
    entityId: order.id,
    details: {
      order_number: order.order_number,
      old_status: order.status,
      new_status: mappedOrderStatus,
      awb: awb || shipment?.awb || order.tracking_number || null,
      source,
    },
  });

  if (mappedOrderStatus === 'shipped' || mappedOrderStatus === 'delivered') {
    const eventType = mappedOrderStatus === 'shipped' ? 'order_shipped' : 'order_delivered';
    sendTransactionalOrderNotification({
      eventType,
      order: { ...order, status: mappedOrderStatus },
      meta: {
        awb: awb || shipment?.awb || order.tracking_number || null,
        courier: courierName || shipment?.courier_name || order.courier || null,
      },
    }).catch(() => {});
  }

  return { updated: true, orderStatus: mappedOrderStatus };
}

const RATE_PATCH_COLUMNS = new Set(['zone_name', 'min_order', 'rate', 'free_above', 'active', 'updated_at']);
const ORDER_WEBHOOK_PATCH_COLUMNS = new Set(['status', 'updated_at', 'shipped_at', 'delivered_at']);
const NDR_PATCH_COLUMNS = new Set([
  'action_taken',
  'customer_contact_outcome',
  'updated_address',
  'status',
  'assigned_to',
  'updated_at',
  'resolved_at',
]);

function buildUpdateSet(patch, allowedColumns, startIndex = 1) {
  const clauses = [];
  const values = [];
  let idx = startIndex;
  for (const [col, val] of Object.entries(patch)) {
    if (!allowedColumns.has(col)) continue;
    clauses.push(`${col} = $${idx++}`);
    values.push(val);
  }
  return { setSql: clauses.join(', '), values, nextIndex: idx };
}

function serializeJsonParam(val) {
  if (val === undefined || val === null) return null;
  return typeof val === 'string' ? val : JSON.stringify(val);
}

// ---- Courier config status (never exposes secrets) ----
router.get('/config', requireAuth, (req, res) => {
  res.json(getCourierConfigStatus());
});

// ---- Shipping rate rules (admin-defined: Create / Read / Update / Delete) ----
router.get('/rates', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM shipping_rates ORDER BY min_order ASC');
    res.json({ rates: rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/rates', requireAuth, async (req, res) => {
  const { zone_name, min_order, rate, free_above, active } = req.body;
  try {
    const { rows } = await query(
      `INSERT INTO shipping_rates (zone_name, min_order, rate, free_above, active)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        zone_name,
        Number(min_order) || 0,
        Number(rate) || 0,
        free_above != null && free_above !== '' ? Number(free_above) : null,
        active !== undefined ? Boolean(active) : true,
      ]
    );
    res.status(201).json({ rate: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/rates/:id', requireAuth, async (req, res) => {
  const { zone_name, min_order, rate, free_above, active } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (zone_name !== undefined) patch.zone_name = zone_name;
  if (min_order !== undefined) patch.min_order = Number(min_order) || 0;
  if (rate !== undefined) patch.rate = Number(rate) || 0;
  if (free_above !== undefined) patch.free_above = free_above != null && free_above !== '' ? Number(free_above) : null;
  if (active !== undefined) patch.active = Boolean(active);

  try {
    const { setSql, values, nextIndex } = buildUpdateSet(patch, RATE_PATCH_COLUMNS);
    values.push(req.params.id);
    const { rows } = await query(
      `UPDATE shipping_rates SET ${setSql} WHERE id = $${nextIndex} RETURNING *`,
      values
    );
    if (!rows[0]) return res.status(400).json({ error: 'Shipping rate not found' });
    res.json({ rate: rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/rates/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM shipping_rates WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- Shipments Queue (orders joined with active shipments) ----
const SHIPPABLE_STATUSES = ['confirmed', 'processing', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'returned'];

router.get('/shipments', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  try {
    const [{ rows: orders }, { rows: shipmentRows }] = await Promise.all([
      query(
        `SELECT id, order_number, customer_name, customer_phone, shipping_address, status,
                payment_method, payment_status, courier, tracking_number, total, created_at
         FROM orders
         WHERE status::text = ANY($1::text[])
         ORDER BY created_at DESC`,
        [SHIPPABLE_STATUSES]
      ),
      query('SELECT * FROM shipments WHERE is_active = true'),
    ]);

    const shipmentByOrder = new Map((shipmentRows || []).map((s) => [s.order_id, s]));
    const shipments = (orders || []).map((o) => {
      const sh = shipmentByOrder.get(o.id) || null;
      return {
        ...o,
        shipment_id: sh?.id || null,
        provider: sh?.provider || null,
        awb: sh?.awb || o.tracking_number || null,
        courier: sh?.courier_name || o.courier || null,
        label_url: sh?.label_url || null,
        shipment_status: sh?.status || null,
      };
    });

    res.json({ shipments, courier_config: getCourierConfigStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual courier/tracking update (fallback when booking manually outside Shiprocket)
router.put('/shipments/:id', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { courier, tracking_number } = req.body;
  try {
    const { rows } = await query(
      `UPDATE orders
       SET courier = $1, tracking_number = $2, updated_at = $3
       WHERE id = $4
       RETURNING id, order_number, customer_name, status, courier, tracking_number, total, created_at`,
      [courier ?? null, tracking_number ?? null, new Date().toISOString(), req.params.id]
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Order not found' });

    logAudit({
      actorEmail: req.user.email,
      action: 'shipment_manual_update',
      entityType: 'order',
      entityId: req.params.id,
      details: { courier, tracking_number, source: 'manual' },
    });

    res.json({ shipment: data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Idempotent automated courier booking via Shiprocket (never fabricates fake AWBs when unconfigured)
router.post('/shipments/:orderId/book', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { orderId } = req.params;

  // Idempotency check: return existing active shipment rather than booking a duplicate AWB
  let existing = null;
  try {
    const { rows } = await query(
      'SELECT * FROM shipments WHERE order_id = $1 AND is_active = true LIMIT 1',
      [orderId]
    );
    existing = rows[0] || null;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  if (existing && existing.awb) {
    return res.json({ shipment: existing, idempotent: true, message: 'Active shipment already exists for this order' });
  }

  if (!isCourierConfigured()) {
    return res.status(503).json({
      error: 'Shiprocket credentials are not configured. Set SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD on the server, or enter manual AWB.',
      configured: false,
    });
  }

  let order = null;
  try {
    const { rows } = await query(
      `SELECT o.*,
         COALESCE(
           (SELECT json_agg(json_build_object(
             'product_name', oi.product_name,
             'variant_label', oi.variant_label,
             'sku', oi.sku,
             'quantity', oi.quantity,
             'unit_price', oi.unit_price
           )) FROM order_items oi WHERE oi.order_id = o.id),
           '[]'::json
         ) AS order_items
       FROM orders o
       WHERE o.id = $1
       LIMIT 1`,
      [orderId]
    );
    order = rows[0] || null;
  } catch {
    return res.status(404).json({ error: 'Order not found' });
  }

  if (!order) return res.status(404).json({ error: 'Order not found' });

  try {
    const created = await createShipment(order, req.body || {});
    let awbResult = { awb: null, courier_name: null, label_url: null, raw_response: null };

    if (created.provider_shipment_id) {
      awbResult = await generateAwbAndLabel(created.provider_shipment_id, req.body?.courier_company_id);
    }

    const shipmentRecord = {
      order_id: order.id,
      provider: created.provider,
      courier_name: awbResult.courier_name || 'Shiprocket',
      provider_order_id: created.provider_order_id,
      provider_shipment_id: created.provider_shipment_id,
      awb: awbResult.awb,
      label_url: awbResult.label_url,
      status: awbResult.awb ? 'pickup_scheduled' : 'created',
      weight_kg: Number(req.body?.weight_kg || 0.5),
      dimensions: req.body?.dimensions || { length: 20, breadth: 15, height: 5 },
      is_active: true,
      raw_response: { create: created.raw_response, awb: awbResult.raw_response },
    };

    let saved;
    try {
      saved = await withTransaction(async (client) => {
        const { rows: savedRows } = await client.query(
          `INSERT INTO shipments (
             order_id, provider, courier_name, provider_order_id, provider_shipment_id,
             awb, label_url, status, weight_kg, dimensions, is_active, raw_response
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            shipmentRecord.order_id,
            shipmentRecord.provider,
            shipmentRecord.courier_name,
            shipmentRecord.provider_order_id,
            shipmentRecord.provider_shipment_id,
            shipmentRecord.awb,
            shipmentRecord.label_url,
            shipmentRecord.status,
            shipmentRecord.weight_kg,
            JSON.stringify(shipmentRecord.dimensions),
            shipmentRecord.is_active,
            JSON.stringify(shipmentRecord.raw_response),
          ]
        );
        const inserted = savedRows[0];

        const nextOrderStatus = ['pending', 'confirmed', 'processing', 'packed'].includes(order.status)
          ? 'ready_to_ship'
          : order.status;

        await client.query(
          `UPDATE orders
           SET courier = $1, tracking_number = $2, status = $3, updated_at = $4
           WHERE id = $5`,
          [inserted.courier_name, inserted.awb, nextOrderStatus, new Date().toISOString(), order.id]
        );

        return inserted;
      });
    } catch (saveErr) {
      return res.status(500).json({ error: saveErr.message });
    }

    logAudit({
      actorEmail: req.user.email,
      action: 'shipment_booked',
      entityType: 'order',
      entityId: order.id,
      details: {
        order_number: order.order_number,
        provider: saved.provider,
        courier: saved.courier_name,
        awb: saved.awb,
        source: 'manual',
      },
    });

    res.status(201).json({ shipment: saved, idempotent: false });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Tracking timeline for an order
router.get('/shipments/:orderId/track', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const { orderId } = req.params;
  try {
    const [{ rows: shipmentRows }, { rows: initialEvents }] = await Promise.all([
      query('SELECT * FROM shipments WHERE order_id = $1 AND is_active = true LIMIT 1', [orderId]),
      query('SELECT * FROM tracking_events WHERE order_id = $1 ORDER BY event_time DESC', [orderId]),
    ]);

    let shipment = shipmentRows[0] || null;
    let events = initialEvents || [];
    let synced = false;
    let orderStatusUpdated = false;
    let currentOrderStatus = null;

    // Optionally sync live tracking from Shiprocket if configured and AWB exists
    if (shipment?.awb && isCourierConfigured() && req.query.sync === 'true') {
      try {
        const live = await trackShipment(shipment.awb);
        synced = true;

        // Build deduplication set from existing events so repeated syncs never duplicate rows
        const existingKeys = new Set(
          events.map((ev) => `${ev.normalized_status || ''}|${ev.provider_status || ''}|${ev.event_time ? new Date(ev.event_time).toISOString() : ''}`)
        );

        if (live.events.length > 0) {
          for (const ev of live.events) {
            const key = `${ev.normalized_status || ''}|${ev.provider_status || ''}|${ev.event_time ? new Date(ev.event_time).toISOString() : ''}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);

            await query(
              `INSERT INTO tracking_events (
                 shipment_id, order_id, awb, provider_status, normalized_status,
                 location, description, event_time, raw_event
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [
                shipment.id,
                orderId,
                shipment.awb,
                ev.provider_status,
                ev.normalized_status,
                ev.location,
                ev.description,
                ev.event_time,
                serializeJsonParam(ev.raw_event),
              ]
            );
          }
          const refreshed = await query(
            'SELECT * FROM tracking_events WHERE order_id = $1 ORDER BY event_time DESC',
            [orderId]
          );
          events = refreshed.rows || events;
        }

        // Update shipment.status and propagate mapped status to orders.status
        const effectiveStatus = live.current_status || live.events[0]?.normalized_status || null;
        if (effectiveStatus && effectiveStatus !== shipment.status) {
          const { rows: updatedShipRows } = await query(
            `UPDATE shipments
             SET status = $1, updated_at = $2
             WHERE id = $3
             RETURNING *`,
            [effectiveStatus, new Date().toISOString(), shipment.id]
          );
          if (updatedShipRows[0]) shipment = updatedShipRows[0];
        }

        if (effectiveStatus) {
          const { rows: orderRows } = await query('SELECT * FROM orders WHERE id = $1 LIMIT 1', [orderId]);
          const order = orderRows[0] || null;
          if (order) {
            const prop = await propagateTrackingStatusToOrder({
              order,
              shipment,
              normalizedStatus: effectiveStatus,
              awb: shipment.awb,
              courierName: shipment.courier_name,
              actorEmail: req.user?.email || 'shiprocket-sync',
              source: 'system',
            });
            orderStatusUpdated = prop.updated;
            currentOrderStatus = prop.orderStatus;
          }
        }
      } catch {
        // Return stored events if live sync fails
      }
    }

    res.json({
      shipment: shipment || null,
      events: events || [],
      configured: isCourierConfigured(),
      synced,
      order_status_updated: orderStatusUpdated,
      order_status: currentOrderStatus,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancel active shipment
router.post('/shipments/:orderId/cancel', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  let shipment = null;
  try {
    const { rows } = await query(
      'SELECT * FROM shipments WHERE order_id = $1 AND is_active = true LIMIT 1',
      [req.params.orderId]
    );
    shipment = rows[0] || null;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  if (!shipment) return res.status(404).json({ error: 'No active shipment found for this order' });

  if (isCourierConfigured() && (shipment.awb || shipment.provider_order_id)) {
    try {
      await cancelShipment({ providerOrderId: shipment.provider_order_id, awb: shipment.awb });
    } catch (err) {
      return res.status(err.status || 502).json({ error: err.message });
    }
  }

  try {
    const { rows } = await query(
      `UPDATE shipments
       SET status = 'cancelled', is_active = false, updated_at = $1
       WHERE id = $2
       RETURNING *`,
      [new Date().toISOString(), shipment.id]
    );
    res.json({ shipment: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Shiprocket Webhook (verifies token, logs raw event, updates order/shipment, auto-creates NDR) ----
router.post('/webhook', async (req, res) => {
  if (!process.env.SHIPROCKET_WEBHOOK_TOKEN) {
    return res.status(503).json({ error: 'Shiprocket webhook token not configured' });
  }
  const verified = verifyShiprocketWebhookToken(req);
  if (!verified) {
    return res.status(401).json({ error: 'Invalid courier webhook token' });
  }

  const normalized = normalizeWebhookEvent(req.body || {});
  let webhookRow = null;
  try {
    const { rows } = await query(
      `INSERT INTO courier_webhooks (
         provider, provider_event_id, awb, event_type, verified, processed, payload
       )
       VALUES ($1, $2, $3, $4, true, false, $5)
       RETURNING id`,
      [
        normalized.provider,
        normalized.provider_event_id,
        normalized.awb,
        normalized.normalized_status,
        JSON.stringify(req.body || {}),
      ]
    );
    webhookRow = rows[0] || null;
  } catch {
    webhookRow = null;
  }

  try {
    let shipment = null;
    if (normalized.awb) {
      const { rows } = await query(
        'SELECT * FROM shipments WHERE awb = $1 ORDER BY created_at DESC LIMIT 1',
        [normalized.awb]
      );
      shipment = rows[0] || null;
    }

    let order = null;
    if (shipment?.order_id) {
      const { rows } = await query('SELECT * FROM orders WHERE id = $1 LIMIT 1', [shipment.order_id]);
      order = rows[0] || null;
    } else if (normalized.order_number) {
      const { rows } = await query('SELECT * FROM orders WHERE order_number = $1 LIMIT 1', [normalized.order_number]);
      order = rows[0] || null;
    }

    if (shipment) {
      await query(
        `UPDATE shipments
         SET status = $1, courier_name = $2, updated_at = $3
         WHERE id = $4`,
        [
          normalized.normalized_status,
          normalized.courier_name || shipment.courier_name,
          new Date().toISOString(),
          shipment.id,
        ]
      );

      await query(
        `INSERT INTO tracking_events (
           shipment_id, order_id, awb, provider_status, normalized_status,
           location, description, event_time, raw_event
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          shipment.id,
          shipment.order_id,
          normalized.awb,
          normalized.provider_status,
          normalized.normalized_status,
          normalized.location,
          normalized.description,
          normalized.event_time,
          JSON.stringify(req.body || {}),
        ]
      );
    }

    if (order) {
      await propagateTrackingStatusToOrder({
        order,
        shipment,
        normalizedStatus: normalized.normalized_status,
        awb: normalized.awb,
        courierName: normalized.courier_name,
        actorEmail: 'shiprocket-webhook',
        source: 'system',
      });

      // Auto-create or increment NDR case on delivery failure
      if (normalized.is_ndr) {
        const { rows: openNdrRows } = await query(
          `SELECT * FROM ndr_cases
           WHERE order_id = $1 AND status = ANY($2::text[])
           LIMIT 1`,
          [order.id, ['open', 'action_sent']]
        );
        const openNdr = openNdrRows[0] || null;

        const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        if (openNdr) {
          await query(
            `UPDATE ndr_cases
             SET attempt_count = $1, reason = $2, reason_detail = $3, status = 'open',
                 deadline = $4, updated_at = $5
             WHERE id = $6`,
            [
              Number(openNdr.attempt_count || 1) + 1,
              normalized.ndr_reason,
              normalized.ndr_detail,
              deadline,
              new Date().toISOString(),
              openNdr.id,
            ]
          );
        } else {
          await query(
            `INSERT INTO ndr_cases (
               order_id, shipment_id, awb, courier, reason, reason_detail,
               attempt_count, deadline, status
             )
             VALUES ($1, $2, $3, $4, $5, $6, 1, $7, 'open')`,
            [
              order.id,
              shipment?.id || null,
              normalized.awb || order.tracking_number,
              normalized.courier_name || order.courier || 'Shiprocket',
              normalized.ndr_reason,
              normalized.ndr_detail,
              deadline,
            ]
          );
        }

        await safeEmitAdminAlert({
          type: 'ndr_exception',
          title: `NDR raised for ${order.order_number}`,
          message: `${normalized.ndr_reason.replace(/_/g, ' ')}: ${normalized.ndr_detail}`,
          entityType: 'order',
          entityId: order.id,
          severity: 'high',
        });
      }
    }

    if (webhookRow?.id) {
      await query(
        'UPDATE courier_webhooks SET processed = true, processed_at = $1 WHERE id = $2',
        [new Date().toISOString(), webhookRow.id]
      );
    }

    res.status(200).json({ received: true, normalized_status: normalized.normalized_status });
  } catch (err) {
    if (webhookRow?.id) {
      await query(
        'UPDATE courier_webhooks SET processing_error = $1 WHERE id = $2',
        [err.message, webhookRow.id]
      ).catch(() => {});
    }
    res.status(500).json({ error: err.message });
  }
});

// ---- NDR Workbench ----
router.get('/ndr', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const { status } = req.query;
  try {
    const params = [];
    let whereSql = '';
    if (status && status !== 'all') {
      params.push(status);
      whereSql = 'WHERE nc.status = $1';
    }

    const { rows } = await query(
      `SELECT nc.*,
         CASE WHEN o.id IS NOT NULL THEN json_build_object(
           'id', o.id,
           'order_number', o.order_number,
           'customer_name', o.customer_name,
           'customer_phone', o.customer_phone,
           'shipping_address', o.shipping_address,
           'total', o.total,
           'payment_method', o.payment_method
         ) ELSE NULL END AS "order"
       FROM ndr_cases nc
       LEFT JOIN orders o ON o.id = nc.order_id
       ${whereSql}
       ORDER BY nc.created_at DESC`,
      params
    );

    res.json({ cases: rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/ndr/:id/action', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { action_taken, customer_contact_outcome, updated_address, status } = req.body;
  const ALLOWED_ACTIONS = ['reattempt', 'address_correction', 'callback', 'hold', 'rto'];
  if (!ALLOWED_ACTIONS.includes(action_taken)) {
    return res.status(400).json({ error: `action_taken must be one of: ${ALLOWED_ACTIONS.join(', ')}` });
  }

  const nextStatus =
    status ||
    (action_taken === 'rto' ? 'rto' : action_taken === 'reattempt' || action_taken === 'address_correction' ? 'action_sent' : 'open');

  const patch = {
    action_taken,
    customer_contact_outcome: customer_contact_outcome || null,
    updated_address: serializeJsonParam(updated_address || null),
    status: nextStatus,
    assigned_to: req.user.email,
    updated_at: new Date().toISOString(),
  };
  if (nextStatus === 'resolved' || nextStatus === 'rto') {
    patch.resolved_at = new Date().toISOString();
  }

  try {
    const { setSql, values, nextIndex } = buildUpdateSet(patch, NDR_PATCH_COLUMNS);
    values.push(req.params.id);

    const { rows } = await query(
      `WITH updated AS (
         UPDATE ndr_cases
         SET ${setSql}
         WHERE id = $${nextIndex}
         RETURNING *
       )
       SELECT u.*,
         CASE WHEN o.id IS NOT NULL THEN json_build_object(
           'id', o.id,
           'order_number', o.order_number
         ) ELSE NULL END AS "order"
       FROM updated u
       LEFT JOIN orders o ON o.id = u.order_id`,
      values
    );

    const ndr = rows[0];
    if (!ndr) return res.status(400).json({ error: 'NDR case not found' });

    if (action_taken === 'address_correction' && updated_address && ndr.order_id) {
      await query(
        'UPDATE orders SET shipping_address = $1, updated_at = $2 WHERE id = $3',
        [serializeJsonParam(updated_address), new Date().toISOString(), ndr.order_id]
      );
    }

    if (action_taken === 'rto' && ndr.shipment_id) {
      await query(
        `UPDATE shipments SET status = 'rto_initiated', updated_at = $1 WHERE id = $2`,
        [new Date().toISOString(), ndr.shipment_id]
      );
    }

    logAudit({
      actorEmail: req.user.email,
      action: 'ndr_action',
      entityType: 'ndr_case',
      entityId: ndr.id,
      details: { order_number: ndr.order?.order_number, action_taken, customer_contact_outcome, status: nextStatus },
    });

    res.json({ case: ndr });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- RTO Analytics & Courier Scorecard ----
router.get('/analytics', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  try {
    const [{ rows: orders }, { rows: shipments }, { rows: ndrCases }] = await Promise.all([
      query(
        `SELECT id, status, courier, payment_method, shipping_address, shipped_at, delivered_at, created_at
         FROM orders
         WHERE status::text = ANY($1::text[])`,
        [['shipped', 'delivered', 'returned']]
      ),
      query('SELECT id, order_id, courier_name, status, created_at, updated_at FROM shipments'),
      query('SELECT id, status, reason, courier FROM ndr_cases'),
    ]);

    const shipmentByOrder = new Map((shipments || []).map((s) => [s.order_id, s]));
    const courierStats = new Map();
    const pincodeRto = new Map();
    const paymentModeStats = {
      cod: { shipped: 0, delivered: 0, rto: 0 },
      prepaid: { shipped: 0, delivered: 0, rto: 0 },
    };

    let totalShipped = 0;
    let totalDelivered = 0;
    let totalRto = 0;

    for (const o of orders || []) {
      const sh = shipmentByOrder.get(o.id);
      const courierName = sh?.courier_name || o.courier || 'Unassigned';
      const isRto = sh?.status === 'rto_initiated' || sh?.status === 'rto_delivered' || o.status === 'returned';
      const isDelivered = o.status === 'delivered' || sh?.status === 'delivered';
      const mode = o.payment_method === 'cod' ? 'cod' : 'prepaid';

      totalShipped += 1;
      if (isDelivered) totalDelivered += 1;
      if (isRto) totalRto += 1;

      paymentModeStats[mode].shipped += 1;
      if (isDelivered) paymentModeStats[mode].delivered += 1;
      if (isRto) paymentModeStats[mode].rto += 1;

      const cs = courierStats.get(courierName) || {
        courier: courierName,
        shipped: 0,
        delivered: 0,
        rto: 0,
        transitHoursSum: 0,
        transitCount: 0,
      };
      cs.shipped += 1;
      if (isDelivered) cs.delivered += 1;
      if (isRto) cs.rto += 1;
      if (o.shipped_at && o.delivered_at) {
        const hrs = (new Date(o.delivered_at).getTime() - new Date(o.shipped_at).getTime()) / 3_600_000;
        if (hrs > 0) {
          cs.transitHoursSum += hrs;
          cs.transitCount += 1;
        }
      }
      courierStats.set(courierName, cs);

      if (isRto) {
        const pin = o.shipping_address?.pincode || 'Unknown';
        pincodeRto.set(pin, (pincodeRto.get(pin) || 0) + 1);
      }
    }

    const totalNdr = (ndrCases || []).length;
    const recoveredNdr = (ndrCases || []).filter((n) => n.status === 'resolved').length;

    const scorecard = [...courierStats.values()].map((c) => ({
      courier: c.courier,
      shipped: c.shipped,
      delivered: c.delivered,
      rto: c.rto,
      delivery_rate: c.shipped > 0 ? Math.round((c.delivered / c.shipped) * 1000) / 10 : 0,
      rto_rate: c.shipped > 0 ? Math.round((c.rto / c.shipped) * 1000) / 10 : 0,
      avg_transit_days: c.transitCount > 0 ? Math.round((c.transitHoursSum / c.transitCount / 24) * 10) / 10 : null,
    }));

    const topRtoPincodes = [...pincodeRto.entries()]
      .map(([pincode, count]) => ({ pincode, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    res.json({
      summary: {
        totalShipped,
        totalDelivered,
        totalRto,
        deliveryRate: totalShipped > 0 ? Math.round((totalDelivered / totalShipped) * 1000) / 10 : 0,
        rtoRate: totalShipped > 0 ? Math.round((totalRto / totalShipped) * 1000) / 10 : 0,
        totalNdr,
        openNdr: (ndrCases || []).filter((n) => n.status === 'open' || n.status === 'action_sent').length,
        ndrRecoveryRate: totalNdr > 0 ? Math.round((recoveredNdr / totalNdr) * 1000) / 10 : 0,
      },
      scorecard,
      paymentModeStats,
      topRtoPincodes,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
