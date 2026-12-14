import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import {
  ALL_PERMISSION_KEYS,
  ROLE_PERMISSIONS,
  requireAuth,
  requireRole,
  resolveUserPermissions,
} from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';
import { sendEmail } from '../lib/email.js';

const router = Router();

const ROLES = [
  'super_admin',
  'admin',
  'manager',
  'catalogue',
  'warehouse',
  'marketing',
  'finance',
  'support',
  'analyst',
  'vendor',
];

const EMPLOYMENT_STATUSES = ['active', 'on_leave', 'suspended', 'terminated'];

const phoneSchema = z
  .string()
  .trim()
  .refine(
    (v) => v === '' || /^(\+91[\s-]?)?[6-9]\d{9}$/.test(v) || /^\+[1-9]\d{7,14}$/.test(v),
    'Enter a valid 10-digit Indian mobile number or E.164 phone number'
  )
  .optional()
  .nullable();

const teamSchema = z.object({
  name: z.string().trim().min(2, 'Team name must be at least 2 characters').max(100),
  description: z.string().trim().max(400).optional().nullable(),
  is_active: z.boolean().optional().default(true),
});

const createEmployeeSchema = z.object({
  // Login
  email: z.string().trim().email('Valid login email is required'),
  username: z.string().trim().min(2, 'Username must be at least 2 characters').max(60).optional().nullable().or(z.literal('')),
  role: z.enum(ROLES),
  custom_permissions: z.array(z.string()).nullable().optional(),
  // Personal
  full_name: z.string().trim().min(2, 'Full name is required').max(120),
  personal_email: z.string().trim().email('Invalid personal email').optional().nullable().or(z.literal('')),
  phone: phoneSchema,
  address: z.string().trim().max(400).optional().nullable(),
  // Employment
  employee_id: z.string().trim().min(2, 'Employee ID is required').max(40),
  team_id: z.string().uuid('Invalid team').optional().nullable().or(z.literal('')),
  designation: z.string().trim().max(100).optional().nullable(),
  date_of_joining: z.string().trim().optional().nullable().or(z.literal('')),
  employment_status: z.enum(EMPLOYMENT_STATUSES).optional().default('active'),
});

const updateEmployeeSchema = z.object({
  full_name: z.string().trim().min(2).max(120).optional(),
  personal_email: z.string().trim().email('Invalid personal email').optional().nullable().or(z.literal('')),
  phone: phoneSchema,
  address: z.string().trim().max(400).optional().nullable(),
  employee_id: z.string().trim().min(2).max(40).optional().nullable().or(z.literal('')),
  username: z.string().trim().min(2).max(60).optional().nullable().or(z.literal('')),
  team_id: z.string().uuid('Invalid team').optional().nullable().or(z.literal('')),
  designation: z.string().trim().max(100).optional().nullable(),
  date_of_joining: z.string().trim().optional().nullable().or(z.literal('')),
  employment_status: z.enum(EMPLOYMENT_STATUSES).optional(),
  role: z.enum(ROLES).optional(),
  custom_permissions: z.array(z.string()).nullable().optional(),
  is_active: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
});

function generateSecureTempPassword() {
  return `Sr!${crypto.randomBytes(12).toString('base64url')}9A`;
}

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
    if (page > 50) break;
  }

  return emailById;
}

// Automatically close any sessions whose 1-hour inactivity window has elapsed
async function expireStaleSessions() {
  const nowIso = new Date().toISOString();
  try {
    const { data: stale } = await supabaseAdmin
      .from('employee_sessions')
      .select('id, login_at')
      .eq('status', 'active')
      .lte('expires_at', nowIso);

    if (stale && stale.length > 0) {
      const nowMs = Date.now();
      for (const s of stale) {
        const dur = s.login_at ? Math.max(0, Math.round((nowMs - new Date(s.login_at).getTime()) / 1000)) : 0;
        await supabaseAdmin
          .from('employee_sessions')
          .update({ status: 'expired', logout_at: nowIso, duration_seconds: dur })
          .eq('id', s.id);
      }
    }
  } catch {
    // Graceful no-op if employee_sessions table not migrated yet
  }
}

async function revokeAllActiveSessionsForUser(profileId, actor, reason = 'Revoked by Super Admin') {
  const now = new Date();
  const nowIso = now.toISOString();
  let revokedCount = 0;

  try {
    const { data: activeSessions } = await supabaseAdmin
      .from('employee_sessions')
      .select('id, login_at')
      .eq('profile_id', profileId)
      .eq('status', 'active');

    for (const s of activeSessions ?? []) {
      const dur = s.login_at ? Math.max(0, Math.round((now.getTime() - new Date(s.login_at).getTime()) / 1000)) : 0;
      await supabaseAdmin
        .from('employee_sessions')
        .update({ status: 'revoked', logout_at: nowIso, duration_seconds: dur })
        .eq('id', s.id);
      revokedCount += 1;
    }
  } catch {
    // ignore if table not migrated yet
  }

  await logAudit({
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'session_revoked',
    entityType: 'profile',
    entityId: profileId,
    details: { revoked_sessions: revokedCount },
    reason,
  });

  return revokedCount;
}

// All team, employee, and login monitoring endpoints require Super Admin / Admin role.
router.use(requireAuth, requireRole('admin'));

// ─── Overview KPIs ──────────────────────────────────────────────────────
router.get('/overview', async (req, res) => {
  try {
    await expireStaleSessions();
    const nowIso = new Date().toISOString();

    const [teamsRes, profilesRes, activeSessionsRes] = await Promise.all([
      supabaseAdmin.from('teams').select('id, is_active'),
      supabaseAdmin.from('profiles').select('id, is_active, employment_status'),
      supabaseAdmin
        .from('employee_sessions')
        .select('profile_id')
        .eq('status', 'active')
        .gt('expires_at', nowIso),
    ]);

    const teams = teamsRes.data ?? [];
    const profiles = profilesRes.data ?? [];
    const onlineProfileIds = new Set((activeSessionsRes.data ?? []).map((s) => s.profile_id).filter(Boolean));

    const activeEmployees = profiles.filter(
      (p) => p.is_active !== false && p.employment_status !== 'terminated'
    ).length;

    res.json({
      total_teams: teams.length,
      active_teams: teams.filter((t) => t.is_active !== false).length,
      total_employees: profiles.length,
      active_employees: activeEmployees,
      inactive_employees: profiles.length - activeEmployees,
      online_employees: onlineProfileIds.size,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load team overview', code: 'TEAM_OVERVIEW_FAILED' });
  }
});

// ─── Teams / Departments CRUD ───────────────────────────────────────────
router.get('/teams', async (req, res) => {
  try {
    const [{ data: teams, error }, { data: profiles }] = await Promise.all([
      supabaseAdmin.from('teams').select('*').order('name', { ascending: true }),
      supabaseAdmin.from('profiles').select('id, full_name, employee_id, designation, role, team_id, is_active'),
    ]);

    if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });

    const membersByTeam = new Map();
    for (const p of profiles ?? []) {
      if (!p.team_id) continue;
      if (!membersByTeam.has(p.team_id)) membersByTeam.set(p.team_id, []);
      membersByTeam.get(p.team_id).push(p);
    }

    const enriched = (teams ?? []).map((t) => {
      const members = membersByTeam.get(t.id) ?? [];
      return {
        ...t,
        employee_count: members.length,
        active_employee_count: members.filter((m) => m.is_active !== false).length,
        members,
      };
    });

    res.json({ teams: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

router.post('/teams', validateBody(teamSchema), async (req, res) => {
  const { name, description, is_active } = req.body;
  const { data, error } = await supabaseAdmin
    .from('teams')
    .insert({ name, description: description || null, is_active })
    .select()
    .single();

  if (error) {
    const dup = error.message?.toLowerCase().includes('duplicate');
    return res.status(dup ? 409 : 400).json({
      error: dup ? `Team "${name}" already exists` : error.message,
      code: dup ? 'DUPLICATE_TEAM' : 'DB_ERROR',
    });
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'team_created',
    entityType: 'team',
    entityId: data.id,
    after: data,
    ip: req.ip,
  });

  res.status(201).json({ team: { ...data, employee_count: 0, active_employee_count: 0, members: [] } });
});

router.put('/teams/:id', validateBody(teamSchema.partial()), async (req, res) => {
  const { data: before } = await supabaseAdmin.from('teams').select('*').eq('id', req.params.id).maybeSingle();
  if (!before) return res.status(404).json({ error: 'Team not found', code: 'NOT_FOUND' });

  const patch = { ...req.body, updated_at: new Date().toISOString() };
  const { data, error } = await supabaseAdmin
    .from('teams')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'team_updated',
    entityType: 'team',
    entityId: data.id,
    before,
    after: data,
    ip: req.ip,
  });

  res.json({ team: data });
});

router.delete('/teams/:id', async (req, res) => {
  const { data: before } = await supabaseAdmin.from('teams').select('*').eq('id', req.params.id).maybeSingle();
  if (!before) return res.status(404).json({ error: 'Team not found', code: 'NOT_FOUND' });

  // Requirement: Do not allow deletion while active employees are assigned; require reassignment first.
  const { data: assigned } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, is_active')
    .eq('team_id', req.params.id);

  const activeAssigned = (assigned ?? []).filter((p) => p.is_active !== false);
  if (activeAssigned.length > 0) {
    return res.status(409).json({
      error: `Cannot delete team "${before.name}" while ${activeAssigned.length} active employee(s) are assigned. Reassign them to another team first.`,
      code: 'TEAM_HAS_ACTIVE_EMPLOYEES',
    });
  }

  const { error } = await supabaseAdmin.from('teams').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'team_deleted',
    entityType: 'team',
    entityId: req.params.id,
    before,
    ip: req.ip,
  });

  res.status(204).send();
});

// ─── Login & Session Monitoring ─────────────────────────────────────────
router.get('/sessions', async (req, res) => {
  try {
    await expireStaleSessions();

    const { search, team_id, status, profile_id, from, to } = req.query;

    let query = supabaseAdmin
      .from('employee_sessions')
      .select('*, team:teams(id, name)')
      .order('login_at', { ascending: false })
      .limit(200);

    if (team_id && team_id !== 'all') query = query.eq('team_id', team_id);
    if (status && status !== 'all') query = query.eq('status', status);
    if (profile_id) query = query.eq('profile_id', profile_id);
    if (from) query = query.gte('login_at', new Date(String(from)).toISOString());
    if (to) {
      const end = new Date(String(to));
      end.setHours(23, 59, 59, 999);
      query = query.lte('login_at', end.toISOString());
    }

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });

    let rows = data ?? [];
    if (search) {
      const term = String(search).trim().toLowerCase();
      rows = rows.filter(
        (r) =>
          (r.employee_name || '').toLowerCase().includes(term) ||
          (r.employee_id || '').toLowerCase().includes(term) ||
          (r.actor_email || '').toLowerCase().includes(term)
      );
    }

    const nowMs = Date.now();
    const activeSessions = rows.filter(
      (r) => r.status === 'active' && new Date(r.expires_at).getTime() > nowMs
    );

    res.json({
      sessions: rows,
      active_sessions: activeSessions,
      active_count: activeSessions.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'SESSIONS_LOAD_FAILED' });
  }
});

// ─── Employee Directory & Management ────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    await expireStaleSessions();
    const nowIso = new Date().toISOString();

    const [profilesRes, emailById, teamsRes, activeSessionsRes] = await Promise.all([
      supabaseAdmin.from('profiles').select('*').order('created_at', { ascending: false }),
      fetchAllAuthUserEmails(),
      supabaseAdmin.from('teams').select('id, name, is_active'),
      supabaseAdmin
        .from('employee_sessions')
        .select('id, profile_id, last_activity_at, expires_at')
        .eq('status', 'active')
        .gt('expires_at', nowIso),
    ]);

    if (profilesRes.error) return res.status(500).json({ error: profilesRes.error.message, code: 'DB_ERROR' });

    const teamMap = new Map((teamsRes.data ?? []).map((t) => [t.id, t]));
    const activeByProfile = new Map();
    for (const s of activeSessionsRes.data ?? []) {
      if (s.profile_id && !activeByProfile.has(s.profile_id)) {
        activeByProfile.set(s.profile_id, s);
      }
    }

    let members = (profilesRes.data ?? []).map((p) => {
      const team = p.team_id ? teamMap.get(p.team_id) : null;
      const activeSess = activeByProfile.get(p.id) || null;
      return {
        ...p,
        email: emailById.get(p.id) || null,
        team_name: team?.name || null,
        is_active: p.is_active !== false,
        is_online: Boolean(activeSess),
        active_session: activeSess,
        effective_permissions: resolveUserPermissions(p),
      };
    });

    const { search, team_id, designation, status } = req.query;
    if (search) {
      const q = String(search).trim().toLowerCase();
      members = members.filter(
        (m) =>
          (m.full_name || '').toLowerCase().includes(q) ||
          (m.employee_id || '').toLowerCase().includes(q) ||
          (m.email || '').toLowerCase().includes(q) ||
          (m.username || '').toLowerCase().includes(q) ||
          (m.designation || '').toLowerCase().includes(q)
      );
    }
    if (team_id && team_id !== 'all') {
      members = members.filter((m) => m.team_id === team_id);
    }
    if (designation) {
      const d = String(designation).trim().toLowerCase();
      members = members.filter((m) => (m.designation || '').toLowerCase().includes(d));
    }
    if (status === 'active') {
      members = members.filter((m) => m.is_active !== false && m.employment_status !== 'terminated');
    } else if (status === 'inactive') {
      members = members.filter((m) => m.is_active === false || m.employment_status === 'terminated');
    }

    res.json({
      members,
      permission_catalog: ALL_PERMISSION_KEYS,
      role_permissions: ROLE_PERMISSIONS,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load team members', code: 'TEAM_LOAD_FAILED' });
  }
});

router.post('/', validateBody(createEmployeeSchema), async (req, res) => {
  const body = req.body;
  const loginEmail = body.email.toLowerCase();
  const employeeId = body.employee_id.trim();
  const username = body.username ? body.username.trim().toLowerCase() : loginEmail.split('@')[0];

  // Uniqueness pre-checks for employee_id and username
  const [{ data: dupEmp }, { data: dupUser }] = await Promise.all([
    supabaseAdmin.from('profiles').select('id').ilike('employee_id', employeeId).maybeSingle(),
    supabaseAdmin.from('profiles').select('id').ilike('username', username).maybeSingle(),
  ]);

  if (dupEmp) {
    return res.status(409).json({ error: `Employee ID "${employeeId}" is already in use`, code: 'DUPLICATE_EMPLOYEE_ID' });
  }
  if (dupUser) {
    return res.status(409).json({ error: `Username "${username}" is already in use`, code: 'DUPLICATE_USERNAME' });
  }

  const tempPassword = generateSecureTempPassword();

  const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
    email: loginEmail,
    password: tempPassword,
    email_confirm: true,
    user_metadata: { full_name: body.full_name },
  });

  if (error) return res.status(400).json({ error: error.message, code: 'USER_CREATE_FAILED' });

  const profilePatch = {
    role: body.role,
    full_name: body.full_name,
    employee_id: employeeId,
    username,
    personal_email: body.personal_email || null,
    phone: body.phone || null,
    address: body.address || null,
    team_id: body.team_id || null,
    designation: body.designation || null,
    date_of_joining: body.date_of_joining || null,
    employment_status: body.employment_status || 'active',
    custom_permissions:
      Array.isArray(body.custom_permissions) && body.custom_permissions.length > 0
        ? body.custom_permissions
        : null,
    is_active: body.employment_status !== 'terminated',
    must_change_password: true,
    updated_at: new Date().toISOString(),
  };

  const { data: savedProfile, error: profErr } = await supabaseAdmin
    .from('profiles')
    .update(profilePatch)
    .eq('id', created.user.id)
    .select()
    .single();

  if (profErr) {
    return res.status(400).json({ error: profErr.message, code: 'PROFILE_UPDATE_FAILED' });
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'employee_created',
    entityType: 'profile',
    entityId: created.user.id,
    after: { email: loginEmail, employee_id: employeeId, role: body.role, team_id: body.team_id || null, designation: body.designation || null },
    ip: req.ip,
  });

  const emailResult = await sendEmail({
    to: body.personal_email || loginEmail,
    subject: 'Welcome to Saint Roman Admin — Your Employee Account',
    text: `Hello ${body.full_name},\n\nYour Saint Roman Admin account is ready.\nLogin Email: ${loginEmail}\nEmployee ID: ${employeeId}\nRole: ${body.role}\n\nYou will be asked to set your own permanent password upon first sign-in.`,
    category: 'transactional',
  });

  res.status(201).json({
    member: { ...savedProfile, email: loginEmail },
    temp_password: tempPassword,
    invite_email_sent: Boolean(emailResult.sent),
  });
});

router.put('/:id', validateBody(updateEmployeeSchema), async (req, res) => {
  const id = req.params.id;
  const { reason, ...fields } = req.body;

  const { data: before } = await supabaseAdmin.from('profiles').select('*').eq('id', id).maybeSingle();
  if (!before) return res.status(404).json({ error: 'Employee not found', code: 'NOT_FOUND' });

  // Prevent Super Admin from deactivating themselves
  if (id === req.user.id && (fields.is_active === false || fields.employment_status === 'terminated')) {
    return res.status(400).json({ error: 'You cannot deactivate your own admin account', code: 'SELF_DEACTIVATION_BLOCKED' });
  }

  const patch = { updated_at: new Date().toISOString() };
  const copyKeys = [
    'full_name', 'personal_email', 'phone', 'address', 'employee_id', 'username',
    'team_id', 'designation', 'date_of_joining', 'employment_status', 'role', 'is_active',
  ];
  for (const key of copyKeys) {
    if (fields[key] !== undefined) {
      patch[key] = fields[key] === '' ? null : fields[key];
    }
  }
  if (fields.custom_permissions !== undefined) {
    patch.custom_permissions =
      Array.isArray(fields.custom_permissions) && fields.custom_permissions.length > 0
        ? fields.custom_permissions
        : null;
  }
  if (patch.employment_status === 'terminated') {
    patch.is_active = false;
  }

  const { data, error } = await supabaseAdmin
    .from('profiles')
    .update(patch)
    .eq('id', id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message, code: 'EMPLOYEE_UPDATE_FAILED' });

  const wasDeactivated = before.is_active !== false && data.is_active === false;
  const wasReactivated = before.is_active === false && data.is_active !== false;

  if (wasDeactivated) {
    await revokeAllActiveSessionsForUser(id, req.user, reason || 'Employee account deactivated');
  }

  let action = 'employee_updated';
  if (wasDeactivated) action = 'employee_deactivated';
  else if (wasReactivated) action = 'employee_reactivated';
  else if (fields.team_id !== undefined && fields.team_id !== before.team_id) action = 'employee_team_changed';
  else if (fields.role !== undefined && fields.role !== before.role) action = 'employee_role_updated';
  else if (fields.custom_permissions !== undefined) action = 'employee_permissions_updated';

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action,
    entityType: 'profile',
    entityId: id,
    before: {
      role: before.role,
      team_id: before.team_id,
      designation: before.designation,
      is_active: before.is_active,
      employment_status: before.employment_status,
      custom_permissions: before.custom_permissions,
    },
    after: {
      role: data.role,
      team_id: data.team_id,
      designation: data.designation,
      is_active: data.is_active,
      employment_status: data.employment_status,
      custom_permissions: data.custom_permissions,
    },
    reason: reason || null,
    ip: req.ip,
  });

  res.json({ member: data });
});

router.post('/:id/reset-password', async (req, res) => {
  const id = req.params.id;
  const { data: profile } = await supabaseAdmin.from('profiles').select('id, full_name, personal_email').eq('id', id).maybeSingle();
  if (!profile) return res.status(404).json({ error: 'Employee not found', code: 'NOT_FOUND' });

  const tempPassword = generateSecureTempPassword();
  const { data: updatedUser, error } = await supabaseAdmin.auth.admin.updateUserById(id, {
    password: tempPassword,
  });
  if (error) return res.status(400).json({ error: error.message, code: 'PASSWORD_RESET_FAILED' });

  await supabaseAdmin
    .from('profiles')
    .update({ must_change_password: true, updated_at: new Date().toISOString() })
    .eq('id', id);

  await revokeAllActiveSessionsForUser(id, req.user, 'Password reset by Super Admin');

  const emailTo = profile.personal_email || updatedUser?.user?.email;
  const emailRes = emailTo
    ? await sendEmail({
        to: emailTo,
        subject: 'Saint Roman Admin — Password Reset Initiated',
        text: `Hello ${profile.full_name || emailTo},\n\nAn administrator has reset your password. Please sign in with the temporary password provided securely by your Super Admin; you will be prompted to choose a new password on first login.`,
        category: 'transactional',
      })
    : { sent: false };

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'password_reset_initiated',
    entityType: 'profile',
    entityId: id,
    ip: req.ip,
  });

  res.json({
    reset: true,
    temp_password: tempPassword,
    email_sent: Boolean(emailRes.sent),
  });
});

router.post('/:id/revoke-sessions', async (req, res) => {
  const id = req.params.id;
  const reason = String(req.body?.reason || 'Manual session revocation by Super Admin').slice(0, 300);
  const revokedCount = await revokeAllActiveSessionsForUser(id, req.user, reason);
  res.json({ revoked: true, count: revokedCount });
});

export default router;
