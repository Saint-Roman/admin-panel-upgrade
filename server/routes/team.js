import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';
import { sendEmail } from '../lib/email.js';

const router = Router();

const ROLES = ['super_admin', 'admin', 'manager', 'catalogue', 'warehouse', 'marketing', 'finance', 'support', 'analyst', 'vendor'];

const createMemberSchema = z.object({
  email: z.string().trim().email('Valid email is required'),
  full_name: z.string().trim().max(120).optional().nullable(),
  role: z.enum(ROLES),
});

const updateRoleSchema = z.object({
  role: z.enum(ROLES),
});

function generateSecureTempPassword() {
  return `Sr!${crypto.randomBytes(12).toString('base64url')}9A`;
}

// Paginate through Supabase auth users so staff emails resolve reliably even when
// total auth.users (including storefront customers) exceeds the default 50-user page.
async function fetchAllAuthUserEmails() {
  const emailById = new Map();
  let page = 1;
  const perPage = 200;

  while (true) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data?.users ?? [];
    for (const u of users) {
      emailById.set(u.id, u.email ?? null);
    }
    if (users.length < perPage) break;
    page += 1;
    if (page > 50) break; // safety cap (10,000 users)
  }

  return emailById;
}

// Team/role management is admin-only for all routes here.
router.use(requireAuth, requireRole('admin'));

router.get('/', async (req, res) => {
  try {
    const [{ data: profiles, error }, emailById] = await Promise.all([
      supabaseAdmin.from('profiles').select('*').order('created_at', { ascending: false }),
      fetchAllAuthUserEmails(),
    ]);

    if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });

    const members = (profiles ?? []).map((p) => ({
      ...p,
      email: emailById.get(p.id) || null,
    }));

    res.json({ members });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load team members', code: 'TEAM_LOAD_FAILED' });
  }
});

router.post('/', validateBody(createMemberSchema), async (req, res) => {
  const { email, full_name, role } = req.body;
  const tempPassword = generateSecureTempPassword();

  const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
    email,
    password: tempPassword,
    email_confirm: true,
    user_metadata: { full_name: full_name || null },
  });

  if (error) return res.status(400).json({ error: error.message, code: 'USER_CREATE_FAILED' });

  await supabaseAdmin
    .from('profiles')
    .update({ role, full_name: full_name || null })
    .eq('id', created.user.id);

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'team_member_created',
    entityType: 'profile',
    entityId: created.user.id,
    after: { email, role, full_name: full_name || null },
    ip: req.ip,
  });

  // Best-effort invite email if email provider is configured (never blocks creation)
  const emailResult = await sendEmail({
    to: email,
    subject: 'Your Saint Roman Admin account is ready',
    text: `Hello ${full_name || email},\n\nYour Saint Roman Admin account has been created with role: ${role}.\nPlease sign in and change your temporary password immediately.`,
    category: 'transactional',
  });

  res.status(201).json({
    member: { id: created.user.id, email, role, full_name: full_name || null },
    temp_password: tempPassword,
    invite_email_sent: Boolean(emailResult.sent),
  });
});

router.put('/:id', validateBody(updateRoleSchema), async (req, res) => {
  const { role } = req.body;

  const { data: existing } = await supabaseAdmin
    .from('profiles')
    .select('id, role')
    .eq('id', req.params.id)
    .maybeSingle();

  const { data, error } = await supabaseAdmin
    .from('profiles')
    .update({ role })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message, code: 'ROLE_UPDATE_FAILED' });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'team_role_updated',
    entityType: 'profile',
    entityId: req.params.id,
    before: existing ? { role: existing.role } : undefined,
    after: { role },
    ip: req.ip,
  });

  res.json({ member: data });
});

export default router;
