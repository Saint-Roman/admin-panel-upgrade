import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { sendEmail } from '../lib/email.js';
import * as wa from '../lib/whatsapp.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('support.manage'));

const STATUSES = ['open', 'in_progress', 'waiting_for_customer', 'resolved', 'closed'];

// List active staff members for ticket assignment dropdown
router.get('/agents', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, full_name, role, designation
       FROM profiles
       WHERE is_active IS DISTINCT FROM false
       ORDER BY full_name ASC`
    );
    res.json({ agents: rows ?? [] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

const replySchema = z.object({
  channel: z.enum(['email', 'whatsapp', 'internal']),
  body: z.string().trim().min(1, 'Reply message cannot be empty').max(4000),
});

function buildFilters({ priority, search }) {
  const conditions = [];
  const params = [];

  if (priority) {
    params.push(priority);
    conditions.push(`priority = $${params.length}`);
  }
  if (search) {
    const clean = String(search).replace(/[%_,()]/g, '').slice(0, 80);
    if (clean) {
      params.push(`%${clean}%`);
      const idx = params.length;
      conditions.push(
        `(ticket_number ILIKE $${idx} OR customer_name ILIKE $${idx} OR customer_email ILIKE $${idx} OR subject ILIKE $${idx} OR message ILIKE $${idx})`
      );
    }
  }

  return { conditions, params };
}

router.get('/', async (req, res) => {
  const { status, priority, search } = req.query;
  const filterParams = { priority, search };

  const base = buildFilters(filterParams);
  const listConditions = [...base.conditions];
  const listParams = [...base.params];
  if (status) {
    listParams.push(status);
    listConditions.push(`status = $${listParams.length}`);
  }

  const listWhere = listConditions.length ? `WHERE ${listConditions.join(' AND ')}` : '';
  const countsWhere = base.conditions.length ? `WHERE ${base.conditions.join(' AND ')}` : '';

  let data;
  let countsRows;
  try {
    const [listRes, countsRes] = await Promise.all([
      query(`SELECT * FROM support_tickets ${listWhere} ORDER BY created_at DESC`, listParams),
      query(`SELECT status FROM support_tickets ${countsWhere}`, base.params),
    ]);
    data = listRes.rows;
    countsRows = countsRes.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  const counts = { all: countsRows.length };
  for (const s of STATUSES) counts[s] = 0;
  for (const row of countsRows) counts[row.status] = (counts[row.status] || 0) + 1;

  res.json({ tickets: data, counts });
});

router.put('/:id', async (req, res) => {
  const { status, priority, internal_note, assigned_to, category } = req.body;
  const patch = { updated_at: new Date().toISOString() };
  if (status !== undefined) {
    patch.status = status;
    patch.resolved_at = status === 'resolved' || status === 'closed' ? new Date().toISOString() : null;
  }
  if (priority !== undefined) patch.priority = priority;
  if (internal_note !== undefined) patch.internal_note = internal_note;
  if (assigned_to !== undefined) patch.assigned_to = assigned_to || null;
  if (category !== undefined) patch.category = category;

  const cols = Object.keys(patch);
  const params = cols.map((c) => patch[c]);
  const setSql = cols.map((c, idx) => `${c} = $${idx + 1}`).join(', ');
  params.push(req.params.id);

  let data;
  try {
    const { rows } = await query(
      `UPDATE support_tickets SET ${setSql} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (!rows[0]) return res.status(400).json({ error: 'Ticket not found' });
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: assigned_to !== undefined ? 'ticket_assigned' : 'ticket_updated',
    entityType: 'support_ticket',
    entityId: data.id,
    after: { status: data.status, priority: data.priority, assigned_to: data.assigned_to },
    ip: req.ip,
  });

  res.json({ ticket: data });
});

router.get('/:id/messages', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT * FROM support_ticket_messages WHERE ticket_id = $1 ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json({ messages: rows ?? [] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Dispatch a customer-visible reply via Email or WhatsApp (or log an internal note)
router.post('/:id/reply', validateBody(replySchema), async (req, res) => {
  const { channel, body } = req.body;
  let ticket;
  try {
    const { rows } = await query(
      'SELECT * FROM support_tickets WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    ticket = rows[0] || null;
  } catch (ticketErr) {
    return res.status(500).json({ error: ticketErr.message });
  }

  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

  let deliveryStatus = 'sent';
  let deliveryNote = null;

  if (channel === 'email') {
    if (!ticket.customer_email) {
      return res.status(400).json({ error: 'This ticket has no customer email address' });
    }
    const emailRes = await sendEmail({
      to: ticket.customer_email,
      subject: `Re: [${ticket.ticket_number}] ${ticket.subject}`,
      text: body,
      category: 'support',
    });
    if (!emailRes.sent) {
      deliveryStatus = emailRes.skipped ? 'skipped' : 'failed';
      deliveryNote = emailRes.reason || emailRes.error || null;
    }
  } else if (channel === 'whatsapp') {
    let phone = ticket.customer_phone || null;
    if (!phone && ticket.wa_conversation_id) {
      const { rows: convRows } = await query(
        'SELECT phone FROM wa_conversations WHERE id = $1 LIMIT 1',
        [ticket.wa_conversation_id]
      );
      phone = convRows[0]?.phone || null;
    }
    if (!phone) {
      return res.status(400).json({ error: 'No WhatsApp phone number linked to this ticket' });
    }
    if (!wa.isConfigured()) {
      deliveryStatus = 'skipped';
      deliveryNote = 'WhatsApp API not configured';
    } else {
      try {
        await wa.sendText(phone, body);
        if (ticket.wa_conversation_id) {
          await query(
            `INSERT INTO wa_messages (conversation_id, direction, message_type, payload)
             VALUES ($1, 'out', 'text', $2::jsonb)`,
            [
              ticket.wa_conversation_id,
              JSON.stringify({ kind: 'text', bodyText: body, agent: req.user.email }),
            ]
          );
        }
      } catch (err) {
        deliveryStatus = 'failed';
        deliveryNote = err.message;
      }
    }
  }

  let savedMsg;
  try {
    const { rows } = await query(
      `INSERT INTO support_ticket_messages
         (ticket_id, sender_type, sender_name, channel, body, delivery_status)
       VALUES ($1, 'agent', $2, $3, $4, $5)
       RETURNING *`,
      [ticket.id, req.user.full_name || req.user.email, channel, body, deliveryStatus]
    );
    savedMsg = rows[0];
  } catch (msgErr) {
    return res.status(500).json({ error: msgErr.message });
  }

  // Move open ticket into in_progress automatically on first agent reply
  if (ticket.status === 'open') {
    await query(
      `UPDATE support_tickets SET status = 'in_progress', updated_at = $1 WHERE id = $2`,
      [new Date().toISOString(), ticket.id]
    );
  }

  res.status(201).json({ message: savedMsg, delivery_status: deliveryStatus, delivery_note: deliveryNote });
});

// Close/resume a handed-off WhatsApp conversation so the bot can respond again
router.post('/:id/resume-bot', async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT wa_conversation_id FROM support_tickets WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const ticket = rows[0];

    if (!ticket?.wa_conversation_id) {
      return res.status(400).json({ error: 'Ticket is not linked to a WhatsApp conversation' });
    }

    await query(
      `UPDATE wa_conversations SET status = 'closed', updated_at = $1 WHERE id = $2`,
      [new Date().toISOString(), ticket.wa_conversation_id]
    );
    res.json({ resumed: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/:id/transcript', async (req, res) => {
  try {
    const { rows: ticketRows } = await query(
      'SELECT wa_conversation_id FROM support_tickets WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const ticket = ticketRows[0];
    if (!ticket?.wa_conversation_id) return res.json({ messages: [] });

    const { rows } = await query(
      `SELECT direction, message_type, payload, created_at
       FROM wa_messages
       WHERE conversation_id = $1
       ORDER BY created_at ASC`,
      [ticket.wa_conversation_id]
    );
    res.json({ messages: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await query('DELETE FROM support_tickets WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
