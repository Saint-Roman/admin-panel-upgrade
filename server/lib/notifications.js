import { supabaseAdmin } from '../config/supabase.js';

// Business rule: notify administrators ONLY when available stock falls strictly below 50 units.
export const LOW_STOCK_THRESHOLD = 50;

export function computeAvailableStock(variant) {
  const onHand = Number(variant?.stock_quantity ?? 0);
  const reserved = Number(variant?.reserved_quantity ?? 0);
  return Math.max(0, onHand - reserved);
}

// Pure transition evaluator — deterministic and directly unit-testable for 50 / 49 / 48 / 20 / 50.
export function evaluateStockAlertTransition({ available, existingAlert, nextMessage, nextSeverity }) {
  if (available >= LOW_STOCK_THRESHOLD) {
    if (existingAlert && !existingAlert.is_resolved) {
      return { action: 'resolve' };
    }
    return { action: 'none' };
  }

  // available < 50
  if (!existingAlert) {
    return { action: 'insert' };
  }
  if (existingAlert.is_resolved) {
    return { action: 'reactivate' };
  }
  if (existingAlert.message !== nextMessage || existingAlert.severity !== nextSeverity) {
    return { action: 'refresh_metadata' };
  }
  return { action: 'keep' };
}

export function buildStockAlertContent(variant) {
  const available = computeAvailableStock(variant);
  const productName = variant?.product?.name || 'Unknown Product';
  const sku = variant?.sku || variant?.product?.sku || 'NO-SKU';
  const variantLabel = [variant?.size, variant?.color].filter(Boolean).join(' / ');
  const severity = available === 0 ? 'critical' : 'warning';
  const title = available === 0 ? `Out of stock: ${productName}` : `Low stock: ${productName}`;
  const message = `${productName}${variantLabel ? ` (${variantLabel})` : ''} · SKU: ${sku} · ${available} available`;

  return {
    dedupKey: `low-stock-50:${variant.id}`,
    productName,
    sku,
    variantLabel,
    available,
    severity,
    title,
    message,
    linkPath: `/inventory?search=${encodeURIComponent(sku !== 'NO-SKU' ? sku : productName)}`,
  };
}

// Reconciles real `product_variants` inventory against persisted `admin_notifications` rows.
// - Stock >= 50: resolves any active alert (or creates none).
// - Stock < 50: creates/reactivates one unread alert on threshold crossing; never duplicates
//   while remaining below 50; updates displayed stock count without resetting `is_read`.
export async function syncLowStockNotifications() {
  const [{ data: variants, error: varErr }, { data: existingRows, error: notifErr }] = await Promise.all([
    supabaseAdmin
      .from('product_variants')
      .select('id, sku, size, color, stock_quantity, reserved_quantity, product:products(id, name, sku, status)'),
    supabaseAdmin
      .from('admin_notifications')
      .select('id, dedup_key, category, severity, title, message, entity_id, link_path, is_read, is_resolved, created_at, updated_at')
      .eq('category', 'low_stock'),
  ]);

  if (varErr) throw new Error(varErr.message);
  if (notifErr) throw new Error(notifErr.message);

  const existingByKey = new Map();
  for (const row of existingRows ?? []) {
    if (row.dedup_key) existingByKey.set(row.dedup_key, row);
  }

  const now = new Date().toISOString();
  const variantById = new Map();
  const seenKeys = new Set();

  for (const variant of variants ?? []) {
    // Skip archived products if status is present and archived
    if (variant.product?.status === 'archived') continue;

    variantById.set(String(variant.id), variant);
    const info = buildStockAlertContent(variant);
    seenKeys.add(info.dedupKey);
    const existing = existingByKey.get(info.dedupKey) || null;

    const decision = evaluateStockAlertTransition({
      available: info.available,
      existingAlert: existing,
      nextMessage: info.message,
      nextSeverity: info.severity,
    });

    if (decision.action === 'insert') {
      await supabaseAdmin.from('admin_notifications').insert({
        dedup_key: info.dedupKey,
        category: 'low_stock',
        severity: info.severity,
        title: info.title,
        message: info.message,
        entity_type: 'product_variant',
        entity_id: String(variant.id),
        link_path: info.linkPath,
        target_roles: ['admin', 'super_admin', 'manager', 'warehouse'],
        is_read: false,
        is_resolved: false,
        created_at: now,
        updated_at: now,
      });
    } else if (decision.action === 'reactivate') {
      await supabaseAdmin
        .from('admin_notifications')
        .update({
          severity: info.severity,
          title: info.title,
          message: info.message,
          link_path: info.linkPath,
          is_read: false,
          is_resolved: false,
          created_at: now,
          updated_at: now,
        })
        .eq('id', existing.id);
    } else if (decision.action === 'refresh_metadata') {
      await supabaseAdmin
        .from('admin_notifications')
        .update({
          severity: info.severity,
          title: info.title,
          message: info.message,
          link_path: info.linkPath,
          updated_at: now,
        })
        .eq('id', existing.id);
    } else if (decision.action === 'resolve') {
      await supabaseAdmin
        .from('admin_notifications')
        .update({
          is_resolved: true,
          is_read: true,
          updated_at: now,
        })
        .eq('id', existing.id);
    }
  }

  // Resolve alerts whose variants were deleted or archived
  for (const row of existingRows ?? []) {
    if (!row.is_resolved && row.dedup_key && !seenKeys.has(row.dedup_key)) {
      await supabaseAdmin
        .from('admin_notifications')
        .update({ is_resolved: true, is_read: true, updated_at: now })
        .eq('id', row.id);
    }
  }

  // Fetch final active unresolved low-stock notifications
  const { data: activeRows, error: finalErr } = await supabaseAdmin
    .from('admin_notifications')
    .select('id, category, severity, title, message, entity_id, link_path, target_roles, is_read, is_resolved, created_at, updated_at')
    .eq('category', 'low_stock')
    .eq('is_resolved', false)
    .order('created_at', { ascending: false });

  if (finalErr) throw new Error(finalErr.message);

  return (activeRows ?? []).map((row) => {
    const v = row.entity_id ? variantById.get(String(row.entity_id)) : null;
    const available = v ? computeAvailableStock(v) : null;
    const productName = v?.product?.name || row.title.replace(/^(Low stock|Out of stock):\s*/i, '');
    const sku = v?.sku || v?.product?.sku || '—';
    const variantLabel = v ? [v.size, v.color].filter(Boolean).join(' / ') : '';

    return {
      id: row.id,
      persisted: true,
      type: 'low_stock',
      severity: row.severity,
      title: row.title,
      message: row.message,
      productName,
      sku,
      variantLabel,
      availableStock: available,
      threshold: LOW_STOCK_THRESHOLD,
      linkPath: row.link_path || '/inventory',
      targetRoles: row.target_roles,
      isRead: Boolean(row.is_read),
      createdAt: row.created_at,
    };
  });
}

// Preserved signature for cross-module compatibility — ignores non-stock events per Stock-Alert-Only policy.
export async function createAdminNotification(payload) {
  if (payload?.category !== 'low_stock') return;
  try {
    await syncLowStockNotifications();
  } catch {
    // Non-blocking
  }
}
