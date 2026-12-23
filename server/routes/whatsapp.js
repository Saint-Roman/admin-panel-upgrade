import { Router } from 'express';
import crypto from 'node:crypto';
import { query } from '../config/db.js';
import * as wa from '../lib/whatsapp.js';
import { STEPS, START_STEP } from '../lib/whatsappFlow.js';

const router = Router();

// Unauthenticated — Meta calls this directly (webhook), same tier as public.js. Signature
// verification below (not requireAuth) is what actually keeps this endpoint honest.

// ─── GET /webhook — Meta's one-time subscription handshake ──────────────
function timingSafeEqualString(a, b) {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function handleWebhookVerification(req, res) {
  const mode = req.query?.['hub.mode'];
  const token = req.query?.['hub.verify_token'];
  const challenge = req.query?.['hub.challenge'];

  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (
    mode === 'subscribe' &&
    expectedToken &&
    typeof token === 'string' &&
    typeof challenge === 'string' &&
    timingSafeEqualString(token, expectedToken)
  ) {
    return res.status(200).type('text/plain').send(challenge);
  }
  return res.sendStatus(403);
}

router.get('/webhook', handleWebhookVerification);

// ─── POST /webhook — inbound messages & delivery statuses ────────────────

export function verifySignature(req) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const header = typeof req.get === 'function'
    ? req.get('x-hub-signature-256')
    : req.headers?.['x-hub-signature-256'];
  if (!secret || typeof header !== 'string' || !header || !req.rawBody) return false;

  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  return timingSafeEqualString(expected, header);
}

export const ALLOWED_DELIVERY_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

const DELIVERY_STATUS_RANK = {
  pending: 0,
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

export function shouldAdvanceDeliveryStatus(currentStatus, nextStatus) {
  const next = String(nextStatus || '').toLowerCase();
  if (!ALLOWED_DELIVERY_STATUSES.has(next)) return false;

  const current = String(currentStatus || '').toLowerCase();
  if (current === next) return false;

  if (next === 'failed') {
    return current !== 'delivered' && current !== 'read';
  }
  if (current === 'failed') {
    return next === 'delivered' || next === 'read';
  }

  const nextRank = DELIVERY_STATUS_RANK[next] ?? -1;
  const currentRank = DELIVERY_STATUS_RANK[current] ?? -1;
  return nextRank > currentRank;
}

export function extractStatusErrorMessage(statusEvent) {
  const first = Array.isArray(statusEvent?.errors) ? statusEvent.errors[0] : null;
  if (!first) return null;

  const parts = [];
  if (first.code != null) parts.push(`[${first.code}]`);
  const headline = first.title || first.message;
  if (headline) parts.push(String(headline));
  const details = first.error_data?.details;
  if (details && String(details) !== String(headline || '')) {
    parts.push(String(details));
  }
  const combined = parts.join(' ').trim();
  return combined ? combined.slice(0, 500) : null;
}

export async function handleDeliveryStatusUpdate(statusEvent, { dbQuery = query } = {}) {
  const providerMessageId = typeof statusEvent?.id === 'string' ? statusEvent.id.trim() : '';
  const nextStatus = String(statusEvent?.status || '').toLowerCase();

  if (!providerMessageId || !ALLOWED_DELIVERY_STATUSES.has(nextStatus)) {
    return { updated: false, reason: 'ignored' };
  }

  const errorMessage = nextStatus === 'failed' ? extractStatusErrorMessage(statusEvent) : null;

  const { rows } = await dbQuery(
    `SELECT id, status, error_message
     FROM whatsapp_message_logs
     WHERE provider_message_id = $1
     LIMIT 1`,
    [providerMessageId]
  );

  const existing = rows?.[0];
  if (!existing) {
    return { updated: false, reason: 'not_found', providerMessageId, status: nextStatus };
  }

  if (!shouldAdvanceDeliveryStatus(existing.status, nextStatus)) {
    return {
      updated: false,
      reason: 'unchanged_or_stale',
      id: existing.id,
      currentStatus: existing.status,
      status: nextStatus,
    };
  }

  await dbQuery(
    `UPDATE whatsapp_message_logs
     SET status = $1,
         error_message = COALESCE($2, error_message)
     WHERE id = $3`,
    [nextStatus, errorMessage, existing.id]
  );

  return {
    updated: true,
    id: existing.id,
    previousStatus: existing.status,
    status: nextStatus,
    errorMessage,
  };
}

// Normalizes an inbound Meta message into the plain string the flow engine matches against —
// the tapped option id for interactive replies, or the raw text body for free-text capture steps.
// Returns null for message types the flow doesn't drive (images, audio, documents, ...).
function extractInput(message) {
  if (message.type === 'interactive') {
    const inter = message.interactive;
    if (inter.type === 'list_reply') return inter.list_reply.id;
    if (inter.type === 'button_reply') return inter.button_reply.id;
    return null;
  }
  if (message.type === 'text') return message.text.body;
  return null;
}

async function getOrCreateConversation(phone) {
  const { rows: existingRows } = await query(
    'SELECT * FROM wa_conversations WHERE phone = $1 LIMIT 1',
    [phone]
  );
  if (existingRows[0]) return { conversation: existingRows[0], isNew: false };

  const { rows: createdRows } = await query(
    `INSERT INTO wa_conversations (phone, current_step)
     VALUES ($1, $2)
     RETURNING *`,
    [phone, START_STEP]
  );
  return { conversation: createdRows[0], isNew: true };
}

async function logMessage(conversationId, direction, messageType, payload) {
  await query(
    `INSERT INTO wa_messages (conversation_id, direction, message_type, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [conversationId, direction, messageType, JSON.stringify(payload)]
  );
}

// Dispatches a step's rendered message shape ({kind, bodyText, headerText?, buttonLabel?, rows?})
// to the matching whatsapp.js sender, and logs the outbound message for the transcript.
async function sendRendered(conversationId, phone, rendered) {
  if (rendered.kind === 'buttons') {
    await wa.sendButtons(phone, rendered.bodyText, rendered.rows.map((r) => ({ id: r.id, title: r.title })));
    await logMessage(conversationId, 'out', 'interactive', rendered);
    return;
  }
  if (rendered.kind === 'list') {
    await wa.sendList(phone, { headerText: rendered.headerText, bodyText: rendered.bodyText, buttonLabel: rendered.buttonLabel || 'Menu', rows: rendered.rows });
    await logMessage(conversationId, 'out', 'interactive', rendered);
    return;
  }
  await wa.sendText(phone, rendered.bodyText);
  await logMessage(conversationId, 'out', 'text', rendered);
}

async function handleInboundMessage(message) {
  const phone = message.from;
  let { conversation, isNew } = await getOrCreateConversation(phone);

  await logMessage(conversation.id, 'in', message.type, message);
  await query(
    'UPDATE wa_conversations SET last_message_at = $1 WHERE id = $2',
    [new Date().toISOString(), conversation.id]
  );

  // A brand-new number, or one whose conversation was previously closed, always restarts fresh at
  // the main menu — whatever they typed to say hello isn't itself a menu selection.
  if (isNew || conversation.status === 'closed') {
    await query(
      `UPDATE wa_conversations
       SET current_step = $1, context = '{}'::jsonb, status = 'active'
       WHERE id = $2`,
      [START_STEP, conversation.id]
    );
    const rendered = await STEPS[START_STEP].render({});
    await sendRendered(conversation.id, phone, rendered);
    return;
  }

  // Handed off to a human via the Support Tickets queue — stop auto-replying, just keep logging
  // so the transcript an agent sees stays current. No automated response.
  if (conversation.status === 'handed_off') {
    return;
  }

  const input = extractInput(message);
  if (input && /^(stop|unsubscribe|optout|opt out)$/i.test(input.trim())) {
    const digits = String(phone).replace(/\D/g, '').slice(-10);
    if (digits.length === 10) {
      await query(
        `UPDATE customers
         SET whatsapp_opted_out = true, whatsapp_marketing_consent = false, consent_updated_at = $1
         WHERE phone ILIKE $2`,
        [new Date().toISOString(), `%${digits}`]
      );
    }
    await sendRendered(conversation.id, phone, {
      kind: 'text',
      bodyText: 'You have been opted out of promotional WhatsApp messages from Saint Roman. Transactional order updates may still be sent if you place an order.',
    });
    return;
  }
  if (input === null) {
    // Unsupported message type mid-flow (image/audio/document) — acknowledge without advancing
    // state; the raw message is still logged above for whoever reads the transcript later.
    await sendRendered(conversation.id, phone, { kind: 'text', bodyText: 'Got it — thanks! Reply with a menu option, or type "menu" to see the options again.' });
    return;
  }

  const step = STEPS[conversation.current_step] || STEPS[START_STEP];
  const context = conversation.context || {};
  const result = await step.onInput(input, context, conversation);

  if (result.reprompt) {
    await sendRendered(conversation.id, phone, { kind: 'text', bodyText: "❓ Sorry, I didn't understand that — please pick one of the options below." });
    const rendered = await step.render(context);
    await sendRendered(conversation.id, phone, rendered);
    return;
  }

  const nextStepId = result.nextStep || START_STEP;
  const newContext = { ...context, ...(result.contextPatch || {}) };

  await query(
    `UPDATE wa_conversations
     SET current_step = $1, context = $2::jsonb, updated_at = $3
     WHERE id = $4`,
    [nextStepId, JSON.stringify(newContext), new Date().toISOString(), conversation.id]
  );

  if (result.reply) await sendRendered(conversation.id, phone, result.reply);

  // A ticket-handoff resolver (e.g. Speak to Customer Care) may have just flipped this
  // conversation to handed_off — re-fetch rather than assume, so we don't render a "what next?"
  // menu on top of "a human will join shortly."
  const { rows: freshRows } = await query(
    'SELECT status FROM wa_conversations WHERE id = $1 LIMIT 1',
    [conversation.id]
  );
  if (freshRows[0]?.status === 'handed_off') return;

  const nextStep = STEPS[nextStepId] || STEPS[START_STEP];
  const rendered = await nextStep.render(newContext);
  await sendRendered(conversation.id, phone, rendered);
}

export async function handleWebhookPost(
  req,
  res,
  {
    onInboundMessage = handleInboundMessage,
    onDeliveryStatus = handleDeliveryStatusUpdate,
  } = {}
) {
  if (!verifySignature(req)) return res.sendStatus(401);

  // Always ack quickly — Meta expects a fast 200 and will retry if it doesn't get one.
  res.sendStatus(200);

  try {
    const entries = req.body?.entry || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const statuses = change.value?.statuses || [];
        for (const statusEvent of statuses) {
          await onDeliveryStatus(statusEvent).catch((err) =>
            console.error('[whatsapp] failed to handle delivery status update', err)
          );
        }

        const messages = change.value?.messages || [];
        for (const message of messages) {
          await onInboundMessage(message).catch((err) =>
            console.error('[whatsapp] failed to handle inbound message', err)
          );
        }
      }
    }
  } catch (err) {
    console.error('[whatsapp] webhook processing error', err);
  }
}

router.post('/webhook', (req, res) => handleWebhookPost(req, res));

export default router;
