import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { minute } from './domain.js';
import { clean, requireValue } from './operations.js';
import { audit, checkPassword, passwordHash, setSetting } from './store.js';

const emailKey = 'owner_email_recovery';
export const ownerRecoveryKey = 'owner_password_recovery';
const tokenFormat = /^[a-f0-9]{64}$/;
const emailFormat = /^[a-z0-9.!#$%&'*+/=?^_{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const lifetime = 30 * minute;

const digest = token => createHash('sha256').update(token).digest('hex');

function newToken(now) {
  const token = randomBytes(32).toString('hex');
  return { token, record: { digest: digest(token), expires: now + lifetime } };
}

function matches(record, token, now) {
  return record?.expires > now && typeof token === 'string' && tokenFormat.test(token)
    && tokenFormat.test(record.digest)
    && timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(record.digest, 'hex'));
}

async function readEmail(tx) {
  const row = await tx.get('SELECT value FROM settings WHERE key=?', emailKey);
  return row ? JSON.parse(row.value) : null;
}

function saveEmail(tx, value) {
  return tx.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    emailKey, JSON.stringify(value));
}

export async function invalidateOwnerRecovery(tx, userId) {
  await setSetting(tx, ownerRecoveryKey, null);
  const saved = await readEmail(tx);
  if (saved?.userId === userId) await saveEmail(tx, { userId, email: saved.email, pending: null, reset: null });
}

export function gmailRecoveryMailer(env, request = fetch) {
  const clientId = env.GMAIL_CLIENT_ID?.trim();
  const clientSecret = env.GMAIL_CLIENT_SECRET?.trim();
  const refreshToken = env.GMAIL_REFRESH_TOKEN?.trim();
  const from = env.GMAIL_SENDER_EMAIL?.trim();
  if (!clientId || !clientSecret || !refreshToken || !emailFormat.test(from || '') || from.length > 254) return null;
  return async ({ to, subject, text }) => {
    if (!emailFormat.test(to) || to.length > 254) throw new Error('Alamat email pemulihan tidak valid.');
    const tokenResponse = await request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokenResponse.ok) {
      await tokenResponse.body?.cancel();
      throw new Error('Otorisasi Gmail gagal (HTTP ' + tokenResponse.status + ').');
    }
    const { access_token: accessToken } = await tokenResponse.json();
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('Google tidak memberikan token pengiriman.');

    const body = Buffer.from(text.replace(/\r?\n/g, '\r\n')).toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
    const message = [
      'From: PastiPremium <' + from + '>',
      'To: ' + to,
      'Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '', body,
    ].join('\r\n');
    const response = await request('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: Buffer.from(message).toString('base64url') }),
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Gmail gagal mengirim email (HTTP ' + response.status + ').');
  };
}

export function emailRecovery(db, send, origin) {
  function message(to, kind, token) {
    const verify = kind === 'verify-recovery-email';
    const subject = verify ? 'Verifikasi email pemulihan PastiPremium' : 'Reset password owner PastiPremium';
    const link = new URL('/#' + kind + '=' + token, origin).href;
    return { to, subject, text: subject + '\n\n' + link
      + '\n\nTautan ini berlaku 30 menit dan hanya bisa dipakai sekali. Jika kamu tidak meminta ini, abaikan email ini.' };
  }

  return {
    async status(userId) {
      const saved = await readEmail(db);
      if (saved?.userId !== userId) return { email: '', pending: '' };
      return { email: saved.email || '', pending: saved.pending?.expires > Date.now() ? saved.pending.email : '' };
    },
    async register(user, sessionToken, data) {
      const email = clean(data.email, 255).toLowerCase();
      requireValue(email.length <= 254 && emailFormat.test(email), 'Isi alamat email yang valid.');
      const now = Date.now();
      const { token, record } = newToken(now);
      await db.transaction(async tx => {
        const account = await tx.get(`SELECT u.password FROM users u JOIN sessions s ON s.user_id=u.id
          WHERE u.id=? AND u.role='owner' AND s.token=? AND s.expires>?`, user.id, sessionToken, now);
        requireValue(account && typeof data.current === 'string' && data.current.length <= 128
          && checkPassword(data.current, account.password), 'Password sekarang tidak cocok.', 403);
        const saved = await readEmail(tx);
        const current = saved?.userId === user.id ? saved : {};
        requireValue(current.email !== email, 'Email ini sudah terverifikasi.');
        requireValue(!(current.pending?.expires > now + lifetime - minute), 'Tunggu satu menit sebelum mengirim ulang.', 429);
        await saveEmail(tx, { ...current, userId: user.id, pending: { ...record, email } });
      });
      try {
        await send(message(email, 'verify-recovery-email', token));
      } catch {
        await db.transaction(async tx => {
          const saved = await readEmail(tx);
          if (saved?.pending?.digest === record.digest) await saveEmail(tx, { ...saved, pending: null });
        });
        requireValue(false, 'Email verifikasi belum terkirim. Coba lagi nanti.', 503);
      }
    },
    async verify(token) {
      return db.transaction(async tx => {
        const saved = await readEmail(tx);
        requireValue(matches(saved?.pending, token, Date.now()), 'Tautan verifikasi tidak valid atau sudah kedaluwarsa.', 403);
        await saveEmail(tx, { userId: saved.userId, email: saved.pending.email, pending: null, reset: null });
        await audit(tx, { id: saved.userId }, 'verify_recovery_email', 'user', saved.userId, {});
      });
    },
    async request(rawEmail) {
      const email = clean(rawEmail, 255).toLowerCase();
      if (email.length > 254 || !emailFormat.test(email)) return;
      const now = Date.now();
      const { token, record } = newToken(now);
      const issued = await db.transaction(async tx => {
        const saved = await readEmail(tx);
        if (saved?.email !== email || saved.reset?.expires > now + lifetime - 2 * minute) return false;
        await saveEmail(tx, { ...saved, reset: record });
        return true;
      });
      if (!issued) return;
      try {
        await send(message(email, 'reset-email-password', token));
      } catch (error) {
        await db.transaction(async tx => {
          const saved = await readEmail(tx);
          if (saved?.reset?.digest === record.digest) await saveEmail(tx, { ...saved, reset: null });
        });
        throw error;
      }
    },
    async reset(token, password) {
      return db.transaction(async tx => {
        const saved = await readEmail(tx);
        requireValue(matches(saved?.reset, token, Date.now()), 'Tautan reset tidak valid atau sudah kedaluwarsa.', 403);
        const account = await tx.get("SELECT id,username FROM users WHERE id=? AND role='owner'", saved.userId);
        requireValue(account, 'Tautan reset tidak valid atau sudah kedaluwarsa.', 403);
        await tx.run('UPDATE users SET password=? WHERE id=?', passwordHash(password), account.id);
        await tx.run('DELETE FROM sessions WHERE user_id=?', account.id);
        await invalidateOwnerRecovery(tx, account.id);
        await audit(tx, account, 'recover_password_by_email', 'user', account.id, {});
        return account.username;
      });
    },
  };
}
