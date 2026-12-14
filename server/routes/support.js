import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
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
  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, role, designation')
    .neq('is_active', false)
    .order('full_name', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ agents: data ?? [] });
});

const replySchema = z.object({
  channel: z.enum(['email', 'whatsapp', 'internal']),
  body: z.string().trim().min(1, 'Reply message cannot be empty').max(4000),
});

function applyFilters(query, { priority, search }) {
  if (priority) query = query.eq('priority', priority);
  if (search) {
    const clean = String(search).replace(/[%_,()]/g, '').slice(0, 80);
    if (clean) {
      const term = `%${clean}%`;
      query = query.or(
        `ticket_number.ilike.${term},customer_name.ilike.${term},customer_email.ilike.${term},subject.ilike.${term},message.ilike.${term}`
      );
    }
  }
  return query;
}

router.get('/', async (req, res) => {
  const { status, priority, search } = req.query;
  const filterParams = { priority, search };

  let query = applyFilters(supabaseAdmin.from('support_tickets').select('*'), filterParams);
  if (status) query = query.eq('status', status);
  query = query.order('created_at', { ascending: false });

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  const countsQuery = applyFilters(supabaseAdmin.from('support_tickets').select('status'), filterParams);
  const { data: countsRows, error: countsError } = await countsQuery;
  if (countsError) return res.status(500).json({ error: countsError.message });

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

  const { data, error } = await supabaseAdmin
    .from('support_tickets')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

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
  const { data, error } = await supabaseAdmin
    .from('support_ticket_messages')
    .select('*')
    .eq('ticket_id', req.params.id)
    .order('created_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ messages: data ?? [] });
});

// Dispatch a customer-visible reply via Email or WhatsApp (or log an internal note)
router.post('/:id/reply', validateBody(replySchema), async (req, res) => {
  const { channel, body } = req.body;
  const { data: ticket, error: ticketErr } = await supabaseAdmin
    .from('support_tickets')
    .select('*')
    .eq('id', req.params.id)
    .maybeSingle();

  if (ticketErr) return res.status(500).json({ error: ticketErr.message });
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
      const { data: conv } = await supabaseAdmin
        .from('wa_conversations')
        .select('phone')
        .eq('id', ticket.wa_conversation_id)
        .maybeSingle();
      phone = conv?.phone || null;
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
          await supabaseAdmin.from('wa_messages').insert({
            conversation_id: ticket.wa_conversation_id,
            direction: 'out',
            message_type: 'text',
            payload: { kind: 'text', bodyText: body, agent: req.user.email },
          });
        }
      } catch (err) {
        deliveryStatus = 'failed';
        deliveryNote = err.message;
      }
    }
  }

  const { data: savedMsg, error: msgErr } = await supabaseAdmin
    .from('support_ticket_messages')
    .insert({
      ticket_id: ticket.id,
      sender_type: 'agent',
      sender_name: req.user.full_name || req.user.email,
      channel,
      body,
      delivery_status: deliveryStatus,
    })
    .select()
    .single();

  if (msgErr) return res.status(500).json({ error: msgErr.message });

  // Move open ticket into in_progress automatically on first agent reply
  if (ticket.status === 'open') {
    await supabaseAdmin
      .from('support_tickets')
      .update({ status: 'in_progress', updated_at: new Date().toISOString() })
      .eq('id', ticket.id);
  }

  res.status(201).json({ message: savedMsg, delivery_status: deliveryStatus, delivery_note: deliveryNote });
});

// Close/resume a handed-off WhatsApp conversation so the bot can respond again
router.post('/:id/resume-bot', async (req, res) => {
  const { data: ticket } = await supabaseAdmin
    .from('support_tickets')
    .select('wa_conversation_id')
    .eq('id', req.params.id)
    .maybeSingle();

  if (!ticket?.wa_conversation_id) {
    return res.status(400).json({ error: 'Ticket is not linked to a WhatsApp conversation' });
  }

  const { error } = await supabaseAdmin
    .from('wa_conversations')
    .update({ status: 'closed', updated_at: new Date().toISOString() })
    .eq('id', ticket.wa_conversation_id);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ resumed: true });
});

router.get('/:id/transcript', async (req, res) => {
  const { data: ticket, error: ticketError } = await supabaseAdmin
    .from('support_tickets')
    .select('wa_conversation_id')
    .eq('id', req.params.id)
    .maybeSingle();

  if (ticketError) return res.status(500).json({ error: ticketError.message });
  if (!ticket?.wa_conversation_id) return res.json({ messages: [] });

  const { data, error } = await supabaseAdmin
    .from('wa_messages')
    .select('direction, message_type, payload, created_at')
    .eq('conversation_id', ticket.wa_conversation_id)
    .order('created_at', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ messages: data });
});

router.delete('/:id', async (req, res) => {
  const { error } = await supabaseAdmin.from('support_tickets').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

export default router;
