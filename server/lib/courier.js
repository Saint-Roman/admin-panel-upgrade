import crypto from 'node:crypto';

const SHIPROCKET_BASE = 'https://apiv2.shiprocket.in/v1/external';

let cachedToken = null;
let cachedTokenExpiresAt = 0;

export function isCourierConfigured() {
  return Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD);
}

export function getCourierConfigStatus() {
  return {
    provider: 'shiprocket',
    configured: isCourierConfigured(),
    webhook_configured: Boolean(process.env.SHIPROCKET_WEBHOOK_TOKEN),
    pickup_location: process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary',
  };
}

export function verifyShiprocketWebhookToken(req) {
  const expected = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  if (!expected) return false;
  const provided =
    req.headers['x-api-key'] ||
    req.headers['x-shiprocket-token'] ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : '') ||
    '';
  if (!provided) return false;
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(String(provided), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function getShiprocketToken() {
  if (!isCourierConfigured()) {
    const err = new Error('Shiprocket courier credentials are not configured');
    err.status = 503;
    throw err;
  }
  if (cachedToken && Date.now() < cachedTokenExpiresAt) {
    return cachedToken;
  }

  const res = await fetch(`${SHIPROCKET_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: process.env.SHIPROCKET_EMAIL,
      password: process.env.SHIPROCKET_PASSWORD,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) {
    const err = new Error(body.message || 'Shiprocket authentication failed');
    err.status = res.status || 502;
    throw err;
  }

  cachedToken = body.token;
  // Shiprocket tokens last ~10 days; refresh every 24h to be safe
  cachedTokenExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function shiprocketFetch(path, options = {}) {
  const token = await getShiprocketToken();
  const res = await fetch(`${SHIPROCKET_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.message || body.error || `Shiprocket API error (${res.status})`);
    err.status = res.status;
    err.raw = body;
    throw err;
  }
  return body;
}

// ─── Courier-Neutral Adapter Interface ─────────────────────────────────────

export async function createShipment(order, options = {}) {
  const addr = order.shipping_address || {};
  const nameParts = String(order.customer_name || 'Customer').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Customer';
  const lastName = nameParts.slice(1).join(' ') || '-';

  const payload = {
    order_id: order.order_number,
    order_date: new Date(order.created_at || Date.now()).toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: options.pickup_location || process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary',
    billing_customer_name: firstName,
    billing_last_name: lastName,
    billing_address: addr.address || 'Address on file',
    billing_address_2: addr.landmark || '',
    billing_city: addr.city || 'Mumbai',
    billing_pincode: addr.pincode || '400001',
    billing_state: addr.state || addr.district || 'Maharashtra',
    billing_country: addr.country || 'India',
    billing_email: order.customer_email || 'orders@saintroman.in',
    billing_phone: String(order.customer_phone || '').replace(/\D/g, '').slice(-10) || '9999999999',
    shipping_is_billing: true,
    order_items: (order.order_items || []).map((item, idx) => ({
      name: item.product_name,
      sku: item.sku || `SKU-${idx + 1}`,
      units: Number(item.quantity || 1),
      selling_price: Number(item.unit_price || 0),
    })),
    payment_method: order.payment_method === 'cod' && order.payment_status !== 'paid' ? 'COD' : 'Prepaid',
    sub_total: Number(order.total || order.subtotal || 0),
    length: Number(options.length || 20),
    breadth: Number(options.breadth || 15),
    height: Number(options.height || 5),
    weight: Number(options.weight_kg || 0.5),
  };

  const data = await shiprocketFetch('/orders/create/adhoc', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  return {
    provider: 'shiprocket',
    provider_order_id: data.order_id ? String(data.order_id) : null,
    provider_shipment_id: data.shipment_id ? String(data.shipment_id) : null,
    status: 'created',
    raw_response: data,
  };
}

export async function generateAwbAndLabel(providerShipmentId, courierCompanyId = null) {
  const awbPayload = { shipment_id: providerShipmentId };
  if (courierCompanyId) awbPayload.courier_id = courierCompanyId;

  const awbRes = await shiprocketFetch('/courier/assign/awb', {
    method: 'POST',
    body: JSON.stringify(awbPayload),
  });

  const awbData = awbRes?.response?.data || awbRes || {};
  const awb = awbData.awb_code || null;
  const courierName = awbData.courier_name || null;

  let labelUrl = null;
  try {
    const labelRes = await shiprocketFetch('/courier/generate/label', {
      method: 'POST',
      body: JSON.stringify({ shipment_id: [providerShipmentId] }),
    });
    labelUrl = labelRes?.label_url || null;
  } catch {
    // Label generation can be retried later without failing AWB assignment
  }

  return {
    awb,
    courier_name: courierName,
    label_url: labelUrl,
    raw_response: awbRes,
  };
}

export async function cancelShipment({ providerOrderId, awb }) {
  if (awb) {
    return shiprocketFetch('/orders/cancel/shipment/awbs', {
      method: 'POST',
      body: JSON.stringify({ awbs: [awb] }),
    });
  }
  if (providerOrderId) {
    return shiprocketFetch('/orders/cancel', {
      method: 'POST',
      body: JSON.stringify({ ids: [Number(providerOrderId)] }),
    });
  }
  return { cancelled: true };
}

export async function trackShipment(awb) {
  const data = await shiprocketFetch(`/courier/track/awb/${encodeURIComponent(awb)}`, {
    method: 'GET',
  });
  const trackData = data?.tracking_data || {};
  const activities = Array.isArray(trackData.shipment_track_activities)
    ? trackData.shipment_track_activities
    : [];

  return {
    awb,
    current_status: normalizeStatusString(trackData.shipment_status_str || trackData.current_status || ''),
    events: activities.map((act) => ({
      provider_status: act.activity || act['sr-status-label'] || 'Update',
      normalized_status: normalizeStatusString(act['sr-status-label'] || act.activity || ''),
      location: act.location || null,
      description: act.activity || null,
      event_time: act.date ? new Date(act.date).toISOString() : new Date().toISOString(),
      raw_event: act,
    })),
    raw_response: data,
  };
}

export function normalizeStatusString(raw) {
  const text = String(raw || '').toLowerCase();
  if (!text) return 'in_transit';
  if (text.includes('rto delivered') || text.includes('rto_delivered')) return 'rto_delivered';
  if (text.includes('rto')) return 'rto_initiated';
  if (text.includes('ndr') || text.includes('undelivered') || text.includes('delivery failed') || text.includes('not delivered')) return 'ndr';
  if (text.includes('delivered')) return 'delivered';
  if (text.includes('out for delivery') || text.includes('ofd')) return 'out_for_delivery';
  if (text.includes('cancel')) return 'cancelled';
  if (text.includes('pickup') || text.includes('manifest')) return 'pickup_scheduled';
  if (text.includes('transit') || text.includes('shipped') || text.includes('dispatched')) return 'in_transit';
  if (text.includes('lost') || text.includes('damaged') || text.includes('exception')) return 'exception';
  return 'in_transit';
}

export function normalizeNdrReason(raw) {
  const text = String(raw || '').toLowerCase();
  if (text.includes('address') || text.includes('pincode') || text.includes('incomplete')) return 'address_issue';
  if (text.includes('phone') || text.includes('unreachable') || text.includes('switched off') || text.includes('no answer')) return 'phone_unreachable';
  if (text.includes('refus') || text.includes('reject') || text.includes('cancel')) return 'refused';
  if (text.includes('cod') || text.includes('cash') || text.includes('payment')) return 'cod_issue';
  if (text.includes('unavailable') || text.includes('not available') || text.includes('door closed')) return 'customer_unavailable';
  return 'other';
}

export function normalizeWebhookEvent(payload = {}) {
  const awb = payload.awb || payload.awb_code || null;
  const orderNumber = payload.order_id || payload.channel_order_id || null;
  const providerStatus = payload.current_status || payload.shipment_status || payload.status || '';
  const normalizedStatus = normalizeStatusString(providerStatus);
  const scans = Array.isArray(payload.scans) ? payload.scans : [];
  const latestScan = scans[0] || {};

  return {
    provider: 'shiprocket',
    provider_event_id: payload.event_id || (awb ? `${awb}-${payload.current_timestamp || Date.now()}` : null),
    awb,
    order_number: orderNumber,
    courier_name: payload.courier_name || null,
    provider_status: String(providerStatus),
    normalized_status: normalizedStatus,
    location: latestScan.location || payload.location || null,
    description: latestScan.activity || payload.etd || String(providerStatus),
    event_time: payload.current_timestamp ? new Date(payload.current_timestamp).toISOString() : new Date().toISOString(),
    is_ndr: normalizedStatus === 'ndr',
    ndr_reason: normalizeNdrReason(latestScan.activity || payload.ndr_reason || providerStatus),
    ndr_detail: latestScan.activity || payload.ndr_reason || String(providerStatus),
  };
}
