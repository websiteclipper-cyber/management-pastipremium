import { elapsed, minute, workday, validDay, parseLocal, videoLink, isWorkday, dayLength } from './domain.js';
import { audit, getSetting, notify, transact } from './store.js';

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
export const findUserEmployee = (db, id) => db.prepare("SELECT id,name,username FROM users WHERE id=? AND role='employee'").get(id);
export const currentShift = (db, userId) => db.prepare('SELECT * FROM shifts WHERE user_id=? AND end_at IS NULL AND detached_at IS NULL').get(userId);

const shiftSelect = `
  SELECT s.*, u.name, u.username,
    COALESCE(v.submitted,0) AS submitted, COALESCE(v.approved,0) AS approved,
    COALESCE(v.pending,0) AS pending, COALESCE(v.revisions,0) AS revisions,
    COALESCE(v.bonus,0) AS bonus, COALESCE(v.amount,0) AS amount,
    COALESCE(v.paid,0) AS paid, COALESCE(b.blockers,0) AS blockers
  FROM shifts s JOIN users u ON u.id=s.user_id
  LEFT JOIN (
    SELECT shift_id, COUNT(*) AS submitted,
      SUM(status='approved') AS approved, SUM(status='pending') AS pending,
      SUM(status='revision') AS revisions, SUM(category='bonus') AS bonus,
      SUM(amount) AS amount, SUM(CASE WHEN payment_id IS NOT NULL THEN amount ELSE 0 END) AS paid
    FROM videos GROUP BY shift_id
  ) v ON v.shift_id=s.id
  LEFT JOIN (
    SELECT shift_id, COUNT(*) AS blockers FROM blockers WHERE resolved_at IS NULL GROUP BY shift_id
  ) b ON b.shift_id=s.id
`;

const videoSelect = `
  SELECT v.id, v.shift_id, v.url, v.platform, v.status, v.category, v.amount, v.submitted_at, v.reviewed_at,
    v.reason, v.payment_id, s.day, s.user_id, s.target, s.rate, u.name,
    p.paid_at, reviewer.name AS reviewer
  FROM videos v JOIN shifts s ON s.id=v.shift_id JOIN users u ON u.id=s.user_id
  LEFT JOIN payments p ON p.id=v.payment_id LEFT JOIN users reviewer ON reviewer.id=v.reviewer_id
`;

export function appState(db, user, params, now = Date.now()) {
  const today = workday(now);
  const day = params.get('day') || today;
  const from = params.get('from') || today.slice(0, 8) + '01';
  const to = params.get('to') || today;
  requireValue(validDay(day) && validDay(from) && validDay(to) && from <= to, 'Periode tanggal tidak valid.');
  const settings = getSetting(db, 'business');
  const owner = user.role === 'owner';
  const team = owner ? db.prepare("SELECT id,name,username,joined_day FROM users WHERE role='employee' ORDER BY name").all() : [];
  const attendance = owner
    ? db.prepare(shiftSelect + ' WHERE s.day=? ORDER BY u.name').all(day)
    : db.prepare(shiftSelect + ' WHERE s.user_id=? AND (s.day=? OR s.day=?) ORDER BY s.day DESC').all(user.id, day, today);
  const activeBase = owner ? null : currentShift(db, user.id);
  const active = activeBase
    ? attendance.find(s => s.id === activeBase.id) ?? db.prepare(shiftSelect + ' WHERE s.id=?').get(activeBase.id)
    : null;
  const history = db.prepare(shiftSelect + ' WHERE s.day BETWEEN ? AND ?' + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY s.day DESC,u.name')
    .all(...(owner ? [from, to] : [from, to, user.id]));
  const videos = db.prepare(videoSelect + (owner ? ' WHERE (s.day=? OR v.status=\'pending\')' : ' WHERE s.user_id=? AND (s.day=? OR s.day=?)')
    + ' ORDER BY s.day DESC, v.submitted_at DESC, v.id DESC')
    .all(...(owner ? [day] : [user.id, day, active?.day ?? day]));
  const range = owner ? [from, to] : [from, to, user.id];
  const totals = db.prepare(`
    SELECT u.id AS user_id, u.name,
      SUM(v.category='bonus') AS count, SUM(v.amount) AS amount,
      SUM(CASE WHEN v.payment_id IS NOT NULL THEN v.amount ELSE 0 END) AS paid
    FROM videos v JOIN shifts s ON s.id=v.shift_id JOIN users u ON u.id=s.user_id
    WHERE s.day BETWEEN ? AND ? AND v.category='bonus'
  ` + (owner ? '' : ' AND u.id=?') + ' GROUP BY u.id ORDER BY u.name').all(...range);
  const bonusVideos = db.prepare(videoSelect + ' WHERE s.day BETWEEN ? AND ? AND v.category=\'bonus\''
    + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY s.day DESC, v.id DESC').all(...range);
  const payments = db.prepare(`
    SELECT p.*,u.name FROM payments p JOIN users u ON u.id=p.user_id
    WHERE p.from_day<=? AND p.to_day>=?
  ` + (owner ? '' : ' AND p.user_id=?') + ' ORDER BY p.paid_at DESC LIMIT 100').all(...(owner ? [to, from] : [to, from, user.id]));
  const blockers = db.prepare(`
    SELECT b.*, s.day, s.user_id, u.name FROM blockers b JOIN shifts s ON s.id=b.shift_id JOIN users u ON u.id=s.user_id
    WHERE (s.day=? OR b.resolved_at IS NULL)
  ` + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY b.created_at DESC').all(...(owner ? [day] : [day, user.id]));
  const corrections = db.prepare(`
    SELECT c.*,s.day,s.user_id,u.name FROM corrections c JOIN shifts s ON s.id=c.shift_id JOIN users u ON u.id=s.user_id
    WHERE (s.day BETWEEN ? AND ? OR c.status='pending')
  ` + (owner ? '' : ' AND s.user_id=?') + ' ORDER BY c.created_at DESC').all(...range);
  const notifications = db.prepare('SELECT id,title,body,route,created_at,read_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40').all(user.id);
  return { today, day, from, to, now, settings, team, attendance, active, history, videos, totals, bonusVideos, payments, blockers, corrections,
    notifications, expectedDay: isWorkday(day, settings), yesterday: workday(now - dayLength),
  };
}

export function attendanceAction(db, user, data, now = Date.now()) {
  return transact(db, () => {
    const shift = currentShift(db, user.id);
    const action = data.action;
    if (action === 'in') {
      requireValue(!shift, 'Masih ada sesi berjalan. Akhiri sesi atau ajukan koreksi dulu.');
      const day = workday(now);
      const existing = db.prepare('SELECT id,provisional FROM shifts WHERE user_id=? AND day=?').get(user.id, day);
      const canRestart = existing?.provisional && !db.prepare("SELECT id FROM corrections WHERE shift_id=? AND status='pending'").get(existing.id);
      requireValue(!existing || canRestart, 'Absensi hari ini sudah tercatat atau menunggu koreksi.');
      const settings = getSetting(db, 'business');
      let id = existing?.id;
      if (canRestart) {
        db.prepare('UPDATE shifts SET start_at=?,detached_at=NULL,provisional=0,minutes=?,target=?,rate=? WHERE id=?')
          .run(now, settings.minutes, settings.target, settings.rate, id);
      } else {
        id = db.prepare('INSERT INTO shifts(user_id,day,start_at,minutes,target,rate) VALUES(?,?,?,?,?,?)')
          .run(user.id, day, now, settings.minutes, settings.target, settings.rate).lastInsertRowid;
      }
      audit(db, user, 'check_in', 'shift', id, { time: now });
      return { id };
    }
    requireValue(shift, 'Belum ada sesi kerja yang berjalan.');
    if (action === 'pause') {
      requireValue(!shift.pause_at, 'Istirahat sudah dimulai.');
      db.prepare('UPDATE shifts SET pause_at=? WHERE id=?').run(now, shift.id);
    } else if (action === 'resume') {
      requireValue(shift.pause_at, 'Kamu sedang tidak beristirahat.');
      db.prepare('UPDATE shifts SET pause_at=NULL, break_ms=break_ms+? WHERE id=?').run(Math.max(0, now - shift.pause_at), shift.id);
    } else if (action === 'out') {
      const reason = clean(data.reason);
      const time = elapsed(shift, now);
      requireValue(time.effective >= shift.minutes * minute || reason, 'Tuliskan alasan jika durasi kerja masih kurang.');
      db.prepare('UPDATE shifts SET end_at=?, pause_at=NULL, break_ms=?, early_reason=? WHERE id=?')
        .run(now, time.breakMs, reason || null, shift.id);
    } else {
      throw new RequestError(400, 'Tindakan absensi tidak dikenal.');
    }
    audit(db, user, action, 'shift', shift.id, { time: now, reason: action === 'out' ? clean(data.reason) : undefined });
    return { id: shift.id };
  });
}

export function submitLinks(db, user, data, now = Date.now()) {
  requireValue(typeof data.links === 'string' && data.links.length <= 110_000, 'Masukkan link video.');
  const lines = data.links.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  requireValue(lines.length > 0 && lines.length <= 100, 'Kirim antara 1 dan 100 link sekali setor.');
  return transact(db, () => {
    const active = currentShift(db, user.id);
    const shift = data.shiftId
      ? db.prepare('SELECT * FROM shifts WHERE id=? AND user_id=?').get(data.shiftId, user.id)
      : active ?? db.prepare('SELECT * FROM shifts WHERE user_id=? AND day=?').get(user.id, workday(now));
    requireValue(shift && !shift.provisional, 'Pilih hari dengan absensi yang sudah tercatat.');
    const findDuplicate = db.prepare("SELECT id FROM videos WHERE video_key=? AND status<>'rejected'");
    const insert = db.prepare('INSERT INTO videos(shift_id,url,video_key,platform,submitted_at) VALUES(?,?,?,?,?)');
    const errors = [];
    let inserted = 0;
    for (const [index, line] of lines.entries()) {
      const link = videoLink(line);
      if (!link || findDuplicate.get(link.key)) {
        errors.push({ line: index + 1, input: line.slice(0, 180), message: link ? 'Link video sudah pernah diklaim.' : 'Format alamat video tidak valid.' });
      } else {
        insert.run(shift.id, link.url, link.key, link.platform, now);
        inserted++;
      }
    }
    if (inserted) audit(db, user, 'submit', 'shift', shift.id, { count: inserted });
    return { inserted, errors };
  });
}

export function resubmit(db, user, id, data, now = Date.now()) {
  const link = videoLink(data.url);
  requireValue(link, 'Format alamat video tidak valid.');
  return transact(db, () => {
    const video = db.prepare(videoSelect + ' WHERE v.id=? AND s.user_id=?').get(id, user.id);
    requireValue(video?.status === 'revision', 'Video ini tidak dapat dikirim ulang.', 409);
    requireValue(!db.prepare("SELECT id FROM videos WHERE video_key=? AND id<>? AND status<>'rejected'").get(link.key, id),
      'Link video sudah pernah diklaim.', 409);
    db.prepare("UPDATE videos SET url=?,video_key=?,platform=?,status='pending',submitted_at=?,reviewed_at=NULL,reviewer_id=NULL,reason=NULL WHERE id=?")
      .run(link.url, link.key, link.platform, now, id);
    audit(db, user, 'resubmit', 'video', id, { oldUrl: video.url, newUrl: link.url, previousReason: video.reason });
    return { id };
  });
}

export function reviewVideos(db, user, data, now = Date.now()) {
  const { ids, status } = data;
  const reason = clean(data.reason);
  requireValue(Array.isArray(ids) && ids.length > 0 && ids.length <= 200 && ids.every(id => integer(id, 1, Number.MAX_SAFE_INTEGER)),
    'Pilih maksimal 200 video untuk ditinjau.');
  requireValue(['approved', 'revision', 'rejected'].includes(status), 'Keputusan review tidak valid.');
  requireValue(status === 'approved' || reason, 'Tuliskan alasan keputusan.');
  return transact(db, () => {
    const get = db.prepare(`
      SELECT v.*,s.target,s.rate,s.user_id FROM videos v JOIN shifts s ON s.id=v.shift_id WHERE v.id=?
    `);
    const count = db.prepare("SELECT COUNT(*) AS total FROM videos WHERE shift_id=? AND status='approved'");
    const update = db.prepare('UPDATE videos SET status=?,category=?,amount=?,reviewed_at=?,reviewer_id=?,reason=? WHERE id=?');
    const touched = new Map();
    const unique = [...new Set(ids)].map(id => get.get(id));
    requireValue(unique.every(video => video?.status === 'pending'), 'Antrean sudah berubah. Muat ulang dan pilih kembali.', 409);
    unique.sort((a, b) => a.submitted_at - b.submitted_at || a.id - b.id);
    for (const video of unique) {
      const bonus = status === 'approved' && count.get(video.shift_id).total >= video.target;
      const category = status === 'approved' ? (bonus ? 'bonus' : 'base') : null;
      update.run(status, category, bonus ? video.rate : 0, now, user.id, reason || null, video.id);
      audit(db, user, status, 'video', video.id, { category, amount: bonus ? video.rate : 0, reason });
      const result = touched.get(video.user_id) ?? { count: 0, firstId: video.id };
      result.count++;
      touched.set(video.user_id, result);
    }
    const copy = { approved: 'disetujui', revision: 'perlu revisi', rejected: 'ditolak' };
    for (const [id, result] of touched) {
      notify(db, id, 'review:' + result.firstId + ':' + now, 'Hasil review konten',
        result.count + ' video ' + copy[status] + '.' + (reason ? ' ' + reason : ''), 'konten', now);
    }
    return { count: unique.length };
  });
}

export function addBlocker(db, user, data, now = Date.now()) {
  const kind = clean(data.kind, 80);
  const note = clean(data.note);
  requireValue(['Bahan konten belum tersedia','Akun atau akses bermasalah','Unggahan gagal','Kendala lain'].includes(kind) && note,
    'Pilih kendala dan tuliskan keterangannya.');
  return transact(db, () => {
    const shift = currentShift(db, user.id) ?? db.prepare('SELECT * FROM shifts WHERE user_id=? AND day=?').get(user.id, workday(now));
    requireValue(shift, 'Check-in dulu sebelum melaporkan kendala.');
    const id = db.prepare('INSERT INTO blockers(shift_id,kind,note,created_at) VALUES(?,?,?,?)').run(shift.id, kind, note, now).lastInsertRowid;
    audit(db, user, 'report', 'blocker', id, { kind });
    for (const owner of db.prepare("SELECT id FROM users WHERE role='owner'").all()) {
      notify(db, owner.id, 'blocker:' + id, 'Kendala baru dari ' + user.name, kind + '. ' + note, 'absensi', now);
    }
    return { id };
  });
}

export function resolveBlocker(db, user, id, data, now = Date.now()) {
  const resolution = clean(data.resolution);
  requireValue(resolution, 'Isi catatan penyelesaian.');
  return transact(db, () => {
    const blocker = db.prepare('SELECT b.*,s.user_id FROM blockers b JOIN shifts s ON s.id=b.shift_id WHERE b.id=?').get(id);
    requireValue(blocker && !blocker.resolved_at, 'Kendala sudah ditangani atau tidak ditemukan.', 409);
    db.prepare('UPDATE blockers SET resolved_at=?,resolution=? WHERE id=?').run(now, resolution, id);
    audit(db, user, 'resolve', 'blocker', id, { resolution });
    notify(db, blocker.user_id, 'blocker-done:' + id, 'Kendala ditangani', resolution, 'hari-ini', now);
    return { id };
  });
}

export function requestCorrection(db, user, data, now = Date.now()) {
  const start = parseLocal(data.start);
  const end = parseLocal(data.end);
  const breaks = data.breaks;
  const reason = clean(data.reason);
  requireValue((data.shiftId == null || integer(data.shiftId, 1, Number.MAX_SAFE_INTEGER)) && Number.isFinite(start) && Number.isFinite(end)
    && start < end && end <= now && integer(breaks, 0, Math.floor((end - start) / minute)) && reason,
    'Periksa jam masuk, jam pulang, durasi istirahat, dan alasan.');
  return transact(db, () => {
    const day = workday(start);
    let shift = data.shiftId
      ? db.prepare('SELECT * FROM shifts WHERE id=? AND user_id=?').get(data.shiftId, user.id)
      : db.prepare('SELECT * FROM shifts WHERE day=? AND user_id=?').get(day, user.id);
    if (!data.shiftId && !shift) {
      requireValue(day >= user.joined_day, 'Tanggal absensi sebelum akun dibuat. Hubungi owner.');
      const settings = getSetting(db, 'business');
      const id = db.prepare(`
        INSERT INTO shifts(user_id,day,start_at,detached_at,provisional,minutes,target,rate) VALUES(?,?,?,?,1,?,?,?)
      `).run(user.id, day, start, now, settings.minutes, settings.target, settings.rate).lastInsertRowid;
      shift = db.prepare('SELECT * FROM shifts WHERE id=?').get(id);
    }
    requireValue(shift && workday(start) === shift.day, 'Tanggal masuk harus sama dengan tanggal absensi yang dikoreksi.');
    requireValue(!db.prepare("SELECT id FROM corrections WHERE shift_id=? AND status='pending'").get(shift.id),
      'Koreksi untuk absensi ini masih menunggu persetujuan.');
    checkOverlap(db, shift, start, end, now);
    if (!shift.end_at) db.prepare('UPDATE shifts SET detached_at=COALESCE(detached_at,?) WHERE id=?').run(now, shift.id);
    const id = db.prepare(`
      INSERT INTO corrections(shift_id,start_at,end_at,break_minutes,reason,created_at) VALUES(?,?,?,?,?,?)
    `).run(shift.id, start, end, breaks, reason, now).lastInsertRowid;
    audit(db, user, 'request_correction', 'shift', shift.id, { correctionId: id, start, end, breaks, reason });
    return { id };
  });
}

function checkOverlap(db, shift, start, end, now) {
  const overlap = db.prepare(`
    SELECT id FROM shifts WHERE user_id=? AND id<>? AND provisional=0 AND start_at<? AND COALESCE(end_at,detached_at,?)>?
  `).get(shift.user_id, shift.id, end, now, start);
  requireValue(!overlap, 'Jam yang diajukan bertumpang tindih dengan sesi lain.', 409);
}

export function decideCorrection(db, user, id, data, now = Date.now()) {
  const { status } = data;
  const response = clean(data.response);
  requireValue(status === 'approved' || (status === 'rejected' && response), 'Isi alasan jika koreksi ditolak.');
  return transact(db, () => {
    const correction = db.prepare('SELECT * FROM corrections WHERE id=?').get(id);
    requireValue(correction?.status === 'pending', 'Koreksi sudah ditangani atau tidak ditemukan.', 409);
    const old = db.prepare('SELECT * FROM shifts WHERE id=?').get(correction.shift_id);
    if (status === 'approved') {
      checkOverlap(db, old, correction.start_at, correction.end_at, now);
      db.prepare('UPDATE shifts SET start_at=?,end_at=?,corrected_break=?,pause_at=NULL,detached_at=NULL,provisional=0,early_reason=? WHERE id=?')
        .run(correction.start_at, correction.end_at, correction.break_minutes, correction.reason, old.id);
    }
    db.prepare('UPDATE corrections SET status=?,response=?,reviewed_at=? WHERE id=?').run(status, response || null, now, id);
    audit(db, user, 'correction_' + status, 'shift', old.id, { previous: old, correctionId: id, response });
    notify(db, old.user_id, 'correction:' + id, 'Koreksi absensi ' + (status === 'approved' ? 'disetujui' : 'ditolak'),
      response || 'Lihat riwayat absensi untuk detailnya.', 'riwayat', now);
    return { id };
  });
}

export function recordPayment(db, user, data, now = Date.now()) {
  const { userId, from, to, videoIds } = data;
  requireValue(integer(userId, 1, Number.MAX_SAFE_INTEGER) && validDay(from) && validDay(to)
    && from <= to && findUserEmployee(db, userId), 'Pilih karyawan dan periode pembayaran.');
  requireValue(Array.isArray(videoIds) && videoIds.length > 0 && videoIds.every(id => integer(id, 1, Number.MAX_SAFE_INTEGER)),
    'Daftar video pembayaran tidak valid.');
  return transact(db, () => {
    const videos = db.prepare(`
      SELECT v.id,v.amount FROM videos v JOIN shifts s ON s.id=v.shift_id
      WHERE s.user_id=? AND s.day BETWEEN ? AND ? AND v.category='bonus' AND v.payment_id IS NULL
    `).all(userId, from, to);
    const expected = new Set(videoIds);
    requireValue(videos.length === expected.size && videos.every(video => expected.has(video.id)),
      'Daftar insentif sudah berubah. Muat ulang sebelum mencatat pembayaran.', 409);
    const amount = videos.reduce((sum, video) => sum + video.amount, 0);
    const note = clean(data.note);
    const id = db.prepare(`
      INSERT INTO payments(user_id,from_day,to_day,amount,count,paid_at,actor_id,note) VALUES(?,?,?,?,?,?,?,?)
    `).run(userId, from, to, amount, videos.length, now, user.id, note || null).lastInsertRowid;
    const update = db.prepare('UPDATE videos SET payment_id=? WHERE id=?');
    for (const video of videos) update.run(id, video.id);
    audit(db, user, 'paid', 'payment', id, { amount, count: videos.length, userId, from, to });
    notify(db, userId, 'payment:' + id, 'Insentif ditandai sudah dibayar',
      'Pembayaran ' + videos.length + ' video tambahan telah dicatat.', 'insentif', now);
    return { id, amount };
  });
}
