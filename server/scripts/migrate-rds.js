import fs, { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const allFiles = [
  '../supabase/schema.sql',
  '../supabase/phase2_catalog.sql',
  '../supabase/phase3_inventory.sql',
  '../supabase/phase3_orders.sql',
  '../supabase/phase3_cms.sql',
  '../supabase/phase4_customers.sql',
  '../supabase/phase4_returns.sql',
  '../supabase/phase5_coupons.sql',
  '../supabase/phase5_reports.sql',
  '../supabase/phase5_support.sql',
  '../supabase/phase5_audit_logs.sql',
  '../supabase/phase5_cms_content.sql',
  '../supabase/phase5_maintenance_mode.sql',
  '../supabase/phase5_influencers.sql',
  '../supabase/phase6_marketing.sql',
  '../supabase/phase6_shipping.sql',
  '../supabase/phase6_crm.sql',
  '../supabase/phase6_banner_image.sql',
  '../supabase/phase6_media.sql',
  '../supabase/phase7_barcode_labels.sql',
  '../supabase/phase8_product_specifications.sql',
  '../supabase/phase9_order_payment_method.sql',
  '../supabase/phase10_checkout_schema_gaps.sql',
  '../supabase/phase11_orders_ops.sql',
  '../supabase/phase12_testimonials.sql',
  '../supabase/phase13_support_tickets.sql',
  '../supabase/phase14_whatsapp.sql',
  '../supabase/phase15_inventory_automation.sql',
  '../supabase/phase16_abandoned_carts.sql',
  '../supabase/phase17_customer_account_linking.sql',
  '../supabase/phase18_product_media_reviews.sql',
  '../supabase/phase19_product_short_description.sql',
  '../supabase/phase19_newsletter.sql',
  '../supabase/phase20_product_variant_cup_size.sql',
  '../supabase/phase20_store_contact.sql',
  '../supabase/phase21_delivery_estimate.sql',
  // Member 1 migrations
  '../supabase/phase22_m1_payments_razorpay.sql',
  '../supabase/phase23_m1_shipping_ndr_rto.sql',
  '../supabase/phase24_m1_returns_qc_finance.sql',
  // Member 2 migrations
  '../supabase/phase22_m2_inventory_atomic_ledger.sql',
  '../supabase/phase23_m2_procurement_warehouses.sql',
  '../supabase/phase24_m2_recently_viewed_wishlist.sql',
  '../supabase/phase25_m2_extras.sql',
  // Member 3 migrations
  '../supabase/phase22_m3_security_rls_rbac.sql',
  '../supabase/phase23_m3_notifications_consent_crm.sql',
  '../supabase/phase24_m3_support_sla_cms.sql',
  '../supabase/phase25_m3_employee_management.sql',
  '../supabase/phase26_m3_comms_marketing_cms.sql',
  // Schema drift fix: customer_addresses table
  '../supabase/phase27_customer_addresses.sql',
];

/**
 * Strips Supabase-only constructs (auth.users foreign keys, auth.users trigger,
 * PostgREST RLS policies, auth.uid()/auth.role()/is_active_staff()) while preserving
 * all tables, enums, indexes, constraints, and business-logic PL/pgSQL functions.
 */
export function sanitizeSqlForRds(rawSql) {
  let sql = rawSql;

  // 1. Remove foreign key references to Supabase's `auth.users(id)` schema
  sql = sql.replace(
    /\s+references\s+auth\.users\s*\(\s*id\s*\)\s*(?:on\s+delete\s+(?:cascade|set\s+null|restrict))?/gi,
    ''
  );

  // 2. Remove `public.handle_new_user()` function and `on_auth_user_created` trigger on `auth.users`
  sql = sql.replace(
    /create\s+or\s+replace\s+function\s+public\.handle_new_user\s*\([\s\S]*?\$\$\s*language\s+plpgsql(?:\s+security\s+definer)?\s*;/gi,
    '-- [RDS] Stripped Supabase auth.users trigger function public.handle_new_user()'
  );
  sql = sql.replace(
    /drop\s+trigger\s+if\s+exists\s+on_auth_user_created\s+on\s+auth\.users\s*;/gi,
    '-- [RDS] Stripped drop trigger on_auth_user_created'
  );
  sql = sql.replace(
    /create\s+trigger\s+on_auth_user_created[\s\S]*?execute\s+(?:function|procedure)\s+public\.handle_new_user\s*\(\s*\)\s*;/gi,
    '-- [RDS] Stripped create trigger on_auth_user_created'
  );

  // 3. Remove `public.is_active_staff()` (depends on Supabase `auth.uid()` for PostgREST RLS)
  sql = sql.replace(
    /create\s+or\s+replace\s+function\s+public\.is_active_staff\s*\([\s\S]*?\$\$\s*;/gi,
    '-- [RDS] Stripped Supabase PostgREST helper public.is_active_staff()'
  );

  // 4. Remove `do $$ ... end $$;` blocks that exclusively create/drop PostgREST RLS policies
  sql = sql.replace(/do\s+\$\$[\s\S]*?end\s+\$\$\s*;/gi, (block) => {
    if (/\b(create\s+policy|drop\s+policy|pg_policies|auth\.role\s*\(|is_active_staff\s*\()/i.test(block)) {
      return '-- [RDS] Stripped Supabase PostgREST RLS policy DO block';
    }
    return block;
  });

  // 5. Remove standalone RLS enable / drop policy / create policy statements
  sql = sql.replace(/alter\s+table\s+[\w."]+\s+enable\s+row\s+level\s+security\s*;/gi, '');
  sql = sql.replace(/drop\s+policy\s+if\s+exists\s+[^;]+;/gi, '');
  sql = sql.replace(/create\s+policy\s+[\s\S]*?;/gi, '');

  return sql;
}

function buildSslConfig() {
  const mode = (process.env.DB_SSL ?? 'true').toLowerCase().trim();
  if (mode === 'false' || mode === '0' || mode === 'disable' || mode === 'off') {
    return false;
  }
  if (process.env.DB_SSL_CA_PATH) {
    return {
      rejectUnauthorized: true,
      ca: fs.readFileSync(process.env.DB_SSL_CA_PATH, 'utf8'),
    };
  }
  return { rejectUnauthorized: false };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const fileArgs = args.filter((a) => a !== '--dry-run');
  const files = fileArgs.length > 0 ? fileArgs : allFiles;

  if (dryRun) {
    let issues = 0;
    let fnCount = 0;
    for (const file of files) {
      const fullPath = path.join(__dirname, file);
      const raw = readFileSync(fullPath, 'utf8');
      const cleaned = sanitizeSqlForRds(raw);
      const activeLines = cleaned
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');

      const forbidden = activeLines.match(/\b(auth\.users|auth\.uid|auth\.role|is_active_staff|on_auth_user_created)\b/gi);
      if (forbidden) {
        console.error(`[dry-run] Remaining Supabase reference in ${file}: ${[...new Set(forbidden)].join(', ')}`);
        issues += 1;
      }
      const fns = activeLines.match(/create\s+or\s+replace\s+function\s+[\w.]+/gi) || [];
      fnCount += fns.length;
    }
    console.log(`[dry-run] Checked ${files.length} SQL files. Preserved ${fnCount} business-logic functions. Issues: ${issues}.`);
    process.exit(issues > 0 ? 1 : 0);
  }

  const [{ default: pg }, { default: dotenv }] = await Promise.all([
    import('pg'),
    import('dotenv'),
  ]);
  dotenv.config({ path: path.join(__dirname, '../.env') });

  if (!process.env.DATABASE_URL) {
    console.error('[migrate:rds] DATABASE_URL is not set in server/.env.');
    process.exit(1);
  }

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: buildSslConfig(),
  });

  await client.connect();
  try {
    for (const file of files) {
      const fullPath = path.join(__dirname, file);
      const rawSql = readFileSync(fullPath, 'utf8');
      const rdsSql = sanitizeSqlForRds(rawSql);
      console.log(`[migrate:rds] Running ${file}...`);
      await client.query(rdsSql);
      console.log(`[migrate:rds] Done: ${file}`);
    }
    console.log('[migrate:rds] AWS RDS migration complete.');
  } finally {
    await client.end();
  }
}
