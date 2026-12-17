import { sendNotification } from 'web-push';
import { elapsed, minute, workday, isWorkday, timestamp, reminderDayKey } from './domain.js';
import { getSetting, notify, transact } from './store.js';

export function scheduleReminders(db, now = Date.now()) {
  const day = workday(now);
  const settings = getSetting(db, 'business');
  transact(db, () => {
    const shifts = db.prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM videos v WHERE v.shift_id=s.id AND v.status IN ('pending','approved')) AS submitted,
        EXISTS(SELECT 1 FROM blockers b WHERE b.shift_id=s.id AND b.resolved_at IS NULL) AS blocked
      FROM shifts s WHERE s.end_at IS NULL AND s.detached_at IS NULL
    `).all();
    for (const shift of shifts) {
      const worked = elapsed(shift, now).effective;
      const targetMs = shift.minutes * minute;
      if (worked >= targetMs + 60 * minute) {
        notify(db, shift.user_id, reminderDayKey(shift, 'missing'), 'Check-out belum tercatat',
          'Jika sudah pulang, ajukan koreksi untuk mencatat jam pulang yang sebenarnya.', 'hari-ini', now);
      } else if (worked >= targetMs) {
        notify(db, shift.user_id, reminderDayKey(shift, 'checkout'), 'Durasi kerja sudah tercapai',
          'Cek progres konten dan catat jam pulang saat selesai bekerja.', 'hari-ini', now);
      } else if (!shift.pause_at && !shift.blocked && worked >= targetMs / 2 && shift.submitted < Math.ceil(shift.target / 2)) {
        notify(db, shift.user_id, reminderDayKey(shift, 'progress'), 'Saatnya cek progres konten',
          'Link yang tercatat saat ini ' + shift.submitted + ' dari target ' + shift.target + ' video.', 'konten', now);
      }
    }
    if (isWorkday(day, settings) && settings.cutoff && now >= timestamp(day, settings.cutoff)) {
      const missing = db.prepare(`
        SELECT u.id FROM users u WHERE u.role='employee' AND u.joined_day<=?
          AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.day=? AND s.user_id=u.id)
      `).all(day, day);
      for (const user of missing) {
        notify(db, user.id, 'checkin:' + day + ':' + user.id, 'Check-in belum tercatat',
          'Catat jam masuk saat mulai bekerja.', 'hari-ini', now);
      }
    }
    if (isWorkday(day, settings) && now >= timestamp(day, '21:00')) {
      const { waiting } = db.prepare("SELECT COUNT(*) AS waiting FROM videos WHERE status='pending'").get();
      const { open } = db.prepare(`
        SELECT COUNT(*) AS open FROM blockers WHERE resolved_at IS NULL
      `).get();
      for (const owner of db.prepare("SELECT id FROM users WHERE role='owner'").all()) {
        notify(db, owner.id, 'daily:' + day + ':' + owner.id, 'Ringkasan operasional hari ini',
          waiting + ' video menunggu review, ' + open + ' kendala terbuka. Lihat kondisi absensi di ringkasan.', 'ringkasan', now);
      }
    }
  });
}

export function validSubscription(data) {
  let url;
  try { url = new URL(data?.endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.href.length > 1500) return false;
  const known = ['fcm.googleapis.com', 'push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com', 'wns.windows.com'];
  return known.some(host => url.hostname === host || url.hostname.endsWith('.' + host))
    && /^[A-Za-z0-9_-]{80,100}={0,2}$/.test(data.keys?.p256dh || '')
    && /^[A-Za-z0-9_-]{20,30}={0,2}$/.test(data.keys?.auth || '');
}

export function pushWorker(db, options) {
  if (options.demo) return async () => {};
  const keys = getSetting(db, 'vapid');
  const config = {
    timeout: 5000, TTL: 8 * 60 * 60,
    vapidDetails: {
      subject: process.env.VAPID_SUBJECT || 'mailto:admin@ruangkerja.local',
      publicKey: keys.publicKey, privateKey: keys.privateKey,
    },
  };
  let running = false;
  return async function deliver() {
    if (running) return;
    running = true;
    try {
      const due = db.prepare(`
        SELECT q.*,s.subscription,n.title,n.body,n.route FROM push_queue q
        JOIN subscriptions s ON s.id=q.subscription_id JOIN notifications n ON n.id=q.notification_id
        WHERE q.next_attempt<=? ORDER BY q.next_attempt LIMIT 30
      `).all(Date.now());
      const remove = db.prepare('DELETE FROM push_queue WHERE notification_id=? AND subscription_id=?');
      const retry = db.prepare(`
        UPDATE push_queue SET attempts=attempts+1,next_attempt=? WHERE notification_id=? AND subscription_id=?
      `);
      await Promise.all(due.map(async job => {
        const args = [job.notification_id, job.subscription_id];
        try {
          await sendNotification(JSON.parse(job.subscription), JSON.stringify({
            id: job.notification_id, title: job.title, body: job.body, route: job.route,
          }), config);
          remove.run(...args);
        } catch (error) {
          if ([404, 410].includes(error.statusCode)) {
            db.prepare('DELETE FROM subscriptions WHERE id=?').run(job.subscription_id);
          } else if (job.attempts >= 3 || (error.statusCode && error.statusCode < 500 && error.statusCode !== 429)) {
            remove.run(...args);
            console.warn('Pengiriman push gagal. Kode:', error.statusCode || error.code || 'unknown');
          } else {
            retry.run(Date.now() + (2 ** job.attempts) * minute, ...args);
          }
        }
      }));
    } finally {
      running = false;
    }
  };
}
