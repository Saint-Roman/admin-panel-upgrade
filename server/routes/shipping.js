import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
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

const router = Router();

// ---- Courier config status (never exposes secrets) ----
router.get('/config', requireAuth, (req, res) => {
  res.json(getCourierConfigStatus());
});

// ---- Shipping rate rules (admin-defined: Create / Read / Update / Delete) ----
router.get('/rates', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('shipping_rates')
    .select('*')
    .order('min_order', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ rates: data || [] });
});

router.post('/rates', requireAuth, async (req, res) => {
  const { zone_name, min_order, rate, free_above, active } = req.body;
  const { data, error } = await supabaseAdmin
    .from('shipping_rates')
    .insert({
      zone_name,
      min_order: Number(min_order) || 0,
      rate: Number(rate) || 0,
      free_above: free_above != null && free_above !== '' ? Number(free_above) : null,
      active: active !== undefined ? Boolean(active) : true,
    })
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ rate: data });
});

router.put('/rates/:id', requireAuth, async (req, res) => {
  const { zone_name, min_order, rate, free_above, active } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (zone_name !== undefined) patch.zone_name = zone_name;
  if (min_order !== undefined) patch.min_order = Number(min_order) || 0;
  if (rate !== undefined) patch.rate = Number(rate) || 0;
  if (free_above !== undefined) patch.free_above = free_above != null && free_above !== '' ? Number(free_above) : null;
  if (active !== undefined) patch.active = Boolean(active);

  const { data, error } = await supabaseAdmin
    .from('shipping_rates')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ rate: data });
});

router.delete('/rates/:id', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin.from('shipping_rates').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

// ---- Shipments Queue (orders joined with active shipments) ----
const SHIPPABLE_STATUSES = ['confirmed', 'processing', 'packed', 'ready_to_ship', 'shipped', 'delivered', 'returned'];

router.get('/shipments', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const [{ data: orders, error: ordersErr }, { data: shipmentRows }] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_name, customer_phone, shipping_address, status, payment_method, payment_status, courier, tracking_number, total, created_at')
      .in('status', SHIPPABLE_STATUSES)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('shipments')
      .select('*')
      .eq('is_active', true),
  ]);

  if (ordersErr) return res.status(500).json({ error: ordersErr.message });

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
});

// Manual courier/tracking update (fallback when booking manually outside Shiprocket)
router.put('/shipments/:id', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { courier, tracking_number } = req.body;
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ courier: courier ?? null, tracking_number: tracking_number ?? null, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select('id, order_number, customer_name, status, courier, tracking_number, total, created_at')
    .single();
  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'shipment_manual_update',
    entityType: 'order',
    entityId: req.params.id,
    details: { courier, tracking_number, source: 'manual' },
  });

  res.json({ shipment: data });
});

// Idempotent automated courier booking via Shiprocket (never fabricates fake AWBs when unconfigured)
router.post('/shipments/:orderId/book', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { orderId } = req.params;

  // Idempotency check: return existing active shipment rather than booking a duplicate AWB
  const { data: existing } = await supabaseAdmin
    .from('shipments')
    .select('*')
    .eq('order_id', orderId)
    .eq('is_active', true)
    .maybeSingle();

  if (existing && existing.awb) {
    return res.json({ shipment: existing, idempotent: true, message: 'Active shipment already exists for this order' });
  }

  if (!isCourierConfigured()) {
    return res.status(503).json({
      error: 'Shiprocket credentials are not configured. Set SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD on the server, or enter manual AWB.',
      configured: false,
    });
  }

  const { data: order, error: orderErr } = await supabaseAdmin
    .from('orders')
    .select('*, order_items(product_name, variant_label, sku, quantity, unit_price)')
    .eq('id', orderId)
    .single();

  if (orderErr || !order) return res.status(404).json({ error: 'Order not found' });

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

    const { data: saved, error: saveErr } = await supabaseAdmin
      .from('shipments')
      .insert(shipmentRecord)
      .select()
      .single();

    if (saveErr) return res.status(500).json({ error: saveErr.message });

    await supabaseAdmin
      .from('orders')
      .update({
        courier: saved.courier_name,
        tracking_number: saved.awb,
        status: ['pending', 'confirmed', 'processing', 'packed'].includes(order.status) ? 'ready_to_ship' : order.status,
        updated_at: new Date().toISOString(),
      })
      .eq('id', order.id);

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
  const { data: shipment } = await supabaseAdmin
    .from('shipments')
    .select('*')
    .eq('order_id', orderId)
    .eq('is_active', true)
    .maybeSingle();

  let { data: events } = await supabaseAdmin
    .from('tracking_events')
    .select('*')
    .eq('order_id', orderId)
    .order('event_time', { ascending: false });

  // Optionally sync live tracking from Shiprocket if configured and AWB exists
  if (shipment?.awb && isCourierConfigured() && req.query.sync === 'true') {
    try {
      const live = await trackShipment(shipment.awb);
      if (live.events.length > 0) {
        for (const ev of live.events) {
          await supabaseAdmin.from('tracking_events').insert({
            shipment_id: shipment.id,
            order_id: orderId,
            awb: shipment.awb,
            provider_status: ev.provider_status,
            normalized_status: ev.normalized_status,
            location: ev.location,
            description: ev.description,
            event_time: ev.event_time,
            raw_event: ev.raw_event,
          });
        }
        const refreshed = await supabaseAdmin
          .from('tracking_events')
          .select('*')
          .eq('order_id', orderId)
          .order('event_time', { ascending: false });
        events = refreshed.data || events;
      }
    } catch {
      // Return stored events if live sync fails
    }
  }

  res.json({ shipment: shipment || null, events: events || [], configured: isCourierConfigured() });
});

// Cancel active shipment
router.post('/shipments/:orderId/cancel', requireAuth, optionalPermission('orders.edit'), async (req, res) => {
  const { data: shipment } = await supabaseAdmin
    .from('shipments')
    .select('*')
    .eq('order_id', req.params.orderId)
    .eq('is_active', true)
    .maybeSingle();

  if (!shipment) return res.status(404).json({ error: 'No active shipment found for this order' });

  if (isCourierConfigured() && (shipment.awb || shipment.provider_order_id)) {
    try {
      await cancelShipment({ providerOrderId: shipment.provider_order_id, awb: shipment.awb });
    } catch (err) {
      return res.status(err.status || 502).json({ error: err.message });
    }
  }

  const { data: updated, error } = await supabaseAdmin
    .from('shipments')
    .update({ status: 'cancelled', is_active: false, updated_at: new Date().toISOString() })
    .eq('id', shipment.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ shipment: updated });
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
  const { data: webhookRow } = await supabaseAdmin
    .from('courier_webhooks')
    .insert({
      provider: normalized.provider,
      provider_event_id: normalized.provider_event_id,
      awb: normalized.awb,
      event_type: normalized.normalized_status,
      verified: true,
      processed: false,
      payload: req.body || {},
    })
    .select('id')
    .single();

  try {
    let shipment = null;
    if (normalized.awb) {
      const { data } = await supabaseAdmin
        .from('shipments')
        .select('*')
        .eq('awb', normalized.awb)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      shipment = data;
    }

    let order = null;
    if (shipment?.order_id) {
      const { data } = await supabaseAdmin.from('orders').select('*').eq('id', shipment.order_id).maybeSingle();
      order = data;
    } else if (normalized.order_number) {
      const { data } = await supabaseAdmin.from('orders').select('*').eq('order_number', normalized.order_number).maybeSingle();
      order = data;
    }

    if (shipment) {
      await supabaseAdmin
        .from('shipments')
        .update({
          status: normalized.normalized_status,
          courier_name: normalized.courier_name || shipment.courier_name,
          updated_at: new Date().toISOString(),
        })
        .eq('id', shipment.id);

      await supabaseAdmin.from('tracking_events').insert({
        shipment_id: shipment.id,
        order_id: shipment.order_id,
        awb: normalized.awb,
        provider_status: normalized.provider_status,
        normalized_status: normalized.normalized_status,
        location: normalized.location,
        description: normalized.description,
        event_time: normalized.event_time,
        raw_event: req.body || {},
      });
    }

    if (order) {
      const statusMap = {
        in_transit: 'shipped',
        out_for_delivery: 'shipped',
        delivered: 'delivered',
        rto_delivered: 'returned',
      };
      const mappedOrderStatus = statusMap[normalized.normalized_status];
      if (mappedOrderStatus && mappedOrderStatus !== order.status) {
        const orderPatch = {
          status: mappedOrderStatus,
          updated_at: new Date().toISOString(),
        };
        if (mappedOrderStatus === 'shipped' && !order.shipped_at) orderPatch.shipped_at = new Date().toISOString();
        if (mappedOrderStatus === 'delivered' && !order.delivered_at) orderPatch.delivered_at = new Date().toISOString();

        await supabaseAdmin.from('orders').update(orderPatch).eq('id', order.id);

        logAudit({
          actorEmail: 'shiprocket-webhook',
          action: 'status_change',
          entityType: 'order',
          entityId: order.id,
          details: {
            order_number: order.order_number,
            old_status: order.status,
            new_status: mappedOrderStatus,
            awb: normalized.awb,
            source: 'system',
          },
        });
      }

      // Auto-create or increment NDR case on delivery failure
      if (normalized.is_ndr) {
        const { data: openNdr } = await supabaseAdmin
          .from('ndr_cases')
          .select('*')
          .eq('order_id', order.id)
          .in('status', ['open', 'action_sent'])
          .maybeSingle();

        const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        if (openNdr) {
          await supabaseAdmin
            .from('ndr_cases')
            .update({
              attempt_count: Number(openNdr.attempt_count || 1) + 1,
              reason: normalized.ndr_reason,
              reason_detail: normalized.ndr_detail,
              status: 'open',
              deadline,
              updated_at: new Date().toISOString(),
            })
            .eq('id', openNdr.id);
        } else {
          await supabaseAdmin.from('ndr_cases').insert({
            order_id: order.id,
            shipment_id: shipment?.id || null,
            awb: normalized.awb || order.tracking_number,
            courier: normalized.courier_name || order.courier || 'Shiprocket',
            reason: normalized.ndr_reason,
            reason_detail: normalized.ndr_detail,
            attempt_count: 1,
            deadline,
            status: 'open',
          });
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
      await supabaseAdmin
        .from('courier_webhooks')
        .update({ processed: true, processed_at: new Date().toISOString() })
        .eq('id', webhookRow.id);
    }

    res.status(200).json({ received: true, normalized_status: normalized.normalized_status });
  } catch (err) {
    if (webhookRow?.id) {
      await supabaseAdmin
        .from('courier_webhooks')
        .update({ processing_error: err.message })
        .eq('id', webhookRow.id);
    }
    res.status(500).json({ error: err.message });
  }
});

// ---- NDR Workbench ----
router.get('/ndr', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const { status } = req.query;
  let query = supabaseAdmin
    .from('ndr_cases')
    .select('*, order:orders(id, order_number, customer_name, customer_phone, shipping_address, total, payment_method)')
    .order('created_at', { ascending: false });

  if (status && status !== 'all') query = query.eq('status', status);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ cases: data || [] });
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
    updated_address: updated_address || null,
    status: nextStatus,
    assigned_to: req.user.email,
    updated_at: new Date().toISOString(),
  };
  if (nextStatus === 'resolved' || nextStatus === 'rto') {
    patch.resolved_at = new Date().toISOString();
  }

  const { data: ndr, error } = await supabaseAdmin
    .from('ndr_cases')
    .update(patch)
    .eq('id', req.params.id)
    .select('*, order:orders(id, order_number)')
    .single();

  if (error) return res.status(400).json({ error: error.message });

  if (action_taken === 'address_correction' && updated_address && ndr.order_id) {
    await supabaseAdmin
      .from('orders')
      .update({ shipping_address: updated_address, updated_at: new Date().toISOString() })
      .eq('id', ndr.order_id);
  }

  if (action_taken === 'rto' && ndr.shipment_id) {
    await supabaseAdmin
      .from('shipments')
      .update({ status: 'rto_initiated', updated_at: new Date().toISOString() })
      .eq('id', ndr.shipment_id);
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'ndr_action',
    entityType: 'ndr_case',
    entityId: ndr.id,
    details: { order_number: ndr.order?.order_number, action_taken, customer_contact_outcome, status: nextStatus },
  });

  res.json({ case: ndr });
});

// ---- RTO Analytics & Courier Scorecard ----
router.get('/analytics', requireAuth, optionalPermission('orders.view'), async (req, res) => {
  const [{ data: orders }, { data: shipments }, { data: ndrCases }] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('id, status, courier, payment_method, shipping_address, shipped_at, delivered_at, created_at')
      .in('status', ['shipped', 'delivered', 'returned']),
    supabaseAdmin.from('shipments').select('id, order_id, courier_name, status, created_at, updated_at'),
    supabaseAdmin.from('ndr_cases').select('id, status, reason, courier'),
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
});

export default router;
