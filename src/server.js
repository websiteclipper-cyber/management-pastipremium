import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { minute, dayLength, workday } from './domain.js';
import { files } from './static-assets.js';
import { openPostgres } from './database.js';
import { openStore, initializeStore, getSetting, setSetting, passwordHash, checkPassword, seedDemo, audit } from './store.js';
import { scheduleReminders, validSubscription, deliverPush } from './reminders.js';
import { emailRecovery, gmailRecoveryMailer, invalidateOwnerRecovery, ownerRecoveryKey } from './recovery-email.js';
import { resolveTikTokVideoId } from './tiktok-preview.js';
import {
  RequestError, requireValue, clean, integer, appState, attendanceAction, submitLinks, resubmit,
  reviewVideos, addBlocker, resolveBlocker, requestCorrection, decideCorrection, recordPayment, findActiveEmployee, archiveEmployee,
  addDailyRequest, decideDailyRequest, addStock, sendStockSlot, returnStockSlot, archiveStockAccount,
  savePayrollSchedule,
} from './operations.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  png: 'image/png', webmanifest: 'application/manifest+json', woff2: 'font/woff2' };
const hash = value => createHash('sha256').update(value).digest('hex');
const publicUser = ({ id, name, username, role }) => ({ id, name, username, role });
const compare = (first, second) => timingSafeEqual(Buffer.from(hash(first)), Buffer.from(hash(second)));
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;

function baseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-src https://www.tiktok.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  requireValue(req.headers['content-type']?.startsWith('application/json'), 'Gunakan data JSON.', 415);
  requireValue(Number(req.headers['content-length'] || 0) <= 240_000, 'Data kiriman terlalu besar.', 413);
  let parsed;
  try { parsed = req.body; } catch { throw new RequestError(400, 'Data kiriman tidak valid.'); }
  if (parsed !== undefined) {
    requireValue(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Data kiriman tidak valid.');
    requireValue(Buffer.byteLength(JSON.stringify(parsed)) <= 240_000, 'Data kiriman terlalu besar.', 413);
    return parsed;
  }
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

export async function createApp(options = {}) {
  const { demo = false, database = ':memory:', databaseUrl, setupToken = '', origin = '', extraOrigins = [],
    runJobs = true, hosted = false, cronSecret = '', recoveryMailer = null, recoveryOrigin = origin,
    defer = promise => { void promise; } } = options;
  const db = options.db ?? (databaseUrl ? openPostgres(databaseUrl) : openStore(database));
  try {
    await initializeStore(db);
    if (demo) await seedDemo(db);
  } catch (error) {
    if (!options.db) await db.close().catch(() => {});
    throw error;
  }
  const dummyHash = passwordHash(randomBytes(20).toString('hex'));
  const usersPresent = async query => Boolean(await query.get('SELECT id FROM users LIMIT 1'));
  const allowedOrigins = new Map([origin, ...extraOrigins].filter(Boolean).map(value => {
    const url = new URL(value);
    return [url.host, url.origin];
  }));
  const recovery = !demo && recoveryMailer && [...allowedOrigins.values()].includes(recoveryOrigin)
    && (!hosted || recoveryOrigin.startsWith('https://')) ? emailRecovery(db, recoveryMailer, recoveryOrigin) : null;
  const cookieName = demo ? 'rk_demo_session' : 'rk_session';
  const cookiePattern = new RegExp('(?:^|;\\s*)' + cookieName + '=([0-9a-f]{64})(?:;|$)');

  async function makeSession(tx, user, oldToken) {
    const token = randomBytes(32).toString('hex');
    if (oldToken) await tx.run('DELETE FROM sessions WHERE token=?', oldToken);
    await tx.run('DELETE FROM sessions WHERE expires<=?', Date.now());
    await tx.run('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)', hash(token), user.id, Date.now() + 14 * dayLength);
    return { user: publicUser(user), token };
  }

  function sessionCookie(res, { user, token }, secure) {
    res.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600' + (secure ? '; Secure' : ''));
    return { user };
  }

  async function limit(key, max = 30) {
    const now = Date.now();
    await db.transaction(async tx => {
      await tx.run('DELETE FROM login_attempts WHERE expires<=?', now);
      const attempt = await tx.get('SELECT count FROM login_attempts WHERE key=?', key);
      requireValue(!attempt || attempt.count < max, 'Terlalu banyak percobaan. Coba lagi beberapa menit.', 429);
      await tx.run(`
        INSERT INTO login_attempts(key,count,expires) VALUES (?,1,?)
        ON CONFLICT(key) DO UPDATE SET count=login_attempts.count+1
      `, key, now + 15 * minute);
    });
  }

  const handler = async (req, res) => {
    baseHeaders(res);
    try {
      const method = req.method;
      const url = new URL(req.url, 'http://localhost');
      const rewritten = hosted && url.pathname === '/api/index' ? url.searchParams.get('__route') : null;
      const path = rewritten && /^[\w/-]+$/.test(rewritten) ? '/api/' + rewritten : url.pathname;
      if (method === 'GET' && path === '/api/cron/reminders') {
        requireValue(cronSecret.length >= 16, 'Pengingat terjadwal belum dikonfigurasi.', 503);
        requireValue(compare(String(req.headers.authorization ?? ''), 'Bearer ' + cronSecret), 'Akses ditolak.', 401);
        await runScheduled();
        return json(res, { ok: true });
      }
      const host = req.headers.host || '';
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host);
      const trusted = allowedOrigins.get(host);
      requireValue(trusted || (local && !hosted), 'Alamat server belum dikonfigurasi.', 403);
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
        ? await db.get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.archived_day IS NULL', oldToken, Date.now())
        : null;
      const secure = Boolean(req.socket?.encrypted || trusted?.startsWith('https://'));
      const peer = req.socket?.remoteAddress || 'local';
      const clientIp = hosted ? String(req.headers['x-vercel-forwarded-for'] || peer).split(',')[0].trim() : peer;
      if (method === 'POST') {
        const ownOrigin = trusted || (secure ? 'https://' : 'http://') + host;
        requireValue(req.headers['sec-fetch-site'] !== 'cross-site' && (!req.headers.origin || req.headers.origin === ownOrigin),
          'Asal permintaan tidak diizinkan.', 403);
      }
      if (method === 'GET' && path === '/api/session') {
        return json(res, await db.read(async tx => ({
          user: user ? publicUser(user) : null, needsSetup: !await usersPresent(tx), setupToken: Boolean(setupToken), demo,
          recoveryEmailAvailable: Boolean(recovery),
          name: (await getSetting(tx, 'business')).name,
          pushKey: demo ? null : (await getSetting(tx, 'vapid')).publicKey,
        })));
      }
      if (method === 'POST' && ['/api/request-email-reset','/api/verify-recovery-email','/api/reset-email-password'].includes(path)) {
        requireValue(recovery, 'Pemulihan lewat email belum tersedia.', 503);
        await limit(hash(path + ':' + clientIp), 10);
        const data = await body(req);
        if (path === '/api/request-email-reset') {
          defer(recovery.request(data.email).catch(() => console.error('Pengiriman email reset gagal.')));
          return json(res, { ok: true }, 202);
        }
        if (path === '/api/verify-recovery-email') {
          await recovery.verify(data.token);
          return json(res, { ok: true });
        }
        validatePassword(data.password);
        return json(res, { username: await recovery.reset(data.token, data.password) });
      }
      if (method === 'POST' && ['/api/login', '/api/setup', '/api/demo', '/api/recover-password'].includes(path)) {
        const key = hash(path === '/api/recover-password' ? 'recovery:' + clientIp : clientIp);
        await limit(key);
        const data = await body(req);
        if (path === '/api/recover-password') {
          requireValue(!demo, 'Pemulihan tidak tersedia dalam mode demo.', 404);
          validatePassword(data.password);
          const code = typeof data.code === 'string' ? data.code.trim().toLowerCase() : '';
          const username = clean(data.username, 40).toLowerCase();
          requireValue(/^[a-f0-9]{64}$/.test(code), 'Username atau kode pemulihan tidak valid.', 403);
          await db.transaction(async tx => {
            const account = await tx.get("SELECT id,username FROM users WHERE role='owner'");
            const saved = await tx.get('SELECT value FROM settings WHERE key=?', ownerRecoveryKey);
            const recovery = saved && JSON.parse(saved.value);
            requireValue(account && recovery?.userId === account.id && recovery.expires > Date.now()
              && account.username === username && compare(hash(code), recovery.digest),
            'Username atau kode pemulihan tidak valid.', 403);
            await tx.run('UPDATE users SET password=? WHERE id=?', passwordHash(data.password), account.id);
            await tx.run('DELETE FROM sessions WHERE user_id=?', account.id);
            await invalidateOwnerRecovery(tx, account.id);
            await audit(tx, account, 'recover_password', 'user', account.id, {});
          });
          return json(res, { ok: true });
        }
        if (path === '/api/demo') {
          requireValue(demo, 'Mode demo tidak aktif.', 404);
          requireValue(data.role === 'employee' || data.role === 'owner', 'Pilih peran demo.');
          const session = await db.transaction(async tx => {
            const preview = await tx.get('SELECT * FROM users WHERE role=? AND archived_day IS NULL ORDER BY id LIMIT 1', data.role);
            requireValue(preview, 'Tidak ada akun demo aktif untuk peran ini.', 404);
            await tx.run('DELETE FROM login_attempts WHERE key=?', key);
            return makeSession(tx, preview, oldToken);
          });
          return json(res, sessionCookie(res, session, secure));
        }
        if (path === '/api/setup') {
          requireValue(!demo, 'Akun owner sudah dibuat.', 409);
          requireValue(setupToken ? compare(String(data.token || ''), setupToken)
            : !hosted && !origin && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer),
          'Setup awal hanya tersedia dari komputer server atau melalui kode setup.', 403);
          const first = account(data);
          const businessName = clean(data.business, 60);
          const session = await db.transaction(async tx => {
            requireValue(!await usersPresent(tx), 'Akun owner sudah dibuat.', 409);
            const id = await tx.insert("INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,'owner',?)",
              first.name, first.username, passwordHash(first.password), workday());
            if (businessName.length >= 2) await setSetting(tx, 'business', { ...await getSetting(tx, 'business'), name: businessName });
            await tx.run('DELETE FROM login_attempts WHERE key=?', key);
            return makeSession(tx, { id, name: first.name, username: first.username, role: 'owner' }, oldToken);
          });
          return json(res, sessionCookie(res, session, secure), 201);
        }
        const username = clean(data.username, 40).toLowerCase();
        const password = typeof data.password === 'string' ? data.password.slice(0, 129) : '';
        const found = await db.get('SELECT * FROM users WHERE username=? AND archived_day IS NULL', username);
        requireValue(checkPassword(password, found?.password ?? dummyHash) && found, 'Username atau password salah.', 401);
        const session = await db.transaction(async tx => {
          const current = await tx.get('SELECT password FROM users WHERE id=? AND archived_day IS NULL', found.id);
          requireValue(current?.password === found.password, 'Username atau password salah.', 401);
          await tx.run('DELETE FROM login_attempts WHERE key=?', key);
          return makeSession(tx, found, oldToken);
        });
        return json(res, sessionCookie(res, session, secure));
      }
      requireValue(user, 'Silakan masuk kembali.', 401);
      if (method === 'GET' && path === '/api/state') return json(res, await appState(db, user, url.searchParams));
      const tiktokPreview = method === 'GET' && path.match(/^\/api\/videos\/(\d+)\/tiktok-preview$/);
      if (tiktokPreview) {
        requireValue(user.role === 'owner', 'Akses ini hanya tersedia untuk owner.', 403);
        const id = Number(tiktokPreview[1]);
        requireValue(integer(id, 1, 2147483647), 'Video tidak ditemukan.', 404);
        const video = await db.get("SELECT url FROM videos WHERE id=? AND platform='TikTok'", id);
        requireValue(video, 'Video TikTok tidak ditemukan.', 404);
        return json(res, { videoId: await resolveTikTokVideoId(video.url) });
      }
      if (method === 'GET' && path === '/api/recovery-email') {
        requireValue(recovery && user.role === 'owner', 'Akses ditolak.', 403);
        return json(res, await recovery.status(user.id));
      }
      requireValue(method === 'POST', 'Endpoint tidak ditemukan.', 404);
      const data = await body(req);
      if (path === '/api/logout') {
        await db.run('DELETE FROM sessions WHERE token=?', oldToken);
        res.setHeader('Set-Cookie', cookieName + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : ''));
        return json(res, { ok: true });
      }
      if (path === '/api/password') {
        validatePassword(data.password);
        await db.transaction(async tx => {
          const current = await tx.get('SELECT password FROM users WHERE id=? AND archived_day IS NULL', user.id);
          requireValue(current && typeof data.current === 'string' && data.current.length <= 128 && checkPassword(data.current, current.password),
            'Password sekarang tidak cocok.', 403);
          await tx.run('UPDATE users SET password=? WHERE id=?', passwordHash(data.password), user.id);
          await tx.run('DELETE FROM sessions WHERE user_id=? AND token<>?', user.id, oldToken);
          if (user.role === 'owner') await invalidateOwnerRecovery(tx, user.id);
        });
        return json(res, { ok: true });
      }
      if (path === '/api/recovery-email') {
        requireValue(recovery && user.role === 'owner', 'Akses ditolak.', 403);
        await limit(hash('register-recovery-email:' + clientIp), 10);
        await recovery.register(user, oldToken, data);
        return json(res, { ok: true });
      }
      if (path === '/api/recovery-code') {
        requireValue(!demo && user.role === 'owner', 'Akses ditolak.', 403);
        const key = hash('issue-recovery:' + clientIp);
        await limit(key);
        const code = randomBytes(32).toString('hex');
        await db.transaction(async tx => {
          const account = await tx.get(`SELECT u.password FROM users u JOIN sessions s ON s.user_id=u.id
            WHERE u.id=? AND s.token=? AND s.expires>?`, user.id, oldToken, Date.now());
          requireValue(account && typeof data.current === 'string' && data.current.length <= 128
            && checkPassword(data.current, account.password), 'Password sekarang tidak cocok.', 403);
          await tx.run(`INSERT INTO settings(key,value) VALUES(?,?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`, ownerRecoveryKey,
          JSON.stringify({ userId: user.id, digest: hash(code), expires: Date.now() + 30 * dayLength }));
          await audit(tx, user, 'issue_recovery_code', 'user', user.id, {});
          await tx.run('DELETE FROM login_attempts WHERE key=?', key);
        });
        return json(res, { code });
      }
      if (path === '/api/notifications/read') {
        await db.run('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL', Date.now(), user.id);
        return json(res, { ok: true });
      }
      if (path === '/api/push') {
        requireValue(!demo && validSubscription(data), 'Langganan push dari browser ini tidak dapat digunakan.');
        await db.transaction(async tx => {
          requireValue(await tx.get('SELECT id FROM users WHERE id=? AND archived_day IS NULL', user.id), 'Silakan masuk kembali.', 401);
          await tx.run(`
            INSERT INTO subscriptions(user_id,endpoint,subscription) VALUES(?,?,?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,subscription=excluded.subscription
          `, user.id, data.endpoint, JSON.stringify({ endpoint: data.endpoint, keys: data.keys }));
          await tx.run(`
            DELETE FROM push_queue WHERE subscription_id=(SELECT id FROM subscriptions WHERE endpoint=?)
              AND notification_id IN (SELECT id FROM notifications WHERE user_id<>?)
          `, data.endpoint, user.id);
        });
        return json(res, { ok: true });
      }
      if (path === '/api/push/remove') {
        await db.run('DELETE FROM subscriptions WHERE user_id=? AND endpoint=?', user.id, clean(data.endpoint, 1500));
        return json(res, { ok: true });
      }
      if (path === '/api/daily-requests') return json(res, await addDailyRequest(db, user, data));
      if (path === '/api/payroll/schedule') return json(res, await savePayrollSchedule(db, user, data));
      if (path === '/api/stock') return json(res, await addStock(db, user, data), 201);
      const sendSlot = path.match(/^\/api\/stock\/(\d+)\/send$/);
      if (sendSlot) return json(res, await sendStockSlot(db, user, Number(sendSlot[1]), data));
      const returnSlot = path.match(/^\/api\/stock\/slots\/(\d+)\/return$/);
      if (returnSlot) return json(res, await returnStockSlot(db, user, Number(returnSlot[1])));
      const archiveStock = path.match(/^\/api\/stock\/(\d+)\/archive$/);
      if (archiveStock) return json(res, await archiveStockAccount(db, user, Number(archiveStock[1])));
      if (user.role === 'employee') {
        if (path === '/api/attendance') return json(res, await attendanceAction(db, user, data));
        if (path === '/api/videos') return json(res, await submitLinks(db, user, data));
        if (path === '/api/blockers') return json(res, await addBlocker(db, user, data));
        if (path === '/api/corrections') return json(res, await requestCorrection(db, user, data));
        const revise = path.match(/^\/api\/videos\/(\d+)\/resubmit$/);
        if (revise) return json(res, await resubmit(db, user, Number(revise[1]), data));
        throw new RequestError(403, 'Akses ini hanya tersedia untuk owner.');
      }
      if (path === '/api/videos/review') return json(res, await reviewVideos(db, user, data));
      if (path === '/api/payments') return json(res, await recordPayment(db, user, data));
      const blocker = path.match(/^\/api\/blockers\/(\d+)\/resolve$/);
      if (blocker) return json(res, await resolveBlocker(db, user, Number(blocker[1]), data));
      const correction = path.match(/^\/api\/corrections\/(\d+)\/decide$/);
      if (correction) return json(res, await decideCorrection(db, user, Number(correction[1]), data));
      const dailyRequest = path.match(/^\/api\/daily-requests\/(\d+)\/decide$/);
      if (dailyRequest) return json(res, await decideDailyRequest(db, user, Number(dailyRequest[1]), data));
      if (path === '/api/settings') {
        const settings = settingsData(data);
        await db.transaction(async tx => {
          const previous = await getSetting(tx, 'business');
          await setSetting(tx, 'business', settings);
          await audit(tx, user, 'settings', 'business', 1, { previous, settings });
        });
        return json(res, { ok: true });
      }
      if (path === '/api/employees') {
        const employee = account(data);
        const id = await db.insert(`
          INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,'employee',?)
          ON CONFLICT(username) DO NOTHING
        `, employee.name, employee.username, passwordHash(employee.password), workday());
        requireValue(id, 'Username sudah dipakai.', 409);
        return json(res, { id }, 201);
      }
      const archive = path.match(/^\/api\/employees\/(\d+)\/archive$/);
      if (archive) return json(res, await archiveEmployee(db, user, Number(archive[1])));
      const reset = path.match(/^\/api\/employees\/(\d+)\/password$/);
      if (reset) {
        const id = Number(reset[1]);
        validatePassword(data.password);
        await db.transaction(async tx => {
          requireValue(await findActiveEmployee(tx, id), 'Karyawan aktif tidak ditemukan.', 404);
          await tx.run('UPDATE users SET password=? WHERE id=?', passwordHash(data.password), id);
          await tx.run('DELETE FROM sessions WHERE user_id=?', id);
          await audit(tx, user, 'reset_password', 'user', id, {});
        });
        return json(res, { ok: true });
      }
      throw new RequestError(404, 'Endpoint tidak ditemukan.');
    } catch (error) {
      if (!error.status) console.error(error);
      if (!res.headersSent && !res.destroyed) json(res, { error: error.status ? error.message : 'Terjadi kesalahan. Coba lagi.' }, error.status || 500);
    }
  };

  async function runScheduled() {
    await scheduleReminders(db);
    if (!demo) await deliverPush(db);
  }
  const server = createServer(handler);
  if (runJobs) {
    const tick = () => { void runScheduled().catch(error => console.error('Pengingat gagal:', error.message)); };
    tick();
    const timer = setInterval(tick, 30_000);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  }
  return { server, db, handler };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const demo = process.argv.includes('--demo');
  const database = process.env.DATABASE_PATH || resolve(root, demo ? 'data/demo.sqlite' : 'data/ruang-kerja.sqlite');
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || (demo ? 4317 : 4318));
  const origin = process.env.PUBLIC_ORIGIN || '';
  const setupToken = process.env.SETUP_TOKEN || '';
  const databaseUrl = demo ? undefined : process.env.DATABASE_URL;
  const { server } = await createApp({ demo, database, databaseUrl, origin, setupToken, cronSecret: process.env.CRON_SECRET,
    recoveryMailer: gmailRecoveryMailer(process.env), recoveryOrigin: process.env.RECOVERY_EMAIL_ORIGIN || origin });
  server.listen(port, host, () => console.log((demo ? 'Ruang Kerja demo' : 'Ruang Kerja') + ' tersedia di http://' + host + ':' + port));
}
