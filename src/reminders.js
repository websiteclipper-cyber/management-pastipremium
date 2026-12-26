import { sendNotification } from 'web-push';
import { elapsed, minute, workday, isWorkday, timestamp, reminderDayKey } from './domain.js';
import { getSetting, notify } from './store.js';
import { daySchedules, weekday } from './payroll.js';

export function scheduleReminders(db, now = Date.now()) {
  const day = workday(now);
  return db.transaction(async tx => {
    const settings = await getSetting(tx, 'business');
    const shifts = await tx.all(`
      SELECT s.*,
        COALESCE((SELECT r.target FROM daily_requests r
          WHERE r.user_id=s.user_id AND r.day=s.day AND r.kind='target' AND r.status='approved'
          ORDER BY r.reviewed_at DESC,r.id DESC LIMIT 1), s.target) AS daily_target,
        (SELECT COUNT(*) FROM videos v WHERE v.shift_id=s.id AND v.status IN ('pending','approved')) AS submitted,
        EXISTS(SELECT 1 FROM blockers b WHERE b.shift_id=s.id AND b.resolved_at IS NULL) AS blocked
      FROM shifts s WHERE s.end_at IS NULL AND s.detached_at IS NULL
    `);
    for (const shift of shifts) {
      const worked = elapsed(shift, now).effective;
      const targetMs = shift.minutes * minute;
      if (worked >= targetMs + 60 * minute) {
        await notify(tx, shift.user_id, reminderDayKey(shift, 'missing'), 'Check-out belum tercatat',
          'Jika sudah pulang, ajukan koreksi untuk mencatat jam pulang yang sebenarnya.', 'hari-ini', now);
      } else if (worked >= targetMs) {
        await notify(tx, shift.user_id, reminderDayKey(shift, 'checkout'), 'Durasi kerja sudah tercapai',
          'Cek progres konten dan catat jam pulang saat selesai bekerja.', 'hari-ini', now);
      } else if (!shift.pause_at && !shift.blocked && worked >= targetMs / 2 && shift.submitted < Math.ceil(shift.daily_target / 2)) {
        await notify(tx, shift.user_id, reminderDayKey(shift, 'progress'), 'Saatnya cek progres konten',
          'Link yang tercatat saat ini ' + shift.submitted + ' dari target ' + shift.daily_target + ' video.', 'konten', now);
      }
    }
    const regularDay = isWorkday(day, settings);
    const schedules = new Map((await daySchedules(tx, day)).map(plan => [plan.user_id, plan.weekday]));
    if ((regularDay || schedules.size) && settings.cutoff && now >= timestamp(day, settings.cutoff)) {
      const missing = await tx.all(`
        SELECT u.id FROM users u WHERE u.role='employee' AND u.archived_day IS NULL AND u.joined_day<=?
          AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.day=? AND s.user_id=u.id)
          AND NOT EXISTS (SELECT 1 FROM daily_requests r
            WHERE r.day=? AND r.user_id=u.id AND r.kind='leave' AND r.status='approved')
      `, day, day, day);
      for (const user of missing) {
        const rest = schedules.get(user.id);
        if (rest == null ? !regularDay : rest === weekday(day)) continue;
        await notify(tx, user.id, 'checkin:' + day + ':' + user.id, 'Check-in belum tercatat',
          'Catat jam masuk saat mulai bekerja.', 'hari-ini', now);
      }
    }
    if ((regularDay || [...schedules.values()].some(rest => rest !== weekday(day))) && now >= timestamp(day, '21:00')) {
      const { waiting } = await tx.get("SELECT COUNT(*) AS waiting FROM videos WHERE status='pending'");
      const { open } = await tx.get(`
        SELECT COUNT(*) AS open FROM blockers WHERE resolved_at IS NULL
      `);
      for (const owner of await tx.all("SELECT id FROM users WHERE role='owner'")) {
        await notify(tx, owner.id, 'daily:' + day + ':' + owner.id, 'Ringkasan operasional hari ini',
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

export async function deliverPush(db, send = sendNotification) {
  const { due, keys } = await db.transaction(async tx => {
    const now = Date.now();
    const due = await tx.all(`
      SELECT q.*,s.subscription,n.title,n.body,n.route FROM push_queue q
      JOIN subscriptions s ON s.id=q.subscription_id JOIN notifications n ON n.id=q.notification_id
      WHERE q.next_attempt<=? AND s.user_id=n.user_id ORDER BY q.next_attempt LIMIT 30
    `, now);
    for (const job of due) {
      await tx.run('UPDATE push_queue SET next_attempt=? WHERE notification_id=? AND subscription_id=?',
        now + 2 * minute, job.notification_id, job.subscription_id);
    }
    return { due, keys: due.length ? await getSetting(tx, 'vapid') : null };
  });
  if (!keys) return;
  const config = {
    timeout: 5000, TTL: 8 * 60 * 60,
    vapidDetails: {
      subject: process.env.VAPID_SUBJECT || 'mailto:admin@ruangkerja.local',
      publicKey: keys.publicKey, privateKey: keys.privateKey,
    },
  };
  const remove = 'DELETE FROM push_queue WHERE notification_id=? AND subscription_id=?';
  const retry = 'UPDATE push_queue SET attempts=attempts+1,next_attempt=? WHERE notification_id=? AND subscription_id=?';
  await Promise.all(due.map(async job => {
    const args = [job.notification_id, job.subscription_id];
    try {
      await send(JSON.parse(job.subscription), JSON.stringify({
        id: job.notification_id, title: job.title, body: job.body, route: job.route,
      }), config);
    } catch (error) {
      if ([404, 410].includes(error.statusCode)) {
        await db.run('DELETE FROM subscriptions WHERE id=?', job.subscription_id);
      } else if (job.attempts >= 3 || (error.statusCode && error.statusCode < 500 && error.statusCode !== 429)) {
        await db.run(remove, ...args);
        console.warn('Pengiriman push gagal. Kode:', error.statusCode || error.code || 'unknown');
      } else {
        await db.run(retry, Date.now() + (2 ** job.attempts) * minute, ...args);
      }
      return;
    }
    await db.run(remove, ...args);
  }));
}
