import { supabaseAdmin } from '../config/supabase.js';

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

    await supabaseAdmin.from('audit_logs').insert({
      actor_email: actorEmail || null,
      action,
      entity_type: entityType,
      entity_id: entityId != null ? String(entityId) : null,
      details: Object.keys(mergedDetails).length > 0 ? mergedDetails : null,
    });
  } catch {
    // swallow — logging must never break the underlying request
  }
}
