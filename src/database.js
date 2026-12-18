import pg from 'pg';
import { supabaseRootCA } from './supabase-ca.js';

const { Pool, types } = pg;
const postgresTypes = {
  getTypeParser(oid, format) {
    if ((!format || format === 'text') && oid === 20) {
      return value => {
        const number = Number(value);
        if (!Number.isSafeInteger(number)) throw new RangeError('Database integer exceeds JavaScript precision.');
        return number;
      };
    }
    if ((!format || format === 'text') && oid === 1082) return value => value;
    return types.getTypeParser(oid, format);
  },
};

function queries(run, all) {
  return {
    run,
    all,
    async get(sql, ...args) { return (await all(sql, ...args))[0]; },
    async insert(sql, ...args) { return (await all(sql + ' RETURNING id', ...args))[0]?.id; },
  };
}

function store(read, transaction, close) {
  return {
    read,
    transaction,
    close,
    get: (sql, ...args) => read(query => query.get(sql, ...args)),
    all: (sql, ...args) => read(query => query.all(sql, ...args)),
    run: (sql, ...args) => transaction(query => query.run(sql, ...args)),
    insert: (sql, ...args) => transaction(query => query.insert(sql, ...args)),
  };
}

export function sqliteDatabase(db) {
  let tail = Promise.resolve();
  function serialize(operation) {
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  }
  const query = queries(
    (sql, ...args) => db.prepare(sql).run(...args).changes,
    (sql, ...args) => db.prepare(sql).all(...args),
  );
  return store(
    operation => serialize(() => operation(query)),
    operation => serialize(async () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await operation(query);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }),
    () => serialize(() => db.close()),
  );
}

function placeholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => '$' + ++index);
}

export function postgresDatabase(pool) {
  async function withTransaction(operation, write) {
    const client = await pool.connect();
    let unusable = false;
    try {
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query('SET LOCAL search_path TO pg_catalog, ruang_kerja');
      if (write) {
        // Match SQLite's write serialization for daily quotas, duplicate claims, and payments.
        await client.query('SELECT pg_advisory_xact_lock(172924, 373)');
      }
      const query = queries(
        async (sql, ...args) => (await client.query(placeholders(sql), args)).rowCount,
        async (sql, ...args) => (await client.query(placeholders(sql), args)).rows,
      );
      const result = await operation(query);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { unusable = true; }
      throw error;
    } finally {
      client.release(unusable);
    }
  }
  return store(operation => withTransaction(operation, false), operation => withTransaction(operation, true), () => pool.end());
}

export function openPostgres(connectionString) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL harus berupa URL PostgreSQL.');
  // Explicit TLS configuration takes precedence over TLS-related URI parameters.
  for (const option of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl']) url.searchParams.delete(option);
  const isSupabase = /^(?:[a-z0-9-]+\.pooler\.supabase\.(?:com|co)|db\.[a-z0-9]+\.supabase\.co)$/i.test(url.hostname);
  const pool = new Pool({
    connectionString: url.href,
    ssl: isSupabase ? { ca: supabaseRootCA, rejectUnauthorized: true } : { rejectUnauthorized: true },
    types: postgresTypes,
    max: 1,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 5000,
    allowExitOnIdle: true,
  });
  pool.on('error', error => console.error('Koneksi PostgreSQL terputus.', error.code || error.name));
  return postgresDatabase(pool);
}
