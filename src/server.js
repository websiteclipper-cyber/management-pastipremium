import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { minute, dayLength, workday } from './domain.js';
import { openStore, getSetting, setSetting, passwordHash, checkPassword, seedDemo, audit, transact } from './store.js';
import { scheduleReminders, validSubscription, pushWorker } from './reminders.js';
import {
  RequestError, requireValue, clean, integer, appState, attendanceAction, submitLinks, resubmit,
  reviewVideos, addBlocker, resolveBlocker, requestCorrection, decideCorrection, recordPayment, findUserEmployee,
} from './operations.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  png: 'image/png', webmanifest: 'application/manifest+json', woff2: 'font/woff2' };
const files = new Map([
  ['/', 'public/index.html'], ['/index.html', 'public/index.html'],
  ['/styles.css', 'public/styles.css'], ['/app.js', 'public/app.js'], ['/views.js', 'public/views.js'],
  ['/sw.js', 'public/sw.js'], ['/manifest.webmanifest', 'public/manifest.webmanifest'],
  ['/icon-192.png', 'public/icon-192.png'], ['/icon-512.png', 'public/icon-512.png'],
  ['/icons/style.css', 'node_modules/@phosphor-icons/web/src/regular/style.css'],
  ['/icons/Phosphor.woff2', 'node_modules/@phosphor-icons/web/src/regular/Phosphor.woff2'],
  ['/jakarta.woff2', 'node_modules/@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2'],
]);
const hash = value => createHash('sha256').update(value).digest('hex');
const publicUser = ({ id, name, username, role }) => ({ id, name, username, role });
const compare = (first, second) => timingSafeEqual(Buffer.from(hash(first)), Buffer.from(hash(second)));
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;

function baseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  requireValue(req.headers['content-type']?.startsWith('application/json'), 'Gunakan data JSON.', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    requireValue(size <= 240_000, 'Data kiriman terlalu besar.', 413);
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 'Data kiriman tidak valid.');
  return value;
}

function account(data) {
  const name = clean(data.name, 80);
  const username = clean(data.username, 40).toLowerCase();
  const password = data.password;
  requireValue(name.length >= 2 && usernamePattern.test(username), 'Isi nama dan username yang valid (minimal 3 karakter untuk username).');
  validatePassword(password);
  return { name, username, password };
}

function validatePassword(password) {
  requireValue(typeof password === 'string' && password.length >= 10 && password.length <= 128, 'Password harus 10–128 karakter.');
}

function settingsData(data) {
  const name = clean(data.name, 60);
  const days = data.days;
  const cutoff = clean(data.cutoff, 5);
  requireValue(name.length >= 2 && integer(data.minutes, 30, 1440) && integer(data.target, 1, 300)
    && integer(data.rate, 0, 1_000_000) && Array.isArray(days) && days.length > 0
    && days.every(day => integer(day, 0, 6)) && (!cutoff || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(cutoff)),
  'Periksa lagi nama, target, durasi, tarif, hari kerja, dan jam pengingat.');
  return { name, minutes: data.minutes, target: data.target, rate: data.rate, days: [...new Set(days)], cutoff };
}

export function createApp(options = {}) {
  const { demo = false, database = ':memory:', setupToken = '', origin = '', runJobs = true } = options;
  const db = openStore(database);
  if (demo) seedDemo(db);
  const deliver = pushWorker(db, { demo });
  const dummyHash = passwordHash(randomBytes(20).toString('hex'));
  const attempts = new Map();
  const usersPresent = () => Boolean(db.prepare('SELECT id FROM users LIMIT 1').get());
  const cookieName = demo ? 'rk_demo_session' : 'rk_session';
  const cookiePattern = new RegExp('(?:^|;\\s*)' + cookieName + '=([0-9a-f]{64})(?:;|$)');

  function logIn(res, user, secure, oldToken) {
    const token = randomBytes(32).toString('hex');
    if (oldToken) db.prepare('DELETE FROM sessions WHERE token=?').run(oldToken);
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash(token), user.id, Date.now() + 14 * dayLength);
    res.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600' + (secure ? '; Secure' : ''));
    return { user: publicUser(user) };
  }

  function limit(key) {
    const now = Date.now();
    for (const [entry, current] of attempts) {
      if (current.until < now) attempts.delete(entry);
    }
    const current = attempts.get(key) ?? { count: 0, until: now + 15 * minute };
    if (current.count >= 30) throw new RequestError(429, 'Terlalu banyak percobaan. Coba lagi beberapa menit.');
    current.count++;
    attempts.set(key, current);
  }

  const server = createServer(async (req, res) => {
    baseHeaders(res);
    try {
      requireValue(origin || /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || ''),
        'Alamat server belum dikonfigurasi.', 403);
      const method = req.method;
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      if (!path.startsWith('/api/')) {
        const file = files.get(path);
        requireValue(file && (method === 'GET' || method === 'HEAD'), 'Halaman tidak ditemukan.', 404);
        const buffer = await readFile(resolve(root, file));
        res.writeHead(200, { 'Content-Type': mime[file.split('.').at(-1)] || 'application/octet-stream',
          'Cache-Control': 'no-cache', 'Content-Length': buffer.length });
        res.end(method === 'HEAD' ? undefined : buffer);
        return;
      }
      const supplied = req.headers.cookie?.match(cookiePattern)?.[1];
      const oldToken = supplied ? hash(supplied) : null;
      const user = oldToken
        ? db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').get(oldToken, Date.now())
        : null;
      const secure = Boolean(req.socket.encrypted || origin.startsWith('https://'));
      if (method === 'POST') {
        const ownOrigin = origin || (secure ? 'https://' : 'http://') + req.headers.host;
        requireValue(req.headers['sec-fetch-site'] !== 'cross-site' && (!req.headers.origin || req.headers.origin === ownOrigin),
          'Asal permintaan tidak diizinkan.', 403);
      }
      if (method === 'GET' && path === '/api/session') {
        return json(res, {
          user: user ? publicUser(user) : null, needsSetup: !usersPresent(), setupToken: Boolean(setupToken), demo,
          name: getSetting(db, 'business').name, pushKey: demo ? null : getSetting(db, 'vapid').publicKey,
        });
      }
      if (method === 'POST' && ['/api/login', '/api/setup', '/api/demo'].includes(path)) {
        const key = req.socket.remoteAddress || 'local';
        limit(key);
        const data = await body(req);
        if (path === '/api/demo') {
          requireValue(demo, 'Mode demo tidak aktif.', 404);
          requireValue(data.role === 'employee' || data.role === 'owner', 'Pilih peran demo.');
          const preview = db.prepare('SELECT * FROM users WHERE username=?').get(data.role === 'owner' ? 'owner' : 'nadia');
          return json(res, logIn(res, preview, secure, oldToken));
        }
        if (path === '/api/setup') {
          requireValue(!usersPresent() && !demo, 'Akun owner sudah dibuat.', 409);
          requireValue(setupToken ? compare(String(data.token || ''), setupToken)
            : !origin && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(key),
          'Setup awal hanya tersedia dari komputer server atau melalui kode setup.', 403);
          const first = account(data);
          const businessName = clean(data.business, 60);
          const created = transact(db, () => {
            requireValue(!usersPresent(), 'Akun owner sudah dibuat.', 409);
            const id = db.prepare("INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,'owner',?)")
              .run(first.name, first.username, passwordHash(first.password), workday()).lastInsertRowid;
            if (businessName.length >= 2) setSetting(db, 'business', { ...getSetting(db, 'business'), name: businessName });
            return db.prepare('SELECT * FROM users WHERE id=?').get(id);
          });
          attempts.delete(key);
          return json(res, logIn(res, created, secure, oldToken), 201);
        }
        const username = clean(data.username, 40).toLowerCase();
        const password = typeof data.password === 'string' ? data.password.slice(0, 129) : '';
        const found = db.prepare('SELECT * FROM users WHERE username=?').get(username);
        requireValue(checkPassword(password, found?.password ?? dummyHash) && found, 'Username atau password salah.', 401);
        attempts.delete(key);
        return json(res, logIn(res, found, secure, oldToken));
      }
      requireValue(user, 'Silakan masuk kembali.', 401);
      if (method === 'GET' && path === '/api/state') return json(res, appState(db, user, url.searchParams));
      requireValue(method === 'POST', 'Endpoint tidak ditemukan.', 404);
      const data = await body(req);
      if (path === '/api/logout') {
        db.prepare('DELETE FROM sessions WHERE token=?').run(oldToken);
        res.setHeader('Set-Cookie', cookieName + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : ''));
        return json(res, { ok: true });
      }
      if (path === '/api/password') {
        validatePassword(data.password);
        requireValue(typeof data.current === 'string' && data.current.length <= 128 && checkPassword(data.current, user.password),
          'Password sekarang tidak cocok.', 403);
        transact(db, () => {
          db.prepare('UPDATE users SET password=? WHERE id=?').run(passwordHash(data.password), user.id);
          db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(user.id, oldToken);
        });
        return json(res, { ok: true });
      }
      if (path === '/api/notifications/read') {
        db.prepare('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL').run(Date.now(), user.id);
        return json(res, { ok: true });
      }
      if (path === '/api/push') {
        requireValue(!demo && validSubscription(data), 'Langganan push dari browser ini tidak dapat digunakan.');
        db.prepare(`
          INSERT INTO subscriptions(user_id,endpoint,subscription) VALUES(?,?,?)
          ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,subscription=excluded.subscription
        `).run(user.id, data.endpoint, JSON.stringify({ endpoint: data.endpoint, keys: data.keys }));
        db.prepare(`
          DELETE FROM push_queue WHERE subscription_id=(SELECT id FROM subscriptions WHERE endpoint=?)
            AND notification_id IN (SELECT id FROM notifications WHERE user_id<>?)
        `).run(data.endpoint, user.id);
        return json(res, { ok: true });
      }
      if (path === '/api/push/remove') {
        db.prepare('DELETE FROM subscriptions WHERE user_id=? AND endpoint=?').run(user.id, clean(data.endpoint, 1500));
        return json(res, { ok: true });
      }
      if (user.role === 'employee') {
        if (path === '/api/attendance') return json(res, attendanceAction(db, user, data));
        if (path === '/api/videos') return json(res, submitLinks(db, user, data));
        if (path === '/api/blockers') return json(res, addBlocker(db, user, data));
        if (path === '/api/corrections') return json(res, requestCorrection(db, user, data));
        const revise = path.match(/^\/api\/videos\/(\d+)\/resubmit$/);
        if (revise) return json(res, resubmit(db, user, Number(revise[1]), data));
        throw new RequestError(403, 'Akses ini hanya tersedia untuk owner.');
      }
      if (path === '/api/videos/review') return json(res, reviewVideos(db, user, data));
      if (path === '/api/payments') return json(res, recordPayment(db, user, data));
      const blocker = path.match(/^\/api\/blockers\/(\d+)\/resolve$/);
      if (blocker) return json(res, resolveBlocker(db, user, Number(blocker[1]), data));
      const correction = path.match(/^\/api\/corrections\/(\d+)\/decide$/);
      if (correction) return json(res, decideCorrection(db, user, Number(correction[1]), data));
      if (path === '/api/settings') {
        const settings = settingsData(data);
        transact(db, () => {
          const previous = getSetting(db, 'business');
          setSetting(db, 'business', settings);
          audit(db, user, 'settings', 'business', 1, { previous, settings });
        });
        return json(res, { ok: true });
      }
      if (path === '/api/employees') {
        const employee = account(data);
        requireValue(!db.prepare('SELECT id FROM users WHERE username=?').get(employee.username), 'Username sudah dipakai.', 409);
        const id = db.prepare("INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,'employee',?)")
          .run(employee.name, employee.username, passwordHash(employee.password), workday()).lastInsertRowid;
        return json(res, { id }, 201);
      }
      const reset = path.match(/^\/api\/employees\/(\d+)\/password$/);
      if (reset) {
        const id = Number(reset[1]);
        validatePassword(data.password);
        requireValue(findUserEmployee(db, id), 'Karyawan tidak ditemukan.', 404);
        transact(db, () => {
          db.prepare('UPDATE users SET password=? WHERE id=?').run(passwordHash(data.password), id);
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
          audit(db, user, 'reset_password', 'user', id, {});
        });
        return json(res, { ok: true });
      }
      throw new RequestError(404, 'Endpoint tidak ditemukan.');
    } catch (error) {
      if (!error.status) console.error(error);
      if (!res.headersSent && !res.destroyed) json(res, { error: error.status ? error.message : 'Terjadi kesalahan. Coba lagi.' }, error.status || 500);
    }
  });

  function runScheduled() {
    try {
      scheduleReminders(db);
      void deliver().catch(error => console.error('Pengingat gagal:', error.message));
    } catch (error) {
      console.error('Pengingat gagal:', error.message);
    }
  }
  if (runJobs) {
    runScheduled();
    const timer = setInterval(runScheduled, 30_000);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  }
  return { server, db };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const demo = process.argv.includes('--demo');
  const database = process.env.DATABASE_PATH || resolve(root, demo ? 'data/demo.sqlite' : 'data/ruang-kerja.sqlite');
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || (demo ? 4317 : 4318));
  const origin = process.env.PUBLIC_ORIGIN || '';
  const setupToken = process.env.SETUP_TOKEN || '';
  const { server } = createApp({ demo, database, origin, setupToken });
  server.listen(port, host, () => console.log((demo ? 'Ruang Kerja demo' : 'Ruang Kerja') + ' tersedia di http://' + host + ':' + port));
}
