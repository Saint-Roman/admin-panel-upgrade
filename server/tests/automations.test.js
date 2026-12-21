import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Pure unit tests — no real database writes, no real payments, no real WhatsApp/Email sends.
import {
  verifyPaymentSignature,
  verifyWebhookSignature,
} from '../lib/razorpay.js';
import {
  normalizeStatusString,
  normalizeWebhookEvent,
  verifyShiprocketWebhookToken,
} from '../lib/courier.js';
import { mapShipmentStatusToOrderStatus } from '../routes/shipping.js';
import { selectAbandonedCartChannel } from '../lib/abandonedCarts.js';
import {
  evaluateFirstPurchaseWelcome,
  buildTransactionalEmailContent,
} from '../lib/orderNotifications.js';
import { getEmailConfigStatus } from '../lib/email.js';
import {
  isCustomerEligibleForWhatsAppPromo,
  canSendFirstPurchaseWelcome,
} from '../routes/communications.js';

describe('Priority 1 — Orders, Razorpay & Shiprocket Sync', () => {
  const savedEnv = {};

  beforeEach(() => {
    for (const k of ['RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'SHIPROCKET_WEBHOOK_TOKEN']) {
      savedEnv[k] = process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('maps Shiprocket normalized shipment statuses to order statuses', () => {
    assert.equal(mapShipmentStatusToOrderStatus('in_transit'), 'shipped');
    assert.equal(mapShipmentStatusToOrderStatus('out_for_delivery'), 'shipped');
    assert.equal(mapShipmentStatusToOrderStatus('delivered'), 'delivered');
    assert.equal(mapShipmentStatusToOrderStatus('rto_delivered'), 'returned');
    assert.equal(mapShipmentStatusToOrderStatus('pickup_scheduled'), null);
    assert.equal(mapShipmentStatusToOrderStatus('ndr'), null);
  });

  it('normalizes Shiprocket webhook payloads cleanly', () => {
    const ev = normalizeWebhookEvent({
      awb: 'AWB123456',
      order_id: 'SR-TEST-001',
      current_status: 'Delivered',
      courier_name: 'Delhivery',
    });
    assert.equal(ev.awb, 'AWB123456');
    assert.equal(ev.order_number, 'SR-TEST-001');
    assert.equal(ev.normalized_status, 'delivered');
    assert.equal(normalizeStatusString('Out For Delivery'), 'out_for_delivery');
  });

  it('verifies Shiprocket webhook token securely', () => {
    process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-shiprocket-token';
    assert.equal(
      verifyShiprocketWebhookToken({ headers: { 'x-api-key': 'test-shiprocket-token' } }),
      true
    );
    assert.equal(
      verifyShiprocketWebhookToken({ headers: { 'x-api-key': 'wrong-token' } }),
      false
    );
  });

  it('preserves Razorpay payment & webhook HMAC signature verification', () => {
    process.env.RAZORPAY_KEY_SECRET = 'test_key_secret';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret';

    const orderId = 'order_test123';
    const paymentId = 'pay_test456';
    const validPaySig = crypto
      .createHmac('sha256', 'test_key_secret')
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    assert.equal(
      verifyPaymentSignature({
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validPaySig,
      }),
      true
    );
    assert.equal(
      verifyPaymentSignature({
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: '0'.repeat(64),
      }),
      false
    );

    const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
    const validWhSig = crypto
      .createHmac('sha256', 'test_webhook_secret')
      .update(rawBody)
      .digest('hex');

    assert.equal(verifyWebhookSignature(rawBody, validWhSig), true);
    assert.equal(verifyWebhookSignature(rawBody, '0'.repeat(64)), false);
  });
});

describe('Priority 2 — Abandoned Cart Channel Selection, Consent & Email Fallback', () => {
  it('prefers WhatsApp when configured and customer has phone and is not opted out', () => {
    const res = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: 'a@example.com', whatsapp_opted_out: false, email_marketing_consent: true },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.deepEqual(res, { channel: 'whatsapp', reason: null });
  });

  it('falls back to Email when customer opted out of WhatsApp but consented to Email', () => {
    const res = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: 'a@example.com', whatsapp_opted_out: true, email_marketing_consent: true },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.deepEqual(res, { channel: 'email', reason: null });
  });

  it('falls back to Email when WhatsApp is not configured and customer consented to Email', () => {
    const res = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: 'a@example.com', whatsapp_opted_out: false, email_marketing_consent: true },
      whatsappConfigured: false,
      emailConfigured: true,
    });
    assert.deepEqual(res, { channel: 'email', reason: null });
  });

  it('suppresses Email fallback if customer has NOT given email marketing consent', () => {
    const res = selectAbandonedCartChannel({
      customer: { phone: null, email: 'a@example.com', whatsapp_opted_out: false, email_marketing_consent: false },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.deepEqual(res, { channel: null, reason: 'no_email_consent' });
  });

  it('enforces retry limit and falls back to Email if eligible', () => {
    const withEmail = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: 'a@example.com', whatsapp_opted_out: false, email_marketing_consent: true },
      whatsappConfigured: true,
      emailConfigured: true,
      failedWaAttempts: 2,
      retryLimit: 1,
    });
    assert.deepEqual(withEmail, { channel: 'email', reason: null });

    const withoutEmail = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: null, whatsapp_opted_out: false, email_marketing_consent: false },
      whatsappConfigured: true,
      emailConfigured: true,
      failedWaAttempts: 2,
      retryLimit: 1,
    });
    assert.deepEqual(withoutEmail, { channel: null, reason: 'retry_limit_reached' });
  });

  it('enforces frequency cap on both channels', () => {
    const res = selectAbandonedCartChannel({
      customer: { phone: '9876543210', email: 'a@example.com', whatsapp_opted_out: false, email_marketing_consent: true },
      whatsappConfigured: true,
      emailConfigured: true,
      recentWaSent: true,
      recentEmailSent: true,
    });
    assert.deepEqual(res, { channel: null, reason: 'frequency_cap_reached' });
  });
});

describe('Priority 3 — WhatsApp & Email Automations, Consent & Config Status', () => {
  const savedEnv = {};

  beforeEach(() => {
    for (const k of ['EMAIL_PROVIDER', 'BREVO_API_KEY', 'RESEND_API_KEY', 'EMAIL_FROM']) {
      savedEnv[k] = process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('enforces consent, opt-out, and idempotency for first-purchase welcome automation', () => {
    const customer = {
      id: 'c1',
      phone: '9876543210',
      email: 'vip@example.com',
      whatsapp_marketing_consent: true,
      whatsapp_opted_out: false,
      email_marketing_consent: true,
      first_purchase_welcome_sent_at: null,
    };

    // Disabled in comms_settings
    const disabled = evaluateFirstPurchaseWelcome({
      customer,
      eligibleOrderCount: 1,
      settings: { welcome_enabled: false },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.equal(disabled.sendWhatsApp, false);
    assert.equal(disabled.sendEmail, false);
    assert.equal(disabled.reason, 'welcome_disabled');

    // Enabled & first order -> allowed
    const allowed = evaluateFirstPurchaseWelcome({
      customer,
      eligibleOrderCount: 1,
      settings: { welcome_enabled: true, welcome_template: 'saint_roman_welcome' },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.equal(allowed.sendWhatsApp, true);
    assert.equal(allowed.sendEmail, true);
    assert.equal(allowed.templateName, 'saint_roman_welcome');

    // Second order -> blocked
    const secondOrder = evaluateFirstPurchaseWelcome({
      customer,
      eligibleOrderCount: 2,
      settings: { welcome_enabled: true },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.equal(secondOrder.reason, 'not_first_order');

    // Already sent -> blocked (idempotent)
    const alreadySent = evaluateFirstPurchaseWelcome({
      customer: { ...customer, first_purchase_welcome_sent_at: '2026-12-01T00:00:00Z' },
      eligibleOrderCount: 1,
      settings: { welcome_enabled: true },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.equal(alreadySent.reason, 'already_sent');

    // Opted out of WhatsApp -> blocks WhatsApp, still allows consented Email
    const waOptedOut = evaluateFirstPurchaseWelcome({
      customer: { ...customer, whatsapp_opted_out: true },
      eligibleOrderCount: 1,
      settings: { welcome_enabled: true },
      whatsappConfigured: true,
      emailConfigured: true,
    });
    assert.equal(waOptedOut.sendWhatsApp, false);
    assert.equal(waOptedOut.sendEmail, true);

    // Existing communications.js helpers still honor consent/opt-out
    assert.equal(isCustomerEligibleForWhatsAppPromo(customer), true);
    assert.equal(isCustomerEligibleForWhatsAppPromo({ ...customer, whatsapp_opted_out: true }), false);
    assert.equal(
      canSendFirstPurchaseWelcome({ customer, eligibleOrderCount: 1, whatsappConfigured: true }).allowed,
      true
    );
  });

  it('builds transactional email content for all 4 order lifecycle events', () => {
    const order = { order_number: 'SR-TEST-999', customer_name: 'Priya', total: 4500 };

    const confirmed = buildTransactionalEmailContent('order_confirmed', order);
    assert.match(confirmed.subject, /SR-TEST-999/);
    assert.equal(confirmed.templateKey, 'order_confirmed');

    const failed = buildTransactionalEmailContent('payment_failed', order, { reason: 'Insufficient funds' });
    assert.match(failed.text, /Insufficient funds/);

    const shipped = buildTransactionalEmailContent('order_shipped', order, { courier: 'BlueDart', awb: 'BD123' });
    assert.match(shipped.text, /BlueDart/);
    assert.match(shipped.text, /BD123/);

    const delivered = buildTransactionalEmailContent('order_delivered', order, { awb: 'BD123' });
    assert.match(delivered.subject, /Delivered/);
  });

  it('reports accurate email configuration status messages for Brevo, Resend, and unsupported SMTP', () => {
    delete process.env.BREVO_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;

    process.env.EMAIL_PROVIDER = 'brevo';
    const brevoUnconf = getEmailConfigStatus();
    assert.equal(brevoUnconf.configured, false);
    assert.equal(brevoUnconf.status, 'not_configured');
    assert.match(brevoUnconf.message, /BREVO_API_KEY/);

    process.env.EMAIL_PROVIDER = 'resend';
    const resendUnconf = getEmailConfigStatus();
    assert.equal(resendUnconf.configured, false);
    assert.match(resendUnconf.message, /RESEND_API_KEY/);

    process.env.EMAIL_PROVIDER = 'smtp';
    const smtpStatus = getEmailConfigStatus();
    assert.equal(smtpStatus.configured, false);
    assert.equal(smtpStatus.status, 'unsupported_provider');
    assert.match(smtpStatus.message, /not supported without an SMTP client/i);
  });
});

describe('PostgreSQL Enum Compatibility — Shipping Queries', () => {
  it('casts orders.status enum to text when comparing against ANY($1::text[]) in shipping routes', async () => {
    const { readFileSync } = await import('node:fs');
    const shippingSrc = readFileSync(new URL('../routes/shipping.js', import.meta.url), 'utf8');
    // Ensure orders queries never compare raw enum `status = ANY($1::text[])`
    assert.doesNotMatch(
      shippingSrc,
      /FROM\s+orders[\s\S]{0,120}WHERE\s+status\s*=\s*ANY\(\$\d+::text\[\]\)/i
    );
    // Ensure both /shipments and /analytics cast status::text
    const castMatches = shippingSrc.match(/FROM\s+orders[\s\S]{0,120}WHERE\s+status::text\s*=\s*ANY\(\$\d+::text\[\]\)/gi) || [];
    assert.equal(castMatches.length, 2);
  });
});

describe('Auth Session Heartbeat — Transient AWS RDS Resilience', () => {
  function makeMockRes() {
    const out = { statusCode: 200, body: null };
    return {
      out,
      status(code) {
        out.statusCode = code;
        return this;
      },
      json(payload) {
        out.body = payload;
        return this;
      },
    };
  }

  it('returns 503 DB_UNAVAILABLE without crashing when heartbeat UPDATE hits a transient DB timeout', async () => {
    const { handleSessionHeartbeat } = await import('../routes/auth.js');
    const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
    let callNum = 0;
    const mockQuery = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          rows: [{ id: 'sess-1', profile_id: 'user-1', status: 'active', login_at: new Date().toISOString(), expires_at: futureIso }],
        };
      }
      throw new Error('timeout exceeded when trying to connect');
    };

    const req = {
      body: { session_id: 'sess-1' },
      user: { id: 'user-1', email: 'admin@example.com', role: 'admin' },
      headers: {},
      ip: '127.0.0.1',
    };
    const res = makeMockRes();

    await handleSessionHeartbeat(req, res, { dbQuery: mockQuery, auditLogger: async () => {} });
    assert.equal(res.out.statusCode, 503);
    assert.equal(res.out.body?.code, 'DB_UNAVAILABLE');
    assert.equal(res.out.body?.retryable, true);
  });

  it('still returns 401 SESSION_EXPIRED even if persisting expired status fails transiently', async () => {
    const { handleSessionHeartbeat } = await import('../routes/auth.js');
    const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();
    let callNum = 0;
    const mockQuery = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          rows: [{ id: 'sess-2', profile_id: 'user-1', status: 'active', login_at: pastIso, expires_at: pastIso }],
        };
      }
      throw new Error('Connection terminated due to connection timeout');
    };

    const req = {
      body: { session_id: 'sess-2' },
      user: { id: 'user-1', email: 'admin@example.com', role: 'admin' },
      headers: {},
      ip: '127.0.0.1',
    };
    const res = makeMockRes();

    await handleSessionHeartbeat(req, res, { dbQuery: mockQuery, auditLogger: async () => {} });
    assert.equal(res.out.statusCode, 401);
    assert.equal(res.out.body?.code, 'SESSION_EXPIRED');
  });
});
