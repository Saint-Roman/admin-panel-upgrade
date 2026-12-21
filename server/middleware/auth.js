import { supabaseAnon } from '../config/supabase.js';
import { query } from '../config/db.js';

export const SESSION_TIMEOUT_MINUTES = 60;

export const ALL_PERMISSION_KEYS = [
  { key: 'dashboard.view', label: 'View Dashboard', group: 'Overview' },
  { key: 'orders.view', label: 'View Orders', group: 'Orders' },
  { key: 'orders.edit', label: 'Update Orders', group: 'Orders' },
  { key: 'orders.override', label: 'Manual Order Status Override', group: 'Orders' },
  { key: 'products.view', label: 'View Products & Categories', group: 'Catalogue' },
  { key: 'products.edit', label: 'Create/Edit Products', group: 'Catalogue' },
  { key: 'inventory.view', label: 'View Inventory & Warehouse', group: 'Inventory' },
  { key: 'inventory.adjust', label: 'Adjust Stock & Transfers', group: 'Inventory' },
  { key: 'shipping.manage', label: 'Manage Shipping & NDR', group: 'Fulfilment' },
  { key: 'returns.manage', label: 'Manage Returns & QC', group: 'Fulfilment' },
  { key: 'refunds.create', label: 'Initiate Refunds', group: 'Finance' },
  { key: 'refunds.approve', label: 'Approve High-Value Refunds', group: 'Finance' },
  { key: 'finance.view', label: 'View Finance', group: 'Finance' },
  { key: 'finance.reconcile', label: 'Reconcile Settlements', group: 'Finance' },
  { key: 'customers.view', label: 'View Customers & CRM', group: 'Customers' },
  { key: 'customers.edit', label: 'Edit & Merge Customers', group: 'Customers' },
  { key: 'customers.view_pii', label: 'View Unmasked Customer PII', group: 'Customers' },
  { key: 'marketing.manage', label: 'Marketing, Campaigns, Coupons & Carts', group: 'Growth' },
  { key: 'support.manage', label: 'Manage Support Tickets', group: 'Support' },
  { key: 'cms.manage', label: 'Manage CMS (Banners, FAQs, Blog, Media)', group: 'Content' },
  { key: 'ai.use', label: 'Use AI Control Center', group: 'AI' },
  { key: 'reports.view', label: 'View Reports', group: 'Analytics' },
  { key: 'reports.export', label: 'Export Reports', group: 'Analytics' },
  { key: 'notifications.view', label: 'View Stock Notifications', group: 'System' },
  { key: 'audit.view', label: 'View Audit Logs', group: 'Governance' },
  { key: 'team.manage', label: 'Manage Teams & Employees', group: 'Governance' },
  { key: 'settings.manage', label: 'Manage Store Settings', group: 'Governance' },
];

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

export function resolveUserPermissions(profile) {
  if (!profile) return [];
  if (profile.role === 'super_admin' || profile.role === 'admin') {
    return ['*'];
  }
  if (Array.isArray(profile.custom_permissions) && profile.custom_permissions.length > 0) {
    return profile.custom_permissions;
  }
  return getPermissionsForRole(profile.role);
}

export function hasPermission(user, permissionKey) {
  const perms = user?.permissions ?? getPermissionsForRole(user?.role);
  return perms.includes('*') || perms.includes(permissionKey);
}

// Verifies the Supabase access token sent from the admin frontend and attaches staff
// profile + role + effective permissions to req. Blocks non-staff and deactivated accounts.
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

  let profile = null;
  try {
    const { rows } = await query('SELECT * FROM profiles WHERE id = $1 LIMIT 1', [data.user.id]);
    profile = rows[0] ?? null;
  } catch (profileError) {
    console.error('[auth] Staff profile lookup failed:', profileError?.message || profileError);
    return res.status(500).json({ error: 'Failed to verify staff profile', code: 'AUTH_LOOKUP_FAILED' });
  }

  if (!profile) {
    return res.status(403).json({
      error: 'Admin staff account required. Storefront customer accounts cannot access the admin API.',
      code: 'FORBIDDEN_NON_STAFF',
    });
  }

  if (profile.is_active === false || profile.employment_status === 'terminated') {
    return res.status(403).json({
      error: 'Your employee account has been deactivated. Contact a Super Admin.',
      code: 'ACCOUNT_DEACTIVATED',
    });
  }

  const permissions = resolveUserPermissions(profile);

  req.user = {
    ...data.user,
    role: profile.role,
    full_name: profile.full_name ?? null,
    employee_id: profile.employee_id ?? null,
    team_id: profile.team_id ?? null,
    designation: profile.designation ?? null,
    is_active: profile.is_active !== false,
    must_change_password: Boolean(profile.must_change_password),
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
