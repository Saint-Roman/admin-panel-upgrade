import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { query } from '../config/db.js';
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
    const { rows: stale } = await query(
      `SELECT id, login_at
       FROM employee_sessions
       WHERE status = 'active' AND expires_at <= $1`,
      [nowIso]
    );

    if (stale.length > 0) {
      const nowMs = Date.now();
      for (const s of stale) {
        const dur = s.login_at ? Math.max(0, Math.round((nowMs - new Date(s.login_at).getTime()) / 1000)) : 0;
        await query(
          `UPDATE employee_sessions
           SET status = 'expired', logout_at = $1, duration_seconds = $2
           WHERE id = $3`,
          [nowIso, dur, s.id]
        );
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
    const { rows: activeSessions } = await query(
      `SELECT id, login_at
       FROM employee_sessions
       WHERE profile_id = $1 AND status = 'active'`,
      [profileId]
    );

    for (const s of activeSessions) {
      const dur = s.login_at ? Math.max(0, Math.round((now.getTime() - new Date(s.login_at).getTime()) / 1000)) : 0;
      await query(
        `UPDATE employee_sessions
         SET status = 'revoked', logout_at = $1, duration_seconds = $2
         WHERE id = $3`,
        [nowIso, dur, s.id]
      );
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
      query('SELECT id, is_active FROM teams'),
      query('SELECT id, is_active, employment_status FROM profiles'),
      query(
        `SELECT profile_id FROM employee_sessions WHERE status = 'active' AND expires_at > $1`,
        [nowIso]
      ),
    ]);

    const teams = teamsRes.rows ?? [];
    const profiles = profilesRes.rows ?? [];
    const onlineProfileIds = new Set((activeSessionsRes.rows ?? []).map((s) => s.profile_id).filter(Boolean));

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
    const [teamsRes, profilesRes] = await Promise.all([
      query('SELECT * FROM teams ORDER BY name ASC'),
      query('SELECT id, full_name, employee_id, designation, role, team_id, is_active FROM profiles'),
    ]);

    const teams = teamsRes.rows ?? [];
    const profiles = profilesRes.rows ?? [];

    const membersByTeam = new Map();
    for (const p of profiles) {
      if (!p.team_id) continue;
      if (!membersByTeam.has(p.team_id)) membersByTeam.set(p.team_id, []);
      membersByTeam.get(p.team_id).push(p);
    }

    const enriched = teams.map((t) => {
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
  let data;
  try {
    const { rows } = await query(
      `INSERT INTO teams (name, description, is_active)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [name, description || null, is_active]
    );
    data = rows[0];
  } catch (error) {
    const dup = error.code === '23505' || error.message?.toLowerCase().includes('duplicate');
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
  try {
    const beforeRes = await query('SELECT * FROM teams WHERE id = $1 LIMIT 1', [req.params.id]);
    const before = beforeRes.rows[0] ?? null;
    if (!before) return res.status(404).json({ error: 'Team not found', code: 'NOT_FOUND' });

    const patch = { ...req.body, updated_at: new Date().toISOString() };
    const entries = Object.entries(patch);
    const setClauses = entries.map(([col], idx) => `"${col}" = $${idx + 1}`);
    const values = [...entries.map(([, val]) => val), req.params.id];

    const { rows } = await query(
      `UPDATE teams SET ${setClauses.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    const data = rows[0];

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
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
});

router.delete('/teams/:id', async (req, res) => {
  try {
    const beforeRes = await query('SELECT * FROM teams WHERE id = $1 LIMIT 1', [req.params.id]);
    const before = beforeRes.rows[0] ?? null;
    if (!before) return res.status(404).json({ error: 'Team not found', code: 'NOT_FOUND' });

    // Requirement: Do not allow deletion while active employees are assigned; require reassignment first.
    const { rows: assigned } = await query(
      'SELECT id, full_name, is_active FROM profiles WHERE team_id = $1',
      [req.params.id]
    );

    const activeAssigned = assigned.filter((p) => p.is_active !== false);
    if (activeAssigned.length > 0) {
      return res.status(409).json({
        error: `Cannot delete team "${before.name}" while ${activeAssigned.length} active employee(s) are assigned. Reassign them to another team first.`,
        code: 'TEAM_HAS_ACTIVE_EMPLOYEES',
      });
    }

    await query('DELETE FROM teams WHERE id = $1', [req.params.id]);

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
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
});

// ─── Login & Session Monitoring ─────────────────────────────────────────
router.get('/sessions', async (req, res) => {
  try {
    await expireStaleSessions();

    const { search, team_id, status, profile_id, from, to } = req.query;

    const conditions = [];
    const params = [];
    if (team_id && team_id !== 'all') {
      params.push(team_id);
      conditions.push(`es.team_id = $${params.length}`);
    }
    if (status && status !== 'all') {
      params.push(status);
      conditions.push(`es.status = $${params.length}`);
    }
    if (profile_id) {
      params.push(profile_id);
      conditions.push(`es.profile_id = $${params.length}`);
    }
    if (from) {
      params.push(new Date(String(from)).toISOString());
      conditions.push(`es.login_at >= $${params.length}`);
    }
    if (to) {
      const end = new Date(String(to));
      end.setHours(23, 59, 59, 999);
      params.push(end.toISOString());
      conditions.push(`es.login_at <= $${params.length}`);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows: rawRows } = await query(
      `SELECT es.*, t.id AS _team_id, t.name AS _team_name
       FROM employee_sessions es
       LEFT JOIN teams t ON t.id = es.team_id
       ${whereSql}
       ORDER BY es.login_at DESC
       LIMIT 200`,
      params
    );

    let rows = rawRows.map(({ _team_id, _team_name, ...rest }) => ({
      ...rest,
      team: _team_id ? { id: _team_id, name: _team_name } : null,
    }));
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
      query('SELECT * FROM profiles ORDER BY created_at DESC'),
      fetchAllAuthUserEmails(),
      query('SELECT id, name, is_active FROM teams'),
      query(
        `SELECT id, profile_id, last_activity_at, expires_at
         FROM employee_sessions
         WHERE status = 'active' AND expires_at > $1`,
        [nowIso]
      ),
    ]);

    const teamMap = new Map((teamsRes.rows ?? []).map((t) => [t.id, t]));
    const activeByProfile = new Map();
    for (const s of activeSessionsRes.rows ?? []) {
      if (s.profile_id && !activeByProfile.has(s.profile_id)) {
        activeByProfile.set(s.profile_id, s);
      }
    }

    let members = (profilesRes.rows ?? []).map((p) => {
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
  const [dupEmpRes, dupUserRes] = await Promise.all([
    query('SELECT id FROM profiles WHERE LOWER(employee_id) = LOWER($1) LIMIT 1', [employeeId]),
    query('SELECT id FROM profiles WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]),
  ]);

  if (dupEmpRes.rows[0]) {
    return res.status(409).json({ error: `Employee ID "${employeeId}" is already in use`, code: 'DUPLICATE_EMPLOYEE_ID' });
  }
  if (dupUserRes.rows[0]) {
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

  const customPermissionsJson =
    Array.isArray(body.custom_permissions) && body.custom_permissions.length > 0
      ? JSON.stringify(body.custom_permissions)
      : null;

  // Upsert into AWS RDS `profiles` directly because Supabase's `on_auth_user_created`
  // trigger does not fire against AWS RDS.
  let savedProfile;
  try {
    const { rows } = await query(
      `INSERT INTO profiles (
        id, role, full_name, employee_id, username, personal_email,
        phone, address, team_id, designation, date_of_joining,
        employment_status, custom_permissions, is_active, must_change_password, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13::jsonb, $14, true, $15
      )
      ON CONFLICT (id) DO UPDATE SET
        role = EXCLUDED.role,
        full_name = EXCLUDED.full_name,
        employee_id = EXCLUDED.employee_id,
        username = EXCLUDED.username,
        personal_email = EXCLUDED.personal_email,
        phone = EXCLUDED.phone,
        address = EXCLUDED.address,
        team_id = EXCLUDED.team_id,
        designation = EXCLUDED.designation,
        date_of_joining = EXCLUDED.date_of_joining,
        employment_status = EXCLUDED.employment_status,
        custom_permissions = EXCLUDED.custom_permissions,
        is_active = EXCLUDED.is_active,
        must_change_password = EXCLUDED.must_change_password,
        updated_at = EXCLUDED.updated_at
      RETURNING *`,
      [
        created.user.id,
        body.role,
        body.full_name,
        employeeId,
        username,
        body.personal_email || null,
        body.phone || null,
        body.address || null,
        body.team_id || null,
        body.designation || null,
        body.date_of_joining || null,
        body.employment_status || 'active',
        customPermissionsJson,
        body.employment_status !== 'terminated',
        new Date().toISOString(),
      ]
    );
    savedProfile = rows[0];
  } catch (profErr) {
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

  const beforeRes = await query('SELECT * FROM profiles WHERE id = $1 LIMIT 1', [id]);
  const before = beforeRes.rows[0] ?? null;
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
        ? JSON.stringify(fields.custom_permissions)
        : null;
  }
  if (patch.employment_status === 'terminated') {
    patch.is_active = false;
  }

  let data;
  try {
    const entries = Object.entries(patch);
    const setClauses = entries.map(([col], idx) =>
      col === 'custom_permissions' ? `"${col}" = $${idx + 1}::jsonb` : `"${col}" = $${idx + 1}`
    );
    const values = [...entries.map(([, val]) => val), id];
    const { rows } = await query(
      `UPDATE profiles SET ${setClauses.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    data = rows[0];
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'EMPLOYEE_UPDATE_FAILED' });
  }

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
  const profileRes = await query(
    'SELECT id, full_name, personal_email FROM profiles WHERE id = $1 LIMIT 1',
    [id]
  );
  const profile = profileRes.rows[0] ?? null;
  if (!profile) return res.status(404).json({ error: 'Employee not found', code: 'NOT_FOUND' });

  const tempPassword = generateSecureTempPassword();
  const { data: updatedUser, error } = await supabaseAdmin.auth.admin.updateUserById(id, {
    password: tempPassword,
  });
  if (error) return res.status(400).json({ error: error.message, code: 'PASSWORD_RESET_FAILED' });

  await query(
    'UPDATE profiles SET must_change_password = true, updated_at = $1 WHERE id = $2',
    [new Date().toISOString(), id]
  );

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
