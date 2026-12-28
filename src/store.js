import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { dayLength, defaultSettings, minute, timestamp, workday, videoLink } from './domain.js';
import { sqliteDatabase } from './database.js';

const payrollScheduleColumns = `
  user_id INTEGER NOT NULL REFERENCES users(id),
  week_start TEXT NOT NULL CHECK (strftime('%w', week_start) = '1'),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  PRIMARY KEY (user_id, week_start)
`;

function migratePayrollWeekday(db) {
  const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='payroll_schedules'");
  const needsMigration = () => /weekday\s+BETWEEN\s+1\s+AND\s+5/i.test(schema.get().sql);
  if (!needsMigration()) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (needsMigration()) {
      db.exec(`
        CREATE TABLE payroll_schedules_new (${payrollScheduleColumns});
        INSERT INTO payroll_schedules_new (user_id, week_start, weekday)
          SELECT user_id, week_start, weekday FROM payroll_schedules;
        DROP TABLE payroll_schedules;
        ALTER TABLE payroll_schedules_new RENAME TO payroll_schedules;
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE NOT NULL COLLATE NOCASE,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','employee')),
      joined_day TEXT NOT NULL, archived_day TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shifts (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), day TEXT NOT NULL,
      start_at INTEGER NOT NULL, end_at INTEGER, pause_at INTEGER, break_ms INTEGER NOT NULL DEFAULT 0,
      corrected_break INTEGER, detached_at INTEGER, provisional INTEGER NOT NULL DEFAULT 0, minutes INTEGER NOT NULL, target INTEGER NOT NULL,
      rate INTEGER NOT NULL, early_reason TEXT, auto_checkout_at INTEGER,
      UNIQUE (user_id, day)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS current_shift ON shifts(user_id)
      WHERE end_at IS NULL AND detached_at IS NULL;
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), from_day TEXT NOT NULL,
      to_day TEXT NOT NULL, amount INTEGER NOT NULL, count INTEGER NOT NULL,
      paid_at INTEGER NOT NULL, actor_id INTEGER NOT NULL REFERENCES users(id), note TEXT
    );
    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY, shift_id INTEGER NOT NULL REFERENCES shifts(id), url TEXT NOT NULL,
      video_key TEXT NOT NULL, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      category TEXT, amount INTEGER NOT NULL DEFAULT 0, submitted_at INTEGER NOT NULL,
      reviewed_at INTEGER, reviewer_id INTEGER REFERENCES users(id), reason TEXT, bonus_reason TEXT,
      payment_id INTEGER REFERENCES payments(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS unique_claim ON videos(video_key) WHERE status <> 'rejected';
    CREATE INDEX IF NOT EXISTS video_shift ON videos(shift_id, status);
    CREATE TABLE IF NOT EXISTS blockers (
      id INTEGER PRIMARY KEY, shift_id INTEGER NOT NULL REFERENCES shifts(id), kind TEXT NOT NULL,
      note TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT
    );
    CREATE TABLE IF NOT EXISTS corrections (
      id INTEGER PRIMARY KEY, shift_id INTEGER NOT NULL REFERENCES shifts(id), start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL, break_minutes INTEGER NOT NULL, reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
      reviewed_at INTEGER, response TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pending_correction ON corrections(shift_id) WHERE status = 'pending';
    CREATE TABLE IF NOT EXISTS daily_requests (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), day TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('leave','early_leave','target')),
      target INTEGER, reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 300),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      response TEXT, created_at INTEGER NOT NULL, reviewed_at INTEGER, reviewer_id INTEGER REFERENCES users(id),
      CHECK ((kind = 'target' AND target IS NOT NULL AND target BETWEEN 0 AND 300)
        OR (kind <> 'target' AND target IS NULL)),
      CHECK ((status = 'pending' AND reviewed_at IS NULL AND reviewer_id IS NULL)
        OR (status <> 'pending' AND reviewed_at IS NOT NULL AND reviewer_id IS NOT NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pending_daily_request ON daily_requests(user_id, day, kind) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS daily_request_by_day ON daily_requests(day, user_id, kind, status, reviewed_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS payroll_schedules (${payrollScheduleColumns});
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), event_key TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, route TEXT NOT NULL, created_at INTEGER NOT NULL,
      read_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), endpoint TEXT UNIQUE NOT NULL,
      subscription TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_queue (
      notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
      subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
      PRIMARY KEY (notification_id, subscription_id)
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, actor_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL,
      entity TEXT NOT NULL, entity_id INTEGER NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock_accounts (
      id INTEGER PRIMARY KEY, product TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('private','sharing')),
      email TEXT NOT NULL, password TEXT NOT NULL, twofa TEXT NOT NULL DEFAULT '', code_url TEXT,
      capacity INTEGER NOT NULL CHECK (capacity >= 1), note TEXT, created_at INTEGER NOT NULL,
      added_by INTEGER NOT NULL REFERENCES users(id), archived_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS stock_account_active ON stock_accounts(product) WHERE archived_at IS NULL;
    CREATE TABLE IF NOT EXISTS stock_slots (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES stock_accounts(id),
      status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','sent')),
      buyer TEXT, sent_at INTEGER, sent_by INTEGER REFERENCES users(id),
      CHECK ((status='available' AND sent_at IS NULL AND sent_by IS NULL)
        OR (status='sent' AND sent_at IS NOT NULL AND sent_by IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS stock_slot_account ON stock_slots(account_id, status);
  `);
  if (!db.prepare('PRAGMA table_info(videos)').all().some(column => column.name === 'bonus_reason')) {
    db.exec('ALTER TABLE videos ADD COLUMN bonus_reason TEXT');
  }
  if (!db.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'archived_day')) {
    db.exec('ALTER TABLE users ADD COLUMN archived_day TEXT');
  }
  const shiftColumns = db.prepare('PRAGMA table_info(shifts)').all().map(column => column.name);
  if (!shiftColumns.includes('provisional')) {
    db.exec('ALTER TABLE shifts ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0');
  }
  if (!shiftColumns.includes('auto_checkout_at')) {
    db.exec('ALTER TABLE shifts ADD COLUMN auto_checkout_at INTEGER');
  }
  migratePayrollWeekday(db);
  return sqliteDatabase(db);
}

export async function initializeStore(db) {
  await db.transaction(async tx => {
    if (!await tx.get('SELECT key FROM settings WHERE key=?', 'business')) {
      await tx.run('INSERT INTO settings(key,value) VALUES (?,?)', 'business', JSON.stringify(defaultSettings));
    }
    if (!await tx.get('SELECT key FROM settings WHERE key=?', 'vapid')) {
      await tx.run('INSERT INTO settings(key,value) VALUES (?,?)', 'vapid', JSON.stringify(generateVAPIDKeys()));
    }
  });
}

export const getSetting = async (db, key) => JSON.parse((await db.get('SELECT value FROM settings WHERE key=?', key)).value);
export const setSetting = (db, key, value) => db.run('UPDATE settings SET value=? WHERE key=?', JSON.stringify(value), key);

export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

export function checkPassword(password, hash) {
  const [salt, digest] = hash.split(':');
  return timingSafeEqual(Buffer.from(digest, 'hex'), scryptSync(password, salt, 64));
}

export async function notify(db, userId, eventKey, title, body, route, now = Date.now()) {
  const id = await db.insert(`
    INSERT INTO notifications(user_id, event_key, title, body, route, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING
  `, userId, eventKey, title, body, route, now);
  if (id) {
    await db.run(`
      INSERT INTO push_queue(notification_id, subscription_id, next_attempt)
      SELECT ?, id, ? FROM subscriptions WHERE user_id=?
    `, id, now, userId);
  }
}

export function audit(db, user, action, entity, id, detail) {
  return db.run('INSERT INTO audit(actor_id,action,entity,entity_id,detail,at) VALUES (?,?,?,?,?,?)',
    user.id, action, entity, id, JSON.stringify(detail), Date.now());
}

export async function seedDemo(db, now = Date.now()) {
  const day = workday(now);
  const previous = workday(now - dayLength);
  const midnight = timestamp(day);
  const start = Math.max(midnight, now - 5.5 * 60 * minute);
  const earlier = Math.max(midnight, now - 10 * 60 * minute);
  const password = passwordHash('RuangKerjaDemo2026');
  await db.transaction(async tx => {
    if (await tx.get('SELECT id FROM users LIMIT 1')) return;
    const add = 'INSERT INTO users(name, username, password, role, joined_day) VALUES (?,?,?,?,?)';
    const owner = await tx.insert(add, 'Raka Pratama', 'owner', password, 'owner', previous);
    const nadia = await tx.insert(add, 'Nadia Putri', 'nadia', password, 'employee', previous);
    const dimas = await tx.insert(add, 'Dimas Saputra', 'dimas', password, 'employee', previous);
    const salsa = await tx.insert(add, 'Salsa Aulia', 'salsa', password, 'employee', previous);
    await tx.insert(add, 'Farhan Rizky', 'farhan', password, 'employee', previous);
    const addShift = `
      INSERT INTO shifts(user_id,day,start_at,end_at,break_ms,minutes,target,rate,early_reason)
      VALUES (?,?,?,?,?,480,20,500,?)
    `;
    const n = await tx.insert(addShift, nadia, day, start, null, 0, null);
    const d = await tx.insert(addShift, dimas, day, earlier, now - 10 * minute, 0, null);
    const s = await tx.insert(addShift, salsa, day, start, now - 25 * minute, 0, 'Izin pulang lebih awal');
    const p = await tx.insert(addShift, nadia, previous, timestamp(previous, '08:00'), timestamp(previous, '17:00'), 60 * minute, null);
    const insert = `
      INSERT INTO videos(shift_id,url,video_key,platform,status,category,amount,submitted_at,reviewed_at,reviewer_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `;
    for (const [shiftId, handle, counts] of [[n, 'nadia', [11, 5]], [d, 'dimas', [25, 2]], [s, 'salsa', [14, 0]], [p, 'nadia', [23, 0]]]) {
      const [approved, pending] = counts;
      for (let i = 0; i < approved + pending; i++) {
        const link = videoLink('https://www.tiktok.com/@' + handle + '/video/704617' + shiftId + String(i).padStart(6, '0'));
        const accepted = i < approved;
        const bonus = accepted && i >= 20;
        await tx.run(insert, shiftId, link.url, link.key, link.platform, accepted ? 'approved' : 'pending',
          accepted ? (bonus ? 'bonus' : 'base') : null, bonus ? 500 : 0, now - (i + 10) * minute,
          accepted ? now - i * minute : null, accepted ? owner : null);
      }
    }
    await tx.run('INSERT INTO blockers(shift_id,kind,note,created_at) VALUES (?,?,?,?)',
      n, 'Bahan konten belum tersedia', 'Menunggu foto produk untuk beberapa video.', now - 17 * minute);
    const stockInsert = `
      INSERT INTO stock_accounts(product,type,email,password,twofa,capacity,note,created_at,added_by)
      VALUES (?,?,?,?,?,?,?,?,?)
    `;
    const seedStock = async (product, type, email, password, twofa, capacity, sold) => {
      const id = await tx.insert(stockInsert, product, type, email, password, twofa, capacity, null, now - 60 * minute, owner);
      for (let i = 0; i < capacity; i++) {
        const sent = i < sold;
        await tx.run('INSERT INTO stock_slots(account_id,status,buyer,sent_at,sent_by) VALUES (?,?,?,?,?)',
          id, sent ? 'sent' : 'available', sent ? 'Pembeli ' + (i + 1) : null, sent ? now - (i + 1) * 30 * minute : null, sent ? owner : null);
      }
    };
    await seedStock('Netflix', 'sharing', 'netflix.share01@mail.com', 'NetflixShare#2026', 'JBSW Y3DP EHPK 3PXP', 5, 2);
    await seedStock('Canva Pro', 'private', 'canva.stok01@mail.com', 'CanvaPro!2026', '', 1, 0);
    await seedStock('ChatGPT Plus', 'private', 'gpt.stok01@mail.com', 'GptPlus!2026', '729104', 1, 1);
  });
}
