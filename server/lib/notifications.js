import { supabaseAdmin } from '../config/supabase.js';

// Shared deduplicated Admin Notification emitter (Person 3 -> All Modules).
export async function createAdminNotification({
  dedupKey,
  category,
  severity = 'info',
  title,
  message,
  entityType = null,
  entityId = null,
  linkPath = null,
  targetRoles = ['admin', 'super_admin', 'manager'],
}) {
  try {
    const payload = {
      dedup_key: dedupKey || null,
      category,
      severity,
      title,
      message,
      entity_type: entityType,
      entity_id: entityId != null ? String(entityId) : null,
      link_path: linkPath,
      target_roles: targetRoles,
      is_read: false,
      is_resolved: false,
      updated_at: new Date().toISOString(),
    };

    if (dedupKey) {
      await supabaseAdmin
        .from('admin_notifications')
        .upsert(payload, { onConflict: 'dedup_key', ignoreDuplicates: true });
    } else {
      await supabaseAdmin.from('admin_notifications').insert(payload);
    }
  } catch {
    // Non-blocking: notification persistence must not abort commerce transactions.
  }
}
