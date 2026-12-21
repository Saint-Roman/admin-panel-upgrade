import { Router } from 'express';
import { z } from 'zod';
import { supabaseAnon, supabaseAdmin } from '../config/supabase.js';
import { query } from '../config/db.js';
import { requireAuth, SESSION_TIMEOUT_MINUTES } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

const SESSION_TIMEOUT_MS = SESSION_TIMEOUT_MINUTES * 60 * 1000;

const passwordSetupSchema = z.object({
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128),
});

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || null;
}

function computeDurationSeconds(startIso, endDate = new Date()) {
  if (!startIso) return 0;
  return Math.max(0, Math.round((endDate.getTime() - new Date(startIso).getTime()) / 1000));
}

router.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password });

  if (error) {
    return res.status(401).json({ error: error.message });
  }

  res.json({ session: data.session, user: data.user });
});

router.post('/logout', requireAuth, async (req, res) => {
  const authHeader = req.headers.authorization ?? '';
  const token = authHeader.slice(7);
  await supabaseAdmin.auth.admin.signOut(token).catch(() => {});
  res.json({ success: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({
    user: req.user,
    session_timeout_minutes: SESSION_TIMEOUT_MINUTES,
  });
});

// Start a tracked employee session right after successful login (1-hour sliding inactivity timeout)
router.post('/session/start', requireAuth, async (req, res) => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TIMEOUT_MS).toISOString();
  const ip = getClientIp(req);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;

  let sessionId = null;
  try {
    const { rows } = await query(
      `INSERT INTO employee_sessions (
        profile_id, employee_id, employee_name, actor_email, team_id,
        status, login_at, last_activity_at, expires_at, ip_address, user_agent
      ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $6, $7, $8, $9)
      RETURNING id`,
      [
        req.user.id,
        req.user.employee_id || null,
        req.user.full_name || req.user.email,
        req.user.email,
        req.user.team_id || null,
        now.toISOString(),
        expiresAt,
        ip,
        userAgent,
      ]
    );
    sessionId = rows[0]?.id || null;

    await query(
      `UPDATE profiles SET last_login_at = $1, last_activity_at = $1 WHERE id = $2`,
      [now.toISOString(), req.user.id]
    );
  } catch {
    // Graceful fallback if phase25 migration hasn't been applied yet
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'login',
    entityType: 'auth',
    entityId: req.user.id,
    details: { session_id: sessionId, user_agent: userAgent },
    ip,
  });

  res.json({
    session_id: sessionId,
    expires_at: expiresAt,
    timeout_minutes: SESSION_TIMEOUT_MINUTES,
    must_change_password: req.user.must_change_password,
  });
});

// Backward-compatible alias used by older clients
router.post('/log-login', requireAuth, async (req, res) => {
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'login',
    entityType: 'auth',
    entityId: req.user.id,
    ip: getClientIp(req),
  });
  res.json({ success: true });
});

// Record failed login attempts (rate-limited by authLimiter in server/index.js)
router.post('/log-failed-login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 160);
  const reason = String(req.body?.reason || 'Invalid credentials').slice(0, 200);
  const ip = getClientIp(req);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
  const now = new Date().toISOString();

  try {
    await query(
      `INSERT INTO employee_sessions (
        actor_email, employee_name, status, login_at, last_activity_at,
        expires_at, duration_seconds, ip_address, user_agent, failure_reason
      ) VALUES ($1, $2, 'failed', $3, $3, $3, 0, $4, $5, $6)`,
      [
        email || null,
        email || 'Unknown',
        now,
        ip,
        userAgent,
        reason,
      ]
    );
  } catch {
    // ignore if table not migrated yet
  }

  await logAudit({
    actorEmail: email || null,
    action: 'login_failed',
    entityType: 'auth',
    entityId: email || null,
    reason,
    ip,
  });

  res.json({ recorded: true });
});

// Sliding 1-hour inactivity heartbeat — keeps active employees signed in, expires inactive ones.
// Exported for unit testing transient AWS RDS error resilience.
export async function handleSessionHeartbeat(req, res, { dbQuery = query, auditLogger = logAudit } = {}) {
  const sessionId = req.body?.session_id;
  if (!sessionId) {
    return res.json({ active: true, timeout_minutes: SESSION_TIMEOUT_MINUTES });
  }

  let sess = null;
  try {
    const { rows } = await dbQuery(
      `SELECT id, profile_id, status, login_at, expires_at
       FROM employee_sessions
       WHERE id = $1 AND profile_id = $2
       LIMIT 1`,
      [sessionId, req.user.id]
    );
    sess = rows[0] ?? null;
  } catch (err) {
    console.error('[auth] Session heartbeat lookup failed (transient DB error):', err?.message || err);
    return res.status(503).json({
      error: 'Temporary database error while checking session',
      code: 'DB_UNAVAILABLE',
      retryable: true,
    });
  }

  if (!sess) {
    return res.json({ active: true, timeout_minutes: SESSION_TIMEOUT_MINUTES });
  }

  const now = new Date();
  if (sess.status === 'revoked') {
    return res.status(401).json({
      error: 'Your session was revoked by an administrator.',
      code: 'SESSION_REVOKED',
    });
  }

  if (sess.status !== 'active' || new Date(sess.expires_at).getTime() <= now.getTime()) {
    if (sess.status === 'active') {
      try {
        await dbQuery(
          `UPDATE employee_sessions
           SET status = 'expired', logout_at = $1, duration_seconds = $2
           WHERE id = $3`,
          [now.toISOString(), computeDurationSeconds(sess.login_at, now), sess.id]
        );

        await auditLogger({
          actorEmail: req.user.email,
          actorRole: req.user.role,
          action: 'session_expired',
          entityType: 'auth',
          entityId: sess.id,
          reason: '1-hour inactivity timeout',
          ip: getClientIp(req),
        });
      } catch (err) {
        console.error('[auth] Failed to persist expired session state:', err?.message || err);
      }
    }

    return res.status(401).json({
      error: 'Your session expired after 1 hour of inactivity. Please sign in again.',
      code: 'SESSION_EXPIRED',
    });
  }

  const nextExpiry = new Date(now.getTime() + SESSION_TIMEOUT_MS).toISOString();
  try {
    await Promise.all([
      dbQuery(
        `UPDATE employee_sessions
         SET last_activity_at = $1, expires_at = $2
         WHERE id = $3`,
        [now.toISOString(), nextExpiry, sess.id]
      ),
      dbQuery(
        `UPDATE profiles SET last_activity_at = $1 WHERE id = $2`,
        [now.toISOString(), req.user.id]
      ),
    ]);
  } catch (err) {
    console.error('[auth] Session heartbeat update failed (transient DB error):', err?.message || err);
    return res.status(503).json({
      error: 'Temporary database error while refreshing session',
      code: 'DB_UNAVAILABLE',
      retryable: true,
    });
  }

  return res.json({ active: true, expires_at: nextExpiry, timeout_minutes: SESSION_TIMEOUT_MINUTES });
}

router.post('/session/heartbeat', requireAuth, (req, res) => handleSessionHeartbeat(req, res));

// Explicit inactivity expiration endpoint called by client idle timer
router.post('/session/expire', requireAuth, async (req, res) => {
  const sessionId = req.body?.session_id;
  const now = new Date();

  if (sessionId) {
    try {
      const { rows } = await query(
        `SELECT id, login_at, status
         FROM employee_sessions
         WHERE id = $1 AND profile_id = $2
         LIMIT 1`,
        [sessionId, req.user.id]
      );
      const sess = rows[0] ?? null;

      if (sess && sess.status === 'active') {
        await query(
          `UPDATE employee_sessions
           SET status = 'expired', logout_at = $1, duration_seconds = $2
           WHERE id = $3`,
          [now.toISOString(), computeDurationSeconds(sess.login_at, now), sess.id]
        );
      }
    } catch {
      // ignore if session lookup fails during expiration
    }
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'session_expired',
    entityType: 'auth',
    entityId: sessionId || req.user.id,
    reason: '1-hour inactivity timeout',
    ip: getClientIp(req),
  });

  res.json({ expired: true });
});

// Explicit logout session closure
router.post('/session/logout', requireAuth, async (req, res) => {
  const sessionId = req.body?.session_id;
  const now = new Date();

  if (sessionId) {
    try {
      const { rows } = await query(
        `SELECT id, login_at, status
         FROM employee_sessions
         WHERE id = $1 AND profile_id = $2
         LIMIT 1`,
        [sessionId, req.user.id]
      );
      const sess = rows[0] ?? null;

      if (sess && sess.status === 'active') {
        await query(
          `UPDATE employee_sessions
           SET status = 'logged_out', logout_at = $1, duration_seconds = $2
           WHERE id = $3`,
          [now.toISOString(), computeDurationSeconds(sess.login_at, now), sess.id]
        );
      }
    } catch {
      // ignore if session lookup fails during logout
    }
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'logout',
    entityType: 'auth',
    entityId: sessionId || req.user.id,
    ip: getClientIp(req),
  });

  res.json({ success: true });
});

// First-login mandatory password setup (clears must_change_password)
router.post('/complete-password-setup', requireAuth, validateBody(passwordSetupSchema), async (req, res) => {
  const { password } = req.body;
  const { error } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, { password });
  if (error) {
    return res.status(400).json({ error: error.message, code: 'PASSWORD_UPDATE_FAILED' });
  }

  await query(
    `UPDATE profiles SET must_change_password = false, updated_at = $1 WHERE id = $2`,
    [new Date().toISOString(), req.user.id]
  );

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'password_setup_completed',
    entityType: 'profile',
    entityId: req.user.id,
    ip: getClientIp(req),
  });

  res.json({ success: true });
});

export default router;
