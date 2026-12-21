import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load server/.env BEFORE importing server/config/db.js so DATABASE_URL and DB_SSL
// are populated before the pg.Pool is instantiated.
dotenv.config({ path: path.join(__dirname, '../.env') });

const REQUIRED_PHASE1_TABLES = [
  'profiles',
  'teams',
  'employee_sessions',
  'audit_logs',
  'settings',
  'admin_notifications',
];

const REQUIRED_FUNCTIONS = [
  'decrement_stock',
  'increment_coupon_usage',
  'reserve_variant_stock',
  'release_variant_stock',
  'commit_variant_stock',
  'adjust_variant_stock',
  'record_return_disposition',
];

function sanitizeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  // Defensive redaction: never leak connection URIs or credentials in error output.
  return raw.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]');
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('[verify:rds] FAIL: DATABASE_URL is not set in server/.env.');
    process.exit(1);
  }

  const { pool } = await import('../config/db.js');

  const issues = [];
  const warnings = [];
  let client;

  try {
    client = await pool.connect();

    // Enforce read-only at the PostgreSQL transaction level — any write would be rejected by the DB engine.
    await client.query('BEGIN TRANSACTION READ ONLY');

    // 1. Connectivity check
    const connRes = await client.query(
      'SELECT 1 AS ok, current_database() AS database_name, version() AS pg_version'
    );
    const conn = connRes.rows[0];
    console.log('=== 1. AWS RDS Connectivity ===');
    console.log(`Status: OK (database: ${conn.database_name})`);
    console.log(`Server: ${String(conn.pg_version).split(',')[0]}`);

    // 2. Check Phase 1 tables in public schema
    console.log('\n=== 2. Phase 1 Tables (public schema) ===');
    const tablesRes = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`
    );
    const existingTables = new Set(tablesRes.rows.map((r) => r.table_name));
    console.log(`Total public base tables found: ${existingTables.size}`);

    const presentPhase1Tables = [];
    for (const table of REQUIRED_PHASE1_TABLES) {
      if (existingTables.has(table)) {
        presentPhase1Tables.push(table);
        console.log(`  [OK]      public.${table}`);
      } else {
        console.log(`  [MISSING] public.${table}`);
        issues.push(`Missing Phase 1 table: public.${table}`);
      }
    }

    // 3. Check 7 required business-logic PostgreSQL functions
    console.log('\n=== 3. Required PostgreSQL Functions (public schema) ===');
    const fnRes = await client.query(
      `SELECT DISTINCT p.proname AS function_name
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname = ANY($1::text[])
       ORDER BY p.proname`,
      [REQUIRED_FUNCTIONS]
    );
    const existingFunctions = new Set(fnRes.rows.map((r) => r.function_name));

    for (const fn of REQUIRED_FUNCTIONS) {
      if (existingFunctions.has(fn)) {
        console.log(`  [OK]      public.${fn}()`);
      } else {
        console.log(`  [MISSING] public.${fn}()`);
        issues.push(`Missing required PostgreSQL function: public.${fn}()`);
      }
    }

    // 4. Check for any foreign keys referencing auth.users
    console.log('\n=== 4. Foreign Keys Referencing auth.users ===');
    const fkRes = await client.query(
      `SELECT
         con.conname AS constraint_name,
         src_ns.nspname AS source_schema,
         src_cls.relname AS source_table,
         tgt_ns.nspname AS target_schema,
         tgt_cls.relname AS target_table
       FROM pg_constraint con
       JOIN pg_class src_cls ON src_cls.oid = con.conrelid
       JOIN pg_namespace src_ns ON src_ns.oid = src_cls.relnamespace
       JOIN pg_class tgt_cls ON tgt_cls.oid = con.confrelid
       JOIN pg_namespace tgt_ns ON tgt_ns.oid = tgt_cls.relnamespace
       WHERE con.contype = 'f'
         AND tgt_ns.nspname = 'auth'
         AND tgt_cls.relname = 'users'
       ORDER BY src_ns.nspname, src_cls.relname, con.conname`
    );

    if (fkRes.rows.length === 0) {
      console.log('  [OK] None found.');
    } else {
      for (const fk of fkRes.rows) {
        const desc = `${fk.source_schema}.${fk.source_table} (${fk.constraint_name}) -> ${fk.target_schema}.${fk.target_table}`;
        console.log(`  [ISSUE] ${desc}`);
        issues.push(`Foreign key references auth.users: ${desc}`);
      }
    }

    // 5. Check for Supabase-specific triggers (handle_new_user, on_auth_user_created, auth.users)
    console.log('\n=== 5. Supabase-Specific Triggers ===');
    const trigRes = await client.query(
      `SELECT
         n.nspname AS table_schema,
         c.relname AS table_name,
         t.tgname AS trigger_name,
         pn.nspname AS function_schema,
         p.proname AS function_name,
         p.prosrc AS function_source
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace pn ON pn.oid = p.pronamespace
       WHERE NOT t.tgisinternal
         AND n.nspname IN ('public', 'auth')
       ORDER BY n.nspname, c.relname, t.tgname`
    );

    const supabaseTriggers = trigRes.rows.filter((tr) => {
      const combined = `${tr.table_schema}.${tr.table_name} ${tr.trigger_name} ${tr.function_schema}.${tr.function_name} ${tr.function_source || ''}`;
      return /handle_new_user|on_auth_user_created|auth\.users|auth\.uid\(|auth\.role\(/i.test(combined);
    });

    if (supabaseTriggers.length === 0) {
      console.log('  [OK] No Supabase-specific triggers found on public/auth tables.');
    } else {
      for (const tr of supabaseTriggers) {
        const desc = `${tr.trigger_name} on ${tr.table_schema}.${tr.table_name} -> ${tr.function_schema}.${tr.function_name}()`;
        console.log(`  [WARN] ${desc}`);
        warnings.push(`Supabase-specific trigger present: ${desc}`);
      }
    }

    // 6. Verify each present Phase 1 table can be queried successfully
    console.log('\n=== 6. Phase 1 Table Read Queries ===');
    for (const table of presentPhase1Tables) {
      try {
        // Table name comes strictly from the hardcoded REQUIRED_PHASE1_TABLES allowlist.
        const countRes = await client.query(`SELECT COUNT(*)::int AS row_count FROM public."${table}"`);
        console.log(`  [OK]      public.${table} (rows: ${countRes.rows[0].row_count})`);
      } catch (err) {
        const msg = sanitizeErrorMessage(err);
        console.log(`  [FAIL]    public.${table}: ${msg}`);
        issues.push(`Failed to query public.${table}: ${msg}`);
      }
    }

    // Roll back the read-only transaction (no writes were ever executed)
    await client.query('ROLLBACK');

    // 7. Summary report
    console.log('\n=== 7. Verification Summary ===');
    if (issues.length === 0 && warnings.length === 0) {
      console.log('ALL CHECKS PASSED: AWS RDS is ready for Phase 1.');
      process.exitCode = 0;
    } else {
      if (issues.length > 0) {
        console.log(`Issues (${issues.length}):`);
        for (const item of issues) console.log(`  - ${item}`);
      }
      if (warnings.length > 0) {
        console.log(`Warnings (${warnings.length}):`);
        for (const item of warnings) console.log(`  - ${item}`);
      }
      process.exitCode = issues.length > 0 ? 1 : 0;
    }
  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error(`[verify:rds] Verification failed: ${sanitizeErrorMessage(err)}`);
    process.exitCode = 1;
  } finally {
    if (client) client.release();
    await pool.end().catch(() => {});
  }
}

main();
