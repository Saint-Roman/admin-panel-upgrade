import { query } from '../config/db.js';

// Fire-and-forget — an audit log failure should never break the actual action it's logging.
export async function logAudit({
  actorEmail,
  actorRole,
  action,
  entityType,
  entityId,
  details,
  before,
  after,
  reason,
  ip,
}) {
  try {
    const mergedDetails = {
      ...(details && typeof details === 'object' ? details : details ? { note: details } : {}),
      ...(actorRole ? { actor_role: actorRole } : {}),
      ...(reason ? { reason } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(ip ? { ip } : {}),
    };

    const detailsJson = Object.keys(mergedDetails).length > 0 ? JSON.stringify(mergedDetails) : null;
    await query(
      `INSERT INTO audit_logs (actor_email, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        actorEmail || null,
        action,
        entityType,
        entityId != null ? String(entityId) : null,
        detailsJson,
      ]
    );
  } catch {
    // swallow — logging must never break the underlying request
  }
}
