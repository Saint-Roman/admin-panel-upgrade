import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');
const DEFAULT_RDS_CA_PATH = 'certs/ap-south-1-bundle.pem';

const { DATABASE_URL, DB_SSL, DB_SSL_CA_PATH, DB_POOL_MAX } = process.env;

if (!DATABASE_URL) {
  console.warn(
    '[db] DATABASE_URL is not set — AWS RDS PostgreSQL queries will fail until server/.env is configured.'
  );
}

function resolveCaPath(caPath) {
  const target = caPath && caPath.trim() ? caPath.trim() : DEFAULT_RDS_CA_PATH;
  return path.isAbsolute(target) ? target : path.resolve(SERVER_ROOT, target);
}

function buildSslConfig() {
  const mode = (DB_SSL ?? 'true').toLowerCase().trim();
  if (mode === 'false' || mode === '0' || mode === 'disable' || mode === 'off') {
    return false;
  }

  const resolvedCaPath = resolveCaPath(DB_SSL_CA_PATH);
  if (!fs.existsSync(resolvedCaPath)) {
    throw new Error(
      `[db] AWS RDS CA bundle not found at "${resolvedCaPath}". Set DB_SSL_CA_PATH or place the official AWS RDS PEM bundle at server/${DEFAULT_RDS_CA_PATH}.`
    );
  }

  return {
    rejectUnauthorized: true,
    ca: fs.readFileSync(resolvedCaPath, 'utf8'),
  };
}

/**
 * Removes `sslmode` / `uselibpqcompat` query parameters from DATABASE_URL when an
 * explicit TLS config is passed to pg.Pool. In pg v8.22+ (pg-connection-string v2.14+),
 * leaving `sslmode=require` in connectionString overwrites the explicit `ssl` object
 * (discarding `ca`) with `{}`.
 */
function stripSslModeFromConnectionString(connStr) {
  if (!connStr) return undefined;
  try {
    const parsed = new URL(connStr);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('uselibpqcompat');
    return parsed.toString();
  } catch {
    return connStr;
  }
}

const sslConfig = DATABASE_URL ? buildSslConfig() : false;
const normalizedConnectionString = DATABASE_URL
  ? sslConfig
    ? stripSslModeFromConnectionString(DATABASE_URL)
    : DATABASE_URL
  : undefined;

export const pool = new Pool({
  connectionString: normalizedConnectionString,
  ssl: sslConfig,
  max: Number(DB_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('[db] Unexpected idle PostgreSQL client error:', err.message);
});

/**
 * Execute a parameterized SQL query against AWS RDS PostgreSQL.
 */
export async function query(text, params = []) {
  return pool.query(text, params);
}

/**
 * Execute a callback inside a single PostgreSQL transaction (BEGIN / COMMIT / ROLLBACK).
 */
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Invoke a PostgreSQL stored function (replacement for supabaseAdmin.rpc).
 */
export async function callRpc(fnName, args = []) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
    throw new Error(`Invalid RPC function name: ${fnName}`);
  }
  const placeholders = args.map((_, idx) => `$${idx + 1}`).join(', ');
  const res = await pool.query(`SELECT * FROM ${fnName}(${placeholders})`, args);
  return res.rows;
}

/**
 * Lightweight connectivity check for /api/health/db.
 */
export async function checkDbHealth() {
  if (!DATABASE_URL) {
    return { ok: false, error: 'DATABASE_URL is not configured' };
  }
  try {
    const res = await pool.query('SELECT 1 AS ok');
    return { ok: res.rows?.[0]?.ok === 1 };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export default { pool, query, withTransaction, callRpc, checkDbHealth };
