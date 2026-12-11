import { supabaseAnon, supabaseAdmin } from '../config/supabase.js';

export const ROLE_PERMISSIONS = {
  super_admin: ['*'],
  admin: ['*'],
  manager: [
    'dashboard.view',
    'orders.view', 'orders.edit', 'orders.override',
    'products.view', 'products.edit',
    'inventory.view', 'inventory.adjust',
    'shipping.manage', 'returns.manage', 'refunds.create',
    'customers.view', 'customers.edit', 'customers.view_pii',
    'marketing.manage', 'support.manage', 'cms.manage',
    'ai.use', 'reports.view', 'reports.export', 'notifications.view',
  ],
  catalogue: [
    'dashboard.view',
    'products.view', 'products.edit',
    'inventory.view', 'cms.manage', 'ai.use', 'notifications.view',
  ],
  warehouse: [
    'dashboard.view',
    'orders.view', 'orders.edit',
    'products.view',
    'inventory.view', 'inventory.adjust',
    'shipping.manage', 'returns.manage', 'notifications.view',
  ],
  marketing: [
    'dashboard.view',
    'products.view',
    'customers.view',
    'marketing.manage', 'cms.manage', 'ai.use', 'reports.view', 'notifications.view',
  ],
  finance: [
    'dashboard.view',
    'orders.view',
    'returns.manage', 'refunds.create', 'refunds.approve',
    'finance.view', 'finance.reconcile',
    'reports.view', 'reports.export', 'notifications.view',
  ],
  support: [
    'dashboard.view',
    'orders.view',
    'returns.manage',
    'customers.view', 'customers.view_pii',
    'support.manage', 'notifications.view',
  ],
  analyst: [
    'dashboard.view',
    'orders.view', 'products.view', 'inventory.view',
    'finance.view', 'reports.view', 'notifications.view',
  ],
  vendor: [
    'dashboard.view',
    'products.view', 'inventory.view', 'notifications.view',
  ],
};

export function getPermissionsForRole(role) {
  return ROLE_PERMISSIONS[role] ?? [];
}

export function hasPermission(user, permissionKey) {
  const perms = user?.permissions ?? getPermissionsForRole(user?.role);
  return perms.includes('*') || perms.includes(permissionKey);
}

// Verifies the Supabase access token sent from the admin frontend and attaches staff
// profile + role + permissions to req. Rejects storefront customers (users without a
// `profiles` row) with 403 so customer JWTs can never escalate to admin access.
export async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing bearer token', code: 'UNAUTHORIZED' });
  }

  const { data, error } = await supabaseAnon.auth.getUser(token);

  if (error || !data?.user) {
    return res.status(401).json({ error: 'Invalid or expired session', code: 'UNAUTHORIZED' });
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('id, role, full_name')
    .eq('id', data.user.id)
    .maybeSingle();

  if (profileError) {
    return res.status(500).json({ error: 'Failed to verify staff profile', code: 'AUTH_LOOKUP_FAILED' });
  }

  if (!profile) {
    return res.status(403).json({
      error: 'Admin staff account required. Storefront customer accounts cannot access the admin API.',
      code: 'FORBIDDEN_NON_STAFF',
    });
  }

  const permissions = getPermissionsForRole(profile.role);

  req.user = {
    ...data.user,
    role: profile.role,
    full_name: profile.full_name ?? null,
    permissions,
  };
  next();
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    const role = req.user?.role;
    const isSuperAdminAllowed = role === 'super_admin' && allowedRoles.includes('admin');
    if (!role || (!allowedRoles.includes(role) && !isSuperAdminAllowed)) {
      return res.status(403).json({
        error: 'Insufficient permissions for this action',
        code: 'FORBIDDEN',
      });
    }
    next();
  };
}

export function requirePermission(...requiredKeys) {
  return (req, res, next) => {
    const allowed = requiredKeys.some((key) => hasPermission(req.user, key));
    if (!allowed) {
      return res.status(403).json({
        error: 'Insufficient permissions for this action',
        code: 'FORBIDDEN',
      });
    }
    next();
  };
}
