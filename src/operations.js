import { elapsed, minute, workday, validDay, parseLocal, videoLink, isWorkday, dayLength } from './domain.js';
import { audit, getSetting, notify } from './store.js';
import { bonusVideoIds, maxIncentiveAmount } from '../public/video-incentives.js';
import { addDays, daySchedules, mondayOf, readPayroll, restDate, salaryMinutes, weekday } from './payroll.js';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireValue(ok, message, status = 400) {
  if (!ok) throw new RequestError(status, message);
}

export const clean = (value, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
export const findUserEmployee = (db, id) => db.get("SELECT id,name,username FROM users WHERE id=? AND role='employee'", id);
export const findActiveEmployee = (db, id) => db.get(
  "SELECT id,name,username,joined_day FROM users WHERE id=? AND role='employee' AND archived_day IS NULL", id);

async function requireActiveEmployee(db, id) {
  requireValue(await findActiveEmployee(db, id), 'Akun karyawan sudah tidak aktif.', 403);
}

export const currentShift = (db, userId) => db.get('SELECT * FROM shifts WHERE user_id=? AND end_at IS NULL AND detached_at IS NULL', userId);

export async function savePayrollSchedule(db, user, data, now = Date.now()) {
  const today = workday(now);
  const monday = mondayOf(today);
  const id = user.role === 'owner' ? data.userId : user.id;
  const week = data.week;
  requireValue(integer(id, 1, 2147483647) && integer(data.weekday, 1, 7)
    && [monday, addDays(monday, 7)].includes(week), 'Pilih karyawan, minggu, dan satu hari libur Senin–Minggu.');
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, id);
    const previous = await tx.get(`
      SELECT weekday FROM payroll_schedules WHERE user_id=? AND week_start<=? ORDER BY week_start DESC LIMIT 1
    `, id, week);
    if (previous?.weekday === data.weekday) return { ok: true };
    const day = restDate({ week_start: week, weekday: data.weekday });
    const previousDay = previous && restDate({ week_start: week, weekday: previous.weekday });
    requireValue(day >= today && (!previousDay || previousDay >= today),
      'Hari libur minggu ini sudah lewat. Pilih jadwal minggu depan.');
    requireValue(!await tx.get('SELECT id FROM shifts WHERE user_id=? AND day=?', id, day),
      'Sudah ada absensi pada tanggal tersebut. Pilih hari libur lain.');
    await tx.run(`
      INSERT INTO payroll_schedules(user_id,week_start,weekday) VALUES(?,?,?)
      ON CONFLICT(user_id,week_start) DO UPDATE SET weekday=excluded.weekday
    `, id, week, data.weekday);
    await audit(tx, user, 'payroll_schedule', 'user', id, { week, weekday: data.weekday });
    return { ok: true };
  });
}

export async function archiveEmployee(db, owner, id, now = Date.now()) {
  requireValue(owner.role === 'owner', 'Akses ini hanya tersedia untuk owner.', 403);
  requireValue(integer(id, 1, 2147483647), 'Karyawan tidak ditemukan.', 404);
  return db.transaction(async tx => {
    requireValue(await findActiveEmployee(tx, id), 'Karyawan aktif tidak ditemukan.', 404);
    await tx.run('UPDATE users SET archived_day=? WHERE id=?', workday(now), id);
    await tx.run('DELETE FROM sessions WHERE user_id=?', id);
    await tx.run('DELETE FROM subscriptions WHERE user_id=?', id);
    await tx.run('UPDATE shifts SET detached_at=? WHERE user_id=? AND end_at IS NULL AND detached_at IS NULL', now, id);
    await audit(tx, owner, 'archive_employee', 'user', id, {});
    return { ok: true };
  });
}

const shiftSelect = `
  SELECT s.*, u.name, u.username,
    COALESCE(v.submitted,0) AS submitted, COALESCE(v.approved,0) AS approved,
    COALESCE(v.pending,0) AS pending, COALESCE(v.revisions,0) AS revisions,
    COALESCE(v.bonus,0) AS bonus, COALESCE(v.amount,0) AS amount,
    COALESCE(v.paid,0) AS paid, COALESCE(b.blockers,0) AS blockers
  FROM shifts s JOIN users u ON u.id=s.user_id
  LEFT JOIN (
    SELECT shift_id, COUNT(*) AS submitted,
      SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) AS approved, SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status='revision' THEN 1 ELSE 0 END) AS revisions, SUM(CASE WHEN category='bonus' THEN 1 ELSE 0 END) AS bonus,
      SUM(amount) AS amount, SUM(CASE WHEN payment_id IS NOT NULL THEN amount ELSE 0 END) AS paid
    FROM videos GROUP BY shift_id
  ) v ON v.shift_id=s.id
  LEFT JOIN (
    SELECT shift_id, COUNT(*) AS blockers FROM blockers WHERE resolved_at IS NULL GROUP BY shift_id
  ) b ON b.shift_id=s.id
`;

const approvedInShift = `CASE WHEN v.status='pending' THEN (
  SELECT COUNT(*) FROM videos approved WHERE approved.shift_id=v.shift_id AND approved.status='approved'
) END AS approved_in_shift`;

const videoSelect = `
  SELECT v.id, v.shift_id, v.url, v.platform, v.status, v.category, v.amount, v.submitted_at, v.reviewed_at,
    v.reason, v.bonus_reason, v.payment_id, s.day, s.user_id, s.target, s.rate, u.name, ${approvedInShift},
    p.paid_at, reviewer.name AS reviewer
  FROM videos v JOIN shifts s ON s.id=v.shift_id JOIN users u ON u.id=s.user_id
  LEFT JOIN payments p ON p.id=v.payment_id LEFT JOIN users reviewer ON reviewer.id=v.reviewer_id
`;

export async function appState(db, user, params, now = Date.now()) {
  const state = await db.read(tx => readState(tx, user, params, now));
  return { ...state, ...await readStock(db) };
}

// Best-effort and isolated in its own transaction: if the stock tables are not
// migrated yet, degrade to an empty stock instead of failing the whole app.
async function readStock(db) {
  try {
    return await db.read(async tx => ({
      stock: await tx.all(`
        SELECT a.id, a.product, a.type, a.email, a.password, a.twofa, a.code_url, a.capacity, a.note, a.created_at,
          COALESCE(SUM(CASE WHEN s.status='available' THEN 1 ELSE 0 END),0) AS available,
          COALESCE(SUM(CASE WHEN s.status='sent' THEN 1 ELSE 0 END),0) AS sent
        FROM stock_accounts a LEFT JOIN stock_slots s ON s.account_id=a.id
        WHERE a.archived_at IS NULL
        GROUP BY a.id
        ORDER BY a.product, a.created_at DESC, a.id DESC
      `),
      stockSlots: await tx.all(`
        SELECT s.id, s.account_id, s.status, s.buyer, s.sent_at, u.name AS sent_by
        FROM stock_slots s JOIN stock_accounts a ON a.id=s.account_id LEFT JOIN users u ON u.id=s.sent_by
        WHERE a.archived_at IS NULL
        ORDER BY s.sent_at DESC, s.id DESC
      `),
    }));
  } catch (error) {
    console.error('Gagal memuat stok akun:', error?.code || error?.message || error);
    return { stock: [], stockSlots: [] };
  }
}

async function readState(db, user, params, now) {
  const today = workday(now);
  const day = params.get('day') || today;
  const from = params.get('from') || today.slice(0, 8) + '01';
  const to = params.get('to') || today;
  requireValue(validDay(day) && validDay(from) && validDay(to) && from <= to, 'Periode tanggal tidak valid.');
  const settings = await getSetting(db, 'business');
  const owner = user.role === 'owner';
  const team = owner ? await db.all("SELECT id,name,username,joined_day FROM users WHERE role='employee' AND archived_day IS NULL ORDER BY name") : [];
  const formerTeam = owner ? await db.all(`
    SELECT u.id,u.name,u.username,u.joined_day FROM users u
    WHERE u.role='employee' AND u.archived_day IS NOT NULL AND u.joined_day<=?
      AND (u.archived_day>? OR EXISTS (SELECT 1 FROM shifts s WHERE s.user_id=u.id AND s.day=?)
        OR EXISTS (SELECT 1 FROM daily_requests r WHERE r.user_id=u.id AND r.day=? AND r.status='approved'))
    ORDER BY u.name
  `, day, day, day, day) : [];
  const attendance = owner
    ? await db.all(shiftSelect + ' WHERE s.day=? ORDER BY u.name', day)
    : await db.all(shiftSelect + ' WHERE s.user_id=? AND (s.day=? OR s.day=?) ORDER BY s.day DESC', user.id, day, today);
  const activeBase = owner ? null : await currentShift(db, user.id);
  const active = activeBase
    ? attendance.find(s => s.id === activeBase.id) ?? await db.get(shiftSelect + ' WHERE s.id=?', activeBase.id)
    : null;
  const history = await db.all(shiftSelect + ' WHERE s.day BETWEEN ? AND ?' + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY s.day DESC,u.name', ...(owner ? [from, to] : [from, to, user.id]));
  const videos = await db.all(videoSelect + (owner ? ' WHERE (s.day=? OR v.status=\'pending\')' : ' WHERE s.user_id=? AND (s.day=? OR s.day=?)')
    + ' ORDER BY s.day DESC, v.submitted_at DESC, v.id DESC', ...(owner ? [day] : [user.id, day, active?.day ?? day]));
  const range = owner ? [from, to] : [from, to, user.id];
  const totals = await db.all(`
    SELECT u.id AS user_id, u.name,
      COUNT(*) AS count, SUM(v.amount) AS amount,
      SUM(CASE WHEN v.payment_id IS NOT NULL THEN v.amount ELSE 0 END) AS paid
    FROM videos v JOIN shifts s ON s.id=v.shift_id JOIN users u ON u.id=s.user_id
    WHERE s.day BETWEEN ? AND ? AND v.category='bonus'
  ` + (owner ? '' : ' AND u.id=?') + ' GROUP BY u.id ORDER BY u.name', ...range);
  const bonusVideos = await db.all(videoSelect + ' WHERE s.day BETWEEN ? AND ? AND v.category=\'bonus\''
    + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY s.day DESC, v.id DESC', ...range);
  const payments = await db.all(`
    SELECT p.*,u.name FROM payments p JOIN users u ON u.id=p.user_id
    WHERE p.from_day<=? AND p.to_day>=?
  ` + (owner ? '' : ' AND p.user_id=?') + ' ORDER BY p.paid_at DESC LIMIT 100', ...(owner ? [to, from] : [to, from, user.id]));
  const blockers = await db.all(`
    SELECT b.*, s.day, s.user_id, u.name FROM blockers b JOIN shifts s ON s.id=b.shift_id JOIN users u ON u.id=s.user_id
    WHERE (s.day=? OR b.resolved_at IS NULL)
  ` + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY b.created_at DESC', ...(owner ? [day] : [day, user.id]));
  const corrections = await db.all(`
    SELECT c.*,s.day,s.user_id,u.name FROM corrections c JOIN shifts s ON s.id=c.shift_id JOIN users u ON u.id=s.user_id
    WHERE (s.day BETWEEN ? AND ? OR c.status='pending')
  ` + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY c.created_at DESC', ...range);
  const dailyRequests = await db.all(`
    SELECT r.*,u.name,reviewer.name AS reviewer
    FROM daily_requests r JOIN users u ON u.id=r.user_id LEFT JOIN users reviewer ON reviewer.id=r.reviewer_id
    WHERE (r.day BETWEEN ? AND ? OR r.day IN (?,?,?) OR r.status='pending' OR r.reviewed_at>=?)
  ` + (owner ? '' : ' AND r.user_id=?') + ' ORDER BY COALESCE(r.reviewed_at, r.created_at) DESC, r.id DESC',
  ...[from, to, day, today, active?.day ?? today, now - 30 * dayLength], ...(owner ? [] : [user.id]));
  const notifications = await db.all('SELECT id,title,body,route,created_at,read_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40', user.id);
  const schedules = {};
  for (const date of new Set([day, today])) {
    schedules[date] = Object.fromEntries((await daySchedules(db, date, owner ? undefined : user.id))
      .map(plan => [plan.user_id, plan.weekday]));
  }
  const requestedMonth = params.get('salaryMonth');
  const month = requestedMonth === 'current' ? today.slice(0, 7) : requestedMonth;
  requireValue(month == null || (/^\d{4}-\d{2}$/.test(month) && validDay(month + '-01')), 'Bulan gaji tidak valid.');
  const payroll = month == null ? undefined : await readPayroll(db, user, month, today);
  return { today, day, from, to, now, settings, team, formerTeam, attendance, active, history, videos, totals, bonusVideos, payments, blockers, corrections,
    dailyRequests, notifications, schedules, payroll, salaryMinutes, expectedDay: isWorkday(day, settings), yesterday: workday(now - dayLength),
  };
}

export async function attendanceAction(db, user, data, now = Date.now()) {
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, user.id);
    const shift = await currentShift(tx, user.id);
    const action = data.action;
    if (action === 'in') {
      requireValue(!shift, 'Masih ada sesi berjalan. Akhiri sesi atau ajukan koreksi dulu.');
      const day = workday(now);
      const existing = await tx.get('SELECT id,provisional FROM shifts WHERE user_id=? AND day=?', user.id, day);
      const canRestart = existing?.provisional && !await tx.get("SELECT id FROM corrections WHERE shift_id=? AND status='pending'", existing.id);
      requireValue(!existing || canRestart, 'Absensi hari ini sudah tercatat atau menunggu koreksi.');
      const settings = await getSetting(tx, 'business');
      const [plan] = await daySchedules(tx, day, user.id);
      requireValue(plan?.weekday !== weekday(day), 'Hari ini adalah jadwal libur mingguan.');
      const minutes = plan ? salaryMinutes : settings.minutes;
      let id = existing?.id;
      if (canRestart) {
        await tx.run('UPDATE shifts SET start_at=?,detached_at=NULL,provisional=0,minutes=?,target=?,rate=? WHERE id=?', now, minutes, settings.target, settings.rate, id);
      } else {
        id = await tx.insert('INSERT INTO shifts(user_id,day,start_at,minutes,target,rate) VALUES(?,?,?,?,?,?)', user.id, day, now, minutes, settings.target, settings.rate);
      }
      await audit(tx, user, 'check_in', 'shift', id, { time: now });
      return { id };
    }
    requireValue(shift, 'Belum ada sesi kerja yang berjalan.');
    if (action === 'pause') {
      requireValue(!shift.pause_at, 'Istirahat sudah dimulai.');
      await tx.run('UPDATE shifts SET pause_at=? WHERE id=?', now, shift.id);
    } else if (action === 'resume') {
      requireValue(shift.pause_at, 'Kamu sedang tidak beristirahat.');
      await tx.run('UPDATE shifts SET pause_at=NULL, break_ms=break_ms+? WHERE id=?', Math.max(0, now - shift.pause_at), shift.id);
    } else if (action === 'out') {
      const reason = clean(data.reason);
      const time = elapsed(shift, now);
      if (time.effective < shift.minutes * minute && !reason) {
        const permission = await tx.get(`SELECT id FROM daily_requests
          WHERE user_id=? AND day=? AND kind='early_leave' AND status='approved'`, user.id, shift.day);
        requireValue(permission, 'Tuliskan alasan jika durasi kerja masih kurang.');
      }
      await tx.run('UPDATE shifts SET end_at=?, pause_at=NULL, break_ms=?, early_reason=? WHERE id=?', now, time.breakMs, reason || null, shift.id);
    } else {
      throw new RequestError(400, 'Tindakan absensi tidak dikenal.');
    }
    await audit(tx, user, action, 'shift', shift.id, { time: now, reason: action === 'out' ? clean(data.reason) : undefined });
    return { id: shift.id };
  });
}

export async function submitLinks(db, user, data, now = Date.now()) {
  requireValue(typeof data.links === 'string' && data.links.length <= 110_000, 'Masukkan link video.');
  const lines = data.links.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  requireValue(lines.length > 0 && lines.length <= 100, 'Kirim antara 1 dan 100 link sekali setor.');
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, user.id);
    const active = await currentShift(tx, user.id);
    const shift = data.shiftId
      ? await tx.get('SELECT * FROM shifts WHERE id=? AND user_id=?', data.shiftId, user.id)
      : active ?? await tx.get('SELECT * FROM shifts WHERE user_id=? AND day=?', user.id, workday(now));
    requireValue(shift && !shift.provisional, 'Pilih hari dengan absensi yang sudah tercatat.');
    const errors = [];
    let inserted = 0;
    for (const [index, line] of lines.entries()) {
      const link = videoLink(line);
      const added = link && await tx.run(`
        INSERT INTO videos(shift_id,url,video_key,platform,submitted_at) VALUES(?,?,?,?,?)
        ON CONFLICT(video_key) WHERE status<>'rejected' DO NOTHING
      `, shift.id, link.url, link.key, link.platform, now);
      if (!added) {
        errors.push({ line: index + 1, input: line.slice(0, 180), message: link ? 'Link video sudah pernah diklaim.' : 'Format alamat video tidak valid.' });
      } else {
        inserted++;
      }
    }
    if (inserted) await audit(tx, user, 'submit', 'shift', shift.id, { count: inserted });
    return { inserted, errors };
  });
}

export async function resubmit(db, user, id, data, now = Date.now()) {
  const link = videoLink(data.url);
  requireValue(link, 'Format alamat video tidak valid.');
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, user.id);
    const video = await tx.get(videoSelect + ' WHERE v.id=? AND s.user_id=?', id, user.id);
    requireValue(video?.status === 'revision', 'Video ini tidak dapat dikirim ulang.', 409);
    requireValue(!await tx.get("SELECT id FROM videos WHERE video_key=? AND id<>? AND status<>'rejected'", link.key, id),
      'Link video sudah pernah diklaim.', 409);
    await tx.run("UPDATE videos SET url=?,video_key=?,platform=?,status='pending',submitted_at=?,reviewed_at=NULL,reviewer_id=NULL,reason=NULL WHERE id=?", link.url, link.key, link.platform, now, id);
    await audit(tx, user, 'resubmit', 'video', id, { oldUrl: video.url, newUrl: link.url, previousReason: video.reason });
    return { id };
  });
}

export async function reviewVideos(db, user, data, now = Date.now()) {
  requireValue(user.role === 'owner', 'Akses ini hanya tersedia untuk owner.', 403);
  const { ids, status, customBonuses = [] } = data;
  const reason = clean(data.reason);
  requireValue(Array.isArray(ids) && ids.length > 0 && ids.length <= 200 && ids.every(id => integer(id, 1, Number.MAX_SAFE_INTEGER)),
    'Pilih maksimal 200 video untuk ditinjau.');
  requireValue(['approved', 'revision', 'rejected'].includes(status), 'Keputusan review tidak valid.');
  requireValue(status === 'approved' || reason, 'Tuliskan alasan keputusan.');
  const selected = [...new Set(ids)];
  requireValue(Array.isArray(customBonuses) && customBonuses.length <= selected.length
    && (!customBonuses.length || status === 'approved'), 'Insentif khusus hanya dapat disimpan saat menyetujui video.');
  const overrides = new Map();
  for (const entry of customBonuses) {
    requireValue(entry && selected.includes(entry.videoId) && !overrides.has(entry.videoId),
      'Pilihan video untuk insentif khusus tidak valid.');
    const customReason = clean(entry.reason);
    requireValue(integer(entry.amount, 1, maxIncentiveAmount) && customReason,
      'Isi nominal khusus Rp1–Rp1.000.000 dan alasan untuk video #' + entry.videoId + '.');
    overrides.set(entry.videoId, { amount: entry.amount, reason: customReason });
  }
  return db.transaction(async tx => {
    const unique = await tx.all(`
      SELECT v.*,s.target,s.rate,s.user_id,${approvedInShift} FROM videos v JOIN shifts s ON s.id=v.shift_id
      WHERE v.id IN (${selected.map(() => '?').join(',')})
      ORDER BY v.submitted_at, v.id
    `, ...selected);
    requireValue(unique.length === selected.length && unique.every(video => video.status === 'pending'),
      'Antrean sudah berubah. Muat ulang dan pilih kembali.', 409);
    const bonusIds = status === 'approved' ? bonusVideoIds(unique) : new Set();
    for (const id of overrides.keys()) {
      requireValue(bonusIds.has(id), 'Video #' + id + ' masih masuk kuota pokok. Muat ulang untuk mengecek antrean review.', 409);
    }
    const touched = new Map();
    for (const video of unique) {
      const bonus = bonusIds.has(video.id);
      const category = status === 'approved' ? (bonus ? 'bonus' : 'base') : null;
      const custom = overrides.get(video.id);
      const amount = bonus ? (custom?.amount ?? video.rate) : 0;
      const bonusReason = custom?.reason ?? null;
      await tx.run('UPDATE videos SET status=?,category=?,amount=?,reviewed_at=?,reviewer_id=?,reason=?,bonus_reason=? WHERE id=?',
        status, category, amount, now, user.id, reason || null, bonusReason, video.id);
      await audit(tx, user, status, 'video', video.id, { category, amount, reason, ...(custom && { bonusReason }) });
      const result = touched.get(video.user_id) ?? { count: 0, firstId: video.id };
      result.count++;
      touched.set(video.user_id, result);
    }
    const copy = { approved: 'disetujui', revision: 'perlu revisi', rejected: 'ditolak' };
    for (const [id, result] of touched) {
      await notify(tx, id, 'review:' + result.firstId + ':' + now, 'Hasil review konten',
        result.count + ' video ' + copy[status] + '.' + (reason ? ' ' + reason : ''), 'konten', now);
    }
    return { count: unique.length };
  });
}

export async function addBlocker(db, user, data, now = Date.now()) {
  const kind = clean(data.kind, 80);
  const note = clean(data.note);
  requireValue(['Bahan konten belum tersedia','Akun atau akses bermasalah','Unggahan gagal','Kendala lain'].includes(kind) && note,
    'Pilih kendala dan tuliskan keterangannya.');
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, user.id);
    const shift = await currentShift(tx, user.id) ?? await tx.get('SELECT * FROM shifts WHERE user_id=? AND day=?', user.id, workday(now));
    requireValue(shift, 'Check-in dulu sebelum melaporkan kendala.');
    const id = await tx.insert('INSERT INTO blockers(shift_id,kind,note,created_at) VALUES(?,?,?,?)', shift.id, kind, note, now);
    await audit(tx, user, 'report', 'blocker', id, { kind });
    for (const owner of await tx.all("SELECT id FROM users WHERE role='owner'")) {
      await notify(tx, owner.id, 'blocker:' + id, 'Kendala baru dari ' + user.name, kind + '. ' + note, 'absensi', now);
    }
    return { id };
  });
}

export async function resolveBlocker(db, user, id, data, now = Date.now()) {
  const resolution = clean(data.resolution);
  requireValue(resolution, 'Isi catatan penyelesaian.');
  return db.transaction(async tx => {
    const blocker = await tx.get('SELECT b.*,s.user_id FROM blockers b JOIN shifts s ON s.id=b.shift_id WHERE b.id=?', id);
    requireValue(blocker && !blocker.resolved_at, 'Kendala sudah ditangani atau tidak ditemukan.', 409);
    await tx.run('UPDATE blockers SET resolved_at=?,resolution=? WHERE id=?', now, resolution, id);
    await audit(tx, user, 'resolve', 'blocker', id, { resolution });
    await notify(tx, blocker.user_id, 'blocker-done:' + id, 'Kendala ditangani', resolution, 'hari-ini', now);
    return { id };
  });
}

export async function requestCorrection(db, user, data, now = Date.now()) {
  const start = parseLocal(data.start);
  const end = parseLocal(data.end);
  const breaks = data.breaks;
  const reason = clean(data.reason);
  requireValue((data.shiftId == null || integer(data.shiftId, 1, Number.MAX_SAFE_INTEGER)) && Number.isFinite(start) && Number.isFinite(end)
    && start < end && end <= now && integer(breaks, 0, Math.floor((end - start) / minute)) && reason,
    'Periksa jam masuk, jam pulang, durasi istirahat, dan alasan.');
  return db.transaction(async tx => {
    await requireActiveEmployee(tx, user.id);
    const day = workday(start);
    let shift = data.shiftId
      ? await tx.get('SELECT * FROM shifts WHERE id=? AND user_id=?', data.shiftId, user.id)
      : await tx.get('SELECT * FROM shifts WHERE day=? AND user_id=?', day, user.id);
    if (!data.shiftId && !shift) {
      requireValue(day >= user.joined_day, 'Tanggal absensi sebelum akun dibuat. Hubungi owner.');
      const settings = await getSetting(tx, 'business');
      const [plan] = await daySchedules(tx, day, user.id);
      const id = await tx.insert(`
        INSERT INTO shifts(user_id,day,start_at,detached_at,provisional,minutes,target,rate) VALUES(?,?,?,?,1,?,?,?)
      `, user.id, day, start, now, plan ? salaryMinutes : settings.minutes, settings.target, settings.rate);
      shift = await tx.get('SELECT * FROM shifts WHERE id=?', id);
    }
    requireValue(shift && workday(start) === shift.day, 'Tanggal masuk harus sama dengan tanggal absensi yang dikoreksi.');
    requireValue(!await tx.get("SELECT id FROM corrections WHERE shift_id=? AND status='pending'", shift.id),
      'Koreksi untuk absensi ini masih menunggu persetujuan.');
    await checkOverlap(tx, shift, start, end, now);
    if (!shift.end_at) await tx.run('UPDATE shifts SET detached_at=COALESCE(detached_at,?) WHERE id=?', now, shift.id);
    const id = await tx.insert(`
      INSERT INTO corrections(shift_id,start_at,end_at,break_minutes,reason,created_at) VALUES(?,?,?,?,?,?)
    `, shift.id, start, end, breaks, reason, now);
    await audit(tx, user, 'request_correction', 'shift', shift.id, { correctionId: id, start, end, breaks, reason });
    return { id };
  });
}

async function checkOverlap(tx, shift, start, end, now) {
  const overlap = await tx.get(`
    SELECT id FROM shifts WHERE user_id=? AND id<>? AND provisional=0 AND start_at<? AND COALESCE(end_at,detached_at,?)>?
  `, shift.user_id, shift.id, end, now, start);
  requireValue(!overlap, 'Jam yang diajukan bertumpang tindih dengan sesi lain.', 409);
}

export async function decideCorrection(db, user, id, data, now = Date.now()) {
  const { status } = data;
  const response = clean(data.response);
  requireValue(status === 'approved' || (status === 'rejected' && response), 'Isi alasan jika koreksi ditolak.');
  return db.transaction(async tx => {
    const correction = await tx.get('SELECT * FROM corrections WHERE id=?', id);
    requireValue(correction?.status === 'pending', 'Koreksi sudah ditangani atau tidak ditemukan.', 409);
    const old = await tx.get('SELECT * FROM shifts WHERE id=?', correction.shift_id);
    if (status === 'approved') {
      await checkOverlap(tx, old, correction.start_at, correction.end_at, now);
      await tx.run('UPDATE shifts SET start_at=?,end_at=?,corrected_break=?,pause_at=NULL,detached_at=NULL,provisional=0,early_reason=? WHERE id=?', correction.start_at, correction.end_at, correction.break_minutes, correction.reason, old.id);
    }
    await tx.run('UPDATE corrections SET status=?,response=?,reviewed_at=? WHERE id=?', status, response || null, now, id);
    await audit(tx, user, 'correction_' + status, 'shift', old.id, { previous: old, correctionId: id, response });
    await notify(tx, old.user_id, 'correction:' + id, 'Koreksi absensi ' + (status === 'approved' ? 'disetujui' : 'ditolak'),
      response || 'Lihat riwayat absensi untuk detailnya.', 'riwayat', now);
    return { id };
  });
}

const requestLabels = { leave: 'Izin tidak masuk', early_leave: 'Izin pulang lebih awal', target: 'Penyesuaian target' };

export async function addDailyRequest(db, user, data, now = Date.now()) {
  const direct = user.role === 'owner';
  requireValue(direct || user.role === 'employee', 'Akses pengajuan ditolak.', 403);
  const { day, kind } = data;
  const reason = clean(data.reason);
  requireValue(validDay(day) && Object.hasOwn(requestLabels, kind) && reason, 'Lengkapi tanggal, jenis, dan alasan.');
  requireValue(!direct || kind === 'target', 'Owner dapat menetapkan penyesuaian target.');
  requireValue(!direct || integer(data.userId, 1, Number.MAX_SAFE_INTEGER), 'Pilih karyawan.');
  const target = kind === 'target' ? data.target : null;
  requireValue(kind !== 'target' || integer(target, 0, 300), 'Target harus bilangan bulat antara 0 dan 300 video.');
  return db.transaction(async tx => {
    const employee = await findActiveEmployee(tx, direct ? data.userId : user.id);
    requireValue(employee, 'Karyawan aktif tidak ditemukan.', 404);
    requireValue(day >= employee.joined_day, 'Tanggal mendahului tanggal bergabung karyawan.');
    const duplicate = await tx.get(`SELECT id FROM daily_requests WHERE user_id=? AND day=? AND kind=?
      AND (status='pending' OR (kind <> 'target' AND status='approved'))`, employee.id, day, kind);
    requireValue(!duplicate, 'Sudah ada pengajuan aktif untuk jenis dan tanggal ini.', 409);
    const status = direct ? 'approved' : 'pending';
    const id = await tx.insert(`INSERT INTO daily_requests(user_id,day,kind,target,reason,status,created_at,reviewed_at,reviewer_id)
      VALUES(?,?,?,?,?,?,?,?,?)`, employee.id, day, kind, target, reason, status, now, direct ? now : null, direct ? user.id : null);
    await audit(tx, user, direct ? 'daily_request_approved' : 'daily_request_submitted', 'daily_request', id, { day, kind, target, reason });
    if (direct) {
      await notify(tx, employee.id, 'daily-request:' + id, 'Target harian disesuaikan',
        day + ' · ' + target + ' video. Lihat Pengajuan untuk detail.', 'pengajuan', now);
    } else {
      for (const owner of await tx.all("SELECT id FROM users WHERE role='owner'")) {
        await notify(tx, owner.id, 'daily-request-pending:' + id + ':' + owner.id, 'Pengajuan menunggu tinjauan', requestLabels[kind] + ' · ' + day, 'pengajuan', now);
      }
    }
    return { id };
  });
}

export async function decideDailyRequest(db, user, id, data, now = Date.now()) {
  requireValue(user.role === 'owner', 'Hanya owner yang dapat meninjau pengajuan.', 403);
  const { status } = data;
  const response = clean(data.response);
  requireValue(status === 'approved' || (status === 'rejected' && response), 'Isi alasan jika pengajuan ditolak.');
  return db.transaction(async tx => {
    const request = await tx.get('SELECT * FROM daily_requests WHERE id=?', id);
    requireValue(request?.status === 'pending', 'Pengajuan sudah ditangani atau tidak ditemukan.', 409);
    await tx.run('UPDATE daily_requests SET status=?,response=?,reviewed_at=?,reviewer_id=? WHERE id=?',
      status, response || null, now, user.id, id);
    await audit(tx, user, 'daily_request_' + status, 'daily_request', id, { response });
    await notify(tx, request.user_id, 'daily-request:' + id,
      requestLabels[request.kind] + (status === 'approved' ? ' disetujui' : ' ditolak'),
      request.day + ' · Lihat Pengajuan untuk detail.', 'pengajuan', now);
    return { id };
  });
}

export async function recordPayment(db, user, data, now = Date.now()) {
  const { userId, from, to, videoIds } = data;
  requireValue(integer(userId, 1, Number.MAX_SAFE_INTEGER) && validDay(from) && validDay(to)
    && from <= to && await findUserEmployee(db, userId), 'Pilih karyawan dan periode pembayaran.');
  requireValue(Array.isArray(videoIds) && videoIds.length > 0 && videoIds.every(id => integer(id, 1, Number.MAX_SAFE_INTEGER)),
    'Daftar video pembayaran tidak valid.');
  return db.transaction(async tx => {
    const videos = await tx.all(`
      SELECT v.id,v.amount FROM videos v JOIN shifts s ON s.id=v.shift_id
      WHERE s.user_id=? AND s.day BETWEEN ? AND ? AND v.category='bonus' AND v.payment_id IS NULL
    `, userId, from, to);
    const expected = new Set(videoIds);
    requireValue(videos.length === expected.size && videos.every(video => expected.has(video.id)),
      'Daftar insentif sudah berubah. Muat ulang sebelum mencatat pembayaran.', 409);
    const amount = videos.reduce((sum, video) => sum + video.amount, 0);
    const note = clean(data.note);
    const id = await tx.insert(`
      INSERT INTO payments(user_id,from_day,to_day,amount,count,paid_at,actor_id,note) VALUES(?,?,?,?,?,?,?,?)
    `, userId, from, to, amount, videos.length, now, user.id, note || null);
    await tx.run(`
      UPDATE videos SET payment_id=? WHERE payment_id IS NULL AND category='bonus' AND shift_id IN (
        SELECT id FROM shifts WHERE user_id=? AND day BETWEEN ? AND ?
      )
    `, id, userId, from, to);
    await audit(tx, user, 'paid', 'payment', id, { amount, count: videos.length, userId, from, to });
    await notify(tx, userId, 'payment:' + id, 'Insentif ditandai sudah dibayar',
      'Pembayaran ' + videos.length + ' video tambahan telah dicatat.', 'insentif', now);
    return { id, amount };
  });
}

const stockTypes = ['private', 'sharing'];

function parseAccountLine(line) {
  // Pick the delimiter that appears most often so a stray separator inside a
  // field (for example a '|' inside a password) does not win over the real one.
  let separator = null;
  let best = 0;
  for (const char of ['----', '\t', '|', ';', ',']) {
    const count = line.split(char).length - 1;
    if (count > best) { best = count; separator = char; }
  }
  // Keep empty fields in place so an empty email or password is rejected
  // instead of silently shifting later values into the wrong column.
  const parts = (separator ? line.split(separator) : line.split(/\s+/)).map(part => part.trim());
  const email = (parts[0] ?? '').slice(0, 200);
  const password = (parts[1] ?? '').slice(0, 200);
  // The optional fourth field is an HTTP(S) link used to fetch the login code.
  // Pull it from whichever later column carries it, keep only http/https so it
  // is safe to render as a link, and leave the rest as the 2FA value.
  const rest = parts.slice(2);
  const urlIndex = rest.findIndex(part => /^https?:\/\//i.test(part));
  const codeUrl = urlIndex >= 0 ? rest.splice(urlIndex, 1)[0].slice(0, 500) : '';
  const twofa = rest.join(' ').trim().slice(0, 300);
  if (!email || !password) return null;
  return { email, password, twofa, codeUrl };
}

export async function addStock(db, user, data, now = Date.now()) {
  requireValue(user.role === 'owner' || user.role === 'employee', 'Akses ditolak.', 403);
  const product = clean(data.product, 60);
  const type = data.type;
  const note = clean(data.note, 200);
  requireValue(product.length >= 1, 'Isi nama produk akun.');
  requireValue(stockTypes.includes(type), 'Pilih jenis akun private atau sharing.');
  const capacity = type === 'sharing' ? data.capacity : 1;
  requireValue(integer(capacity, 1, 100), 'Kapasitas slot sharing harus bilangan bulat 1–100.');
  requireValue(typeof data.lines === 'string' && data.lines.length <= 100_000, 'Masukkan data akun.');
  const lines = data.lines.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  requireValue(lines.length > 0 && lines.length <= 200, 'Masukkan antara 1 dan 200 akun sekali tambah.');
  return db.transaction(async tx => {
    const errors = [];
    let inserted = 0;
    for (const [index, line] of lines.entries()) {
      const parsed = parseAccountLine(line);
      if (!parsed) {
        errors.push({ line: index + 1, input: line.slice(0, 120), message: 'Format minimal email dan password.' });
        continue;
      }
      const accountId = await tx.insert(`
        INSERT INTO stock_accounts(product,type,email,password,twofa,code_url,capacity,note,created_at,added_by)
        VALUES(?,?,?,?,?,?,?,?,?,?)
      `, product, type, parsed.email, parsed.password, parsed.twofa, parsed.codeUrl || null, capacity, note || null, now, user.id);
      for (let slot = 0; slot < capacity; slot++) {
        await tx.run('INSERT INTO stock_slots(account_id,status) VALUES(?,?)', accountId, 'available');
      }
      inserted++;
    }
    if (inserted) await audit(tx, user, 'add_stock', 'stock', inserted, { product, type, capacity, count: inserted });
    return { inserted, errors };
  });
}

export async function sendStockSlot(db, user, accountId, data, now = Date.now()) {
  requireValue(integer(accountId, 1, Number.MAX_SAFE_INTEGER), 'Akun stok tidak ditemukan.', 404);
  const buyer = clean(data.buyer, 120);
  return db.transaction(async tx => {
    const account = await tx.get('SELECT id FROM stock_accounts WHERE id=? AND archived_at IS NULL', accountId);
    requireValue(account, 'Akun stok tidak ditemukan.', 404);
    const slot = await tx.get("SELECT id FROM stock_slots WHERE account_id=? AND status='available' ORDER BY id LIMIT 1", accountId);
    requireValue(slot, 'Tidak ada slot tersedia untuk akun ini.', 409);
    await tx.run("UPDATE stock_slots SET status='sent',buyer=?,sent_at=?,sent_by=? WHERE id=?", buyer || null, now, user.id, slot.id);
    await audit(tx, user, 'send_stock_slot', 'stock_slot', slot.id, { accountId, buyer });
    return { id: slot.id };
  });
}

export async function returnStockSlot(db, user, id, now = Date.now()) {
  requireValue(integer(id, 1, Number.MAX_SAFE_INTEGER), 'Slot tidak ditemukan.', 404);
  return db.transaction(async tx => {
    const slot = await tx.get(`SELECT s.id, s.status FROM stock_slots s
      JOIN stock_accounts a ON a.id=s.account_id WHERE s.id=? AND a.archived_at IS NULL`, id);
    requireValue(slot?.status === 'sent', 'Slot ini belum dikirim atau tidak ditemukan.', 409);
    await tx.run("UPDATE stock_slots SET status='available',buyer=NULL,sent_at=NULL,sent_by=NULL WHERE id=?", id);
    await audit(tx, user, 'return_stock_slot', 'stock_slot', id, {});
    return { id };
  });
}

export async function archiveStockAccount(db, user, id, now = Date.now()) {
  requireValue(user.role === 'owner', 'Hanya owner yang dapat menghapus akun stok.', 403);
  requireValue(integer(id, 1, Number.MAX_SAFE_INTEGER), 'Akun stok tidak ditemukan.', 404);
  return db.transaction(async tx => {
    const account = await tx.get('SELECT id,product FROM stock_accounts WHERE id=? AND archived_at IS NULL', id);
    requireValue(account, 'Akun stok tidak ditemukan.', 404);
    await tx.run('UPDATE stock_accounts SET archived_at=? WHERE id=?', now, id);
    await audit(tx, user, 'archive_stock', 'stock', id, { product: account.product });
    return { id };
  });
}
