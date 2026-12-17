import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { dayLength, defaultSettings, minute, timestamp, workday, videoLink } from './domain.js';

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
      joined_day TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shifts (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), day TEXT NOT NULL,
      start_at INTEGER NOT NULL, end_at INTEGER, pause_at INTEGER, break_ms INTEGER NOT NULL DEFAULT 0,
      corrected_break INTEGER, detached_at INTEGER, provisional INTEGER NOT NULL DEFAULT 0, minutes INTEGER NOT NULL, target INTEGER NOT NULL,
      rate INTEGER NOT NULL, early_reason TEXT,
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
      reviewed_at INTEGER, reviewer_id INTEGER REFERENCES users(id), reason TEXT,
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
  `);
  if (!db.prepare('PRAGMA table_info(shifts)').all().some(column => column.name === 'provisional')) {
    db.exec('ALTER TABLE shifts ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0');
  }
  const read = db.prepare('SELECT value FROM settings WHERE key = ?');
  const save = db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  if (!read.get('business')) save.run('business', JSON.stringify(defaultSettings));
  if (!read.get('vapid')) save.run('vapid', JSON.stringify(generateVAPIDKeys()));
  return db;
}

export const getSetting = (db, key) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value);
export const setSetting = (db, key, value) => db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(value), key);

export function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

export function checkPassword(password, hash) {
  const [salt, digest] = hash.split(':');
  return timingSafeEqual(Buffer.from(digest, 'hex'), scryptSync(password, salt, 64));
}

export function notify(db, userId, eventKey, title, body, route, now = Date.now()) {
  const insert = db.prepare(`
    INSERT INTO notifications(user_id, event_key, title, body, route, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING
  `).run(userId, eventKey, title, body, route, now);
  if (insert.changes) {
    db.prepare(`
      INSERT INTO push_queue(notification_id, subscription_id, next_attempt)
      SELECT ?, id, ? FROM subscriptions WHERE user_id=?
    `).run(insert.lastInsertRowid, now, userId);
  }
}

export function audit(db, user, action, entity, id, detail) {
  db.prepare('INSERT INTO audit(actor_id,action,entity,entity_id,detail,at) VALUES (?,?,?,?,?,?)')
    .run(user.id, action, entity, id, JSON.stringify(detail), Date.now());
}

export function seedDemo(db, now = Date.now()) {
  if (db.prepare('SELECT id FROM users LIMIT 1').get()) return;
  const day = workday(now);
  const previous = workday(now - dayLength);
  const midnight = timestamp(day);
  const start = Math.max(midnight, now - 5.5 * 60 * minute);
  const earlier = Math.max(midnight, now - 10 * 60 * minute);
  const password = passwordHash('RuangKerjaDemo2026');
  transact(db, () => {
    const add = db.prepare('INSERT INTO users(name, username, password, role, joined_day) VALUES (?,?,?,?,?)');
    add.run('Raka Pratama', 'owner', password, 'owner', previous);
    add.run('Nadia Putri', 'nadia', password, 'employee', previous);
    add.run('Dimas Saputra', 'dimas', password, 'employee', previous);
    add.run('Salsa Aulia', 'salsa', password, 'employee', previous);
    add.run('Farhan Rizky', 'farhan', password, 'employee', previous);
    const addShift = db.prepare(`
      INSERT INTO shifts(user_id,day,start_at,end_at,break_ms,minutes,target,rate,early_reason)
      VALUES (?,?,?,?,?,480,20,500,?)
    `);
    const n = addShift.run(2, day, start, null, 30 * minute, null).lastInsertRowid;
    const d = addShift.run(3, day, earlier, now - 10 * minute, 50 * minute, null).lastInsertRowid;
    const s = addShift.run(4, day, start, now - 25 * minute, 0, 'Izin pulang lebih awal').lastInsertRowid;
    const p = addShift.run(2, previous, timestamp(previous, '08:00'), timestamp(previous, '17:00'), 60 * minute, null).lastInsertRowid;
    const insert = db.prepare(`
      INSERT INTO videos(shift_id,url,video_key,platform,status,category,amount,submitted_at,reviewed_at,reviewer_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `);
    for (const [shiftId, handle, counts] of [[n, 'nadia', [11, 5]], [d, 'dimas', [25, 2]], [s, 'salsa', [14, 0]], [p, 'nadia', [23, 0]]]) {
      const [approved, pending] = counts;
      for (let i = 0; i < approved + pending; i++) {
        const link = videoLink('https://www.tiktok.com/@' + handle + '/video/704617' + shiftId + String(i).padStart(6, '0'));
        const accepted = i < approved;
        const bonus = accepted && i >= 20;
        insert.run(shiftId, link.url, link.key, link.platform, accepted ? 'approved' : 'pending',
          accepted ? (bonus ? 'bonus' : 'base') : null, bonus ? 500 : 0, now - (i + 10) * minute,
          accepted ? now - i * minute : null, accepted ? 1 : null);
      }
    }
    db.prepare('INSERT INTO blockers(shift_id,kind,note,created_at) VALUES (?,?,?,?)')
      .run(n, 'Bahan konten belum tersedia', 'Menunggu foto produk untuk beberapa video.', now - 17 * minute);
  });
}
