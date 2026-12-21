import { query } from '../config/db.js';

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
  const [variantsRes, existingRes] = await Promise.all([
    query(
      `SELECT pv.id, pv.sku, pv.size, pv.color, pv.stock_quantity, pv.reserved_quantity,
              p.id AS product_id, p.name AS product_name, p.sku AS product_sku, p.status AS product_status
       FROM product_variants pv
       LEFT JOIN products p ON p.id = pv.product_id`
    ),
    query(
      `SELECT id, dedup_key, category, severity, title, message, entity_id, link_path,
              is_read, is_resolved, created_at, updated_at
       FROM admin_notifications
       WHERE category = 'low_stock'`
    ),
  ]);

  const variants = (variantsRes.rows ?? []).map((row) => ({
    id: row.id,
    sku: row.sku,
    size: row.size,
    color: row.color,
    stock_quantity: row.stock_quantity,
    reserved_quantity: row.reserved_quantity,
    product: row.product_id
      ? {
          id: row.product_id,
          name: row.product_name,
          sku: row.product_sku,
          status: row.product_status,
        }
      : null,
  }));
  const existingRows = existingRes.rows ?? [];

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
      await query(
        `INSERT INTO admin_notifications (
          dedup_key, category, severity, title, message, entity_type, entity_id,
          link_path, target_roles, is_read, is_resolved, created_at, updated_at
        ) VALUES ($1, 'low_stock', $2, $3, $4, 'product_variant', $5, $6, $7, false, false, $8, $8)`,
        [
          info.dedupKey,
          info.severity,
          info.title,
          info.message,
          String(variant.id),
          info.linkPath,
          ['admin', 'super_admin', 'manager', 'warehouse'],
          now,
        ]
      );
    } else if (decision.action === 'reactivate') {
      await query(
        `UPDATE admin_notifications
         SET severity = $1, title = $2, message = $3, link_path = $4,
             is_read = false, is_resolved = false, created_at = $5, updated_at = $5
         WHERE id = $6`,
        [info.severity, info.title, info.message, info.linkPath, now, existing.id]
      );
    } else if (decision.action === 'refresh_metadata') {
      await query(
        `UPDATE admin_notifications
         SET severity = $1, title = $2, message = $3, link_path = $4, updated_at = $5
         WHERE id = $6`,
        [info.severity, info.title, info.message, info.linkPath, now, existing.id]
      );
    } else if (decision.action === 'resolve') {
      await query(
        `UPDATE admin_notifications
         SET is_resolved = true, is_read = true, updated_at = $1
         WHERE id = $2`,
        [now, existing.id]
      );
    }
  }

  // Resolve alerts whose variants were deleted or archived
  for (const row of existingRows) {
    if (!row.is_resolved && row.dedup_key && !seenKeys.has(row.dedup_key)) {
      await query(
        `UPDATE admin_notifications
         SET is_resolved = true, is_read = true, updated_at = $1
         WHERE id = $2`,
        [now, row.id]
      );
    }
  }

  // Fetch final active unresolved low-stock notifications
  const { rows: activeRows } = await query(
    `SELECT id, category, severity, title, message, entity_id, link_path,
            target_roles, is_read, is_resolved, created_at, updated_at
     FROM admin_notifications
     WHERE category = 'low_stock' AND is_resolved = false
     ORDER BY created_at DESC`
  );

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
