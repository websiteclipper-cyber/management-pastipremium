import { tiktokPreviewSource } from './tiktok.js';

export const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
export const icon = name => `<i class="ph ph-${name}" aria-hidden="true"></i>`;
const monthFormat = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
const longFormat = new Intl.DateTimeFormat('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
const timeFormat = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Jakarta' });
export const dateLabel = (date, long = false) => date ? (long ? longFormat : monthFormat).format(new Date(typeof date === 'string' ? date + 'T00:00:00+07:00' : date)) : '—';
export const clockLabel = value => value == null ? '—' : timeFormat.format(value);
export const localInput = value => new Date(value + 7 * 3600_000).toISOString().slice(0, 16);
export const rupiah = value => 'Rp' + Number(value || 0).toLocaleString('id-ID');
export const worked = (shift, now) => shift.provisional ? 0 : Math.max(0,
  (shift.end_at ?? shift.detached_at ?? now) - shift.start_at - (shift.corrected_break == null
    ? shift.break_ms + (shift.pause_at ? Math.max(0, (shift.end_at ?? shift.detached_at ?? now) - shift.pause_at) : 0)
    : shift.corrected_break * 60_000));
export function duration(ms, compact = false) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return (hours ? hours + (compact ? 'j ' : ' jam ') : '') + String(minutes % 60).padStart(hours ? 2 : 1, '0') + (compact ? 'm' : ' mnt');
}
export function timer(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60].map(n => String(n).padStart(2,'0')).join(':');
}
export const shiftStatus = (s, now) => !s ? 'none' : s.end_at ? (worked(s, now) >= s.minutes * 60_000 ? 'done' : 'short')
  : s.detached_at || (!s.pause_at && worked(s, now) >= (s.minutes + 60) * 60_000) ? 'missing' : s.pause_at ? 'break' : 'working';
export const submissionShift = s => (s.attendance.find(a => a.day === s.day && !a.provisional)
  ?? (s.day === s.today ? s.active : null));
const states = {
  none: ['Belum masuk','gray'], done: ['Selesai','green'], short: ['Durasi kurang','orange'],
  missing: ['Perlu koreksi','orange'], break: ['Istirahat','orange'], working: ['Sedang bekerja','green'],
  leave: ['Izin disetujui','green'], early_leave: ['Izin pulang awal','green'], rest: ['Libur mingguan','gray'],
  pending: ['Menunggu review','orange'], approved: ['Disetujui','green'], revision: ['Perlu revisi','orange'],
  rejected: ['Ditolak','red'], paid: ['Dibayar','green'],
};
export function badge(value) {
  const [label, color] = states[value] || states.none;
  return `<span class="badge ${color}"><span></span>${label}</span>`;
}
export const statusLabel = value => (states[value] ?? states.none)[0];
export const requestLabels = { leave: 'Izin tidak masuk', early_leave: 'Izin pulang lebih awal', target: 'Penyesuaian target' };

export function dailyPlan(s, userId, day, shift) {
  const approved = s.dailyRequests.filter(r => r.user_id === userId && r.day === day && r.status === 'approved');
  const leave = approved.find(r => r.kind === 'leave');
  const early = approved.find(r => r.kind === 'early_leave');
  const adjustment = approved.find(r => r.kind === 'target');
  const excused = leave && (!shift || shift.provisional);
  const weekday = new Date(day + 'T00:00:00Z').getUTCDay() || 7;
  const rest = s.schedules?.[day]?.[userId] === weekday;
  const status = shiftStatus(shift, s.now);
  return {
    status: !shift && rest ? 'rest' : excused ? 'leave' : status === 'short' && early ? 'early_leave' : status,
    target: excused || (!shift && rest) ? 0 : adjustment?.target ?? shift?.target ?? s.settings.target,
    leave, early, adjustment, rest,
  };
}

export function recapNotes(shift, plan) {
  const notes = shift?.early_reason ? ['Absensi · ' + shift.early_reason] : [];
  for (const request of [plan.leave, plan.early, plan.adjustment]) {
    if (request) {
      const label = request.kind === 'target' ? 'Target ' + request.target + ' video' : requestLabels[request.kind];
      notes.push(label + ' · ' + request.reason);
      if (request.response) notes.push('Catatan owner · ' + request.response);
    }
  }
  return notes;
}

export function attendanceEntries(s, owner, user) {
  if (owner) return [...s.team, ...(s.formerTeam ?? [])].filter(u => u.joined_day <= s.day)
    .sort((a,b) => a.name.localeCompare(b.name,'id')).map(u => ({
      user: u, day: s.day, shift: s.attendance.find(a => a.user_id === u.id),
    }));
  const byDay = new Map(s.history.map(shift => [shift.day, shift]));
  for (const request of s.dailyRequests) {
    if (request.status === 'approved' && request.day >= s.from && request.day <= s.to && !byDay.has(request.day)) {
      byDay.set(request.day, null);
    }
  }
  return [...byDay].sort(([a], [b]) => b.localeCompare(a)).map(([day, shift]) => ({ user, day, shift }));
}
export const progress = (n, max, color = '') => `<div class="progress ${color}" role="progressbar" aria-label="Progres" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${Math.min(n,max)}"><div style="width:${Math.min(100, n / Math.max(max, 1) * 100)}%"></div></div>`;
export function avatar(name, index = 0, size = '') {
  const initials = name.trim().split(/\s+/).slice(0,2).map(bit => Array.from(bit)[0]).join('').toUpperCase();
  return `<span class="avatar tone-${index % 5} ${size}" aria-hidden="true">${escape(initials)}</span>`;
}
export function button(label, glyph, action, style = '', extra = '') {
  return `<button type="button" class="button ${style}" data-act="${action}" ${extra}>${glyph ? icon(glyph) : ''}<span>${label}</span></button>`;
}
export function empty(glyph, label, detail = '') {
  return `<div class="empty">${icon(glyph)}<strong>${label}</strong>${detail ? `<p>${detail}</p>` : ''}</div>`;
}
const rangeFilter = s => `<form class="filters" data-form="range">
  <label>Dari<input type="date" name="from" value="${s.from}" required></label>
  <label>Sampai<input type="date" name="to" value="${s.to}" required></label>
  <button class="button secondary" type="submit">${icon('funnel')}Tampilkan</button>
</form>`;
const dayFilter = (s, label = 'Tanggal kerja') => `<label class="date-picker">${icon('calendar-blank')}<span class="sr-only">${label}</span><input aria-label="${label}" type="date" data-day value="${s.day}"></label>`;
const pageHead = (title, description, controls = '') => `<div class="page-head"><div><h1>${title}</h1><p>${description}</p></div>${controls ? `<div class="head-controls">${controls}</div>` : ''}</div>`;
const table = (headers, rows, noData) => rows ? `<div class="table-scroll"><table><thead><tr>${headers.map(text => `<th scope="col">${text}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>` : noData;
const getSum = (array, key) => array.reduce((sum, entry) => sum + entry[key], 0);

function metric(label, value, note, glyph, tone) {
  return `<article class="metric"><div class="metric-top"><span class="metric-icon ${tone}">${icon(glyph)}</span><span>${label}</span></div><strong>${value}</strong><p>${note}</p></article>`;
}

function teamRows(s, detailed = false) {
  return attendanceEntries(s, true).map(({ user, day, shift }) => {
    const plan = dailyPlan(s, user.id, day, shift);
    const notes = recapNotes(shift, plan);
    const target = plan.target;
    const count = shift?.approved || 0;
    return `<tr><td><div class="person">${avatar(user.name, user.id)}<span><strong>${escape(user.name)}</strong><small>@${escape(user.username)}</small></span></div></td>
      <td>${badge(plan.status)}</td><td>${shift && !shift.provisional ? clockLabel(shift.start_at) : '—'}</td>
      <td class="num">${shift && !shift.provisional ? duration(worked(shift,s.now), true) : '—'}</td>
      <td>${target ? `<div class="tiny-progress"><span><b>${count}</b> / ${target}</span>${progress(count, target)}</div>` : 'Bebas target'}</td>
      ${detailed ? `<td>${clockLabel(shift?.end_at)}</td><td class="wrap">${notes.map(escape).join('<br>') || '—'}</td>` : ''}
    </tr>`;
  }).join('');
}

function summaryCounts(s) {
  return {
    pending: s.videos.filter(v => v.status === 'pending').length,
    blockers: s.blockers.filter(b => !b.resolved_at).length,
    corrections: s.corrections.filter(c => c.status === 'pending').length,
    requests: s.dailyRequests.filter(r => r.status === 'pending').length,
    attendance: s.attendance.filter(a => ['short','missing'].includes(dailyPlan(s,a.user_id,a.day,a).status)).length,
    target: s.attendance.filter(a => a.end_at && a.approved + a.pending < dailyPlan(s,a.user_id,a.day,a).target).length,
  };
}

function noticeRow(glyph, tone, title, description, count, route) {
  return `<a class="notice-row" href="#${route}"><span class="notice-icon ${tone}">${icon(glyph)}</span>
    <span><strong>${title}</strong><small>${description}</small></span><b>${count}</b>${icon('caret-right')}</a>`;
}

export function ownerHome(s, user) {
  const rows = teamRows(s);
  const eligible = attendanceEntries(s, true).filter(({ user, day, shift }) => dailyPlan(s,user.id,day,shift).status !== 'leave');
  const counts = summaryCounts(s);
  const todo = counts.pending + counts.blockers + counts.corrections + counts.attendance + counts.target + counts.requests;
  const targetMet = s.attendance.filter(a => {
    const { target } = dailyPlan(s,a.user_id,a.day,a);
    return target > 0 && a.approved >= target;
  }).length;
  const approved = getSum(s.attendance,'approved');
  const notes = [
    noticeRow('video-camera','yellow','Review konten','Link menunggu persetujuan',counts.pending,'konten'),
    noticeRow('clock','blue','Pengecualian absensi','Durasi kurang dan koreksi',counts.attendance + counts.corrections,'absensi'),
    noticeRow('clipboard-text','blue','Pengajuan tim','Izin dan penyesuaian target',counts.requests,'pengajuan'),
    noticeRow('flag','rose','Kendala produksi','Laporan yang masih terbuka',counts.blockers,'absensi'),
    noticeRow('target','purple','Target belum tercapai','Sesi selesai dengan video kurang',counts.target,'absensi'),
  ];
  return pageHead('Ringkasan operasional', 'Pantau kehadiran, produksi video, dan insentif tim.', dayFilter(s))
    + `<div class="hero">
      <div class="hero-copy"><div class="hero-date">${icon('calendar-blank')}${dateLabel(s.day,true)}</div>
        <h2>Halo, ${escape(user.name.split(' ')[0])}.</h2><p>${todo ? 'Ada ' + todo + ' hal yang perlu kamu tinjau.' : 'Tidak ada hal yang perlu ditinjau.'}</p>
        <a class="button hero-button" href="#konten">Buka review konten ${icon('arrow-up-right')}</a>
      </div>
      <div class="hero-art" aria-hidden="true"><span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span><span class="orbit-dot one"></span><span class="orbit-dot two"></span><span class="orbit-dot three"></span><div class="orbit-card orbit-check">${icon('check-circle')}</div><div class="orbit-card orbit-film">${icon('film-strip')}</div><div class="orbit-card orbit-clock">${icon('clock')}</div></div>
    </div>
    <div class="metrics">
      ${metric('Kehadiran', s.attendance.filter(a => !a.provisional).length + '<small> / ' + eligible.length + '</small>', 'Karyawan sudah check-in', 'users','mint')}
      ${metric('Konten disetujui', approved, getSum(s.attendance,'pending') + ' video menunggu review pada tanggal ini', 'video-camera','blue')}
      ${metric('Target tercapai', targetMet, 'Karyawan memenuhi target video', 'target','purple')}
      ${metric('Insentif tercatat', rupiah(getSum(s.attendance,'amount')), getSum(s.attendance,'bonus') + ' video tambahan disetujui', 'wallet','yellow')}
    </div>
    <div class="dashboard-grid">
      <section class="panel"><div class="panel-head"><div><h2>Kehadiran tim</h2><p>Status dan progres setiap karyawan.</p></div><a class="text-link" href="#absensi">Lihat absensi ${icon('arrow-right')}</a></div>
        ${table(['Karyawan','Status','Masuk','Durasi','Target'],rows,empty('users','Tim masih kosong','Tambah akun karyawan untuk mulai mencatat.'))}
      </section>
      <section class="panel attention"><div class="panel-head"><div><h2>Perlu ditinjau</h2><p>Hal yang butuh tindakanmu.</p></div><span class="mini-count">${todo}</span></div><div class="notice-list">${notes.join('')}</div></section>
    </div>`;
}

export function employeeHome(s, user) {
  const shift = s.active ?? s.attendance.find(a => a.day === s.today);
  const plan = dailyPlan(s, user.id, shift?.day ?? s.today, shift);
  const scheduled = s.schedules?.[s.today]?.[user.id] != null;
  const minutes = shift?.minutes ?? (scheduled ? s.salaryMinutes : s.settings.minutes);
  const ms = shift ? worked(shift,s.now) : 0;
  const target = plan.target;
  const approved = shift?.approved || 0;
  const pending = shift?.pending || 0;
  const paused = shift?.pause_at;
  const finished = shift?.end_at || shift?.detached_at;
  const estimated = shift && !finished && !paused ? shift.start_at + shift.break_ms + shift.minutes * 60_000 : null;
  let actions = button('Check-in','sign-in','check-in','primary')
    + button('Lupa check-in?','','correct-missing','quiet-button');
  if (s.active) {
    actions = button(paused ? 'Lanjut kerja' : 'Istirahat',paused ? 'play' : 'coffee',paused ? 'resume' : 'pause','primary')
      + button('Check-out','sign-out','check-out','secondary');
  } else if (shift) {
    const pendingCorrection = s.corrections.some(c => c.shift_id === shift.id && c.status === 'pending');
    actions = pendingCorrection ? '<span class="quiet">Menunggu persetujuan koreksi</span>'
      : (shift.provisional ? button('Check-in','sign-in','check-in','primary') : '')
        + button('Ajukan koreksi','note-pencil','correct','secondary','data-id="' + shift.id + '"');
  } else if (plan.rest) {
    actions = '<a class="button secondary" href="#penghasilan">' + icon('calendar-blank') + 'Lihat jadwal</a>';
  }
  const description = shift && shift.day !== s.today ? 'Sesi dari ' + dateLabel(shift.day) + ' masih berlangsung.' : dateLabel(s.today,true) + ' · WIB';
  return pageHead('Hari ini', description, '<a class="button secondary" href="#pengajuan">' + icon('clipboard-text') + 'Pengajuan</a>' + button('Lapor kendala','flag','blocker','secondary'))
    + `<div class="employee-grid"><section class="panel time-panel">
      <div class="panel-head"><div><h2>Absensi kerja</h2><p>Halo, ${escape(user.name.split(' ')[0])}. Catat jam masuk dan pulangmu.</p></div>${badge(plan.status)}</div>
      <div class="work-time"><span>Durasi kerja efektif</span><strong id="live-timer" data-current-id="${shift?.id || ''}">${timer(ms)}</strong>
        <small>${plan.rest && !shift ? 'Libur terjadwal' : 'Target ' + duration(minutes * 60_000)}</small>${plan.rest && !shift ? '' : progress(Math.floor(ms / 60_000),minutes)}</div>
      <dl class="time-details"><div><dt>Jam masuk</dt><dd>${clockLabel(shift?.provisional ? null : shift?.start_at)}</dd></div>
        <div><dt>Istirahat</dt><dd id="live-break">${shift && !shift.provisional ? duration(shift.corrected_break == null ? shift.break_ms + (paused ? Math.max(0,(shift.detached_at ?? s.now) - paused) : 0) : shift.corrected_break * 60_000) : '—'}</dd></div>
        <div><dt>${shift?.end_at ? 'Jam pulang' : 'Perkiraan selesai'}</dt><dd>${paused ? 'Setelah lanjut' : clockLabel(shift?.end_at || estimated)}</dd></div></dl>
      <div class="panel-actions">${actions}
        ${s.active ? `<button class="text-link" type="button" data-act="correct" data-id="${shift.id}">Lupa check-out?</button>` : ''}
      </div>
      </section>
      <section class="panel daily-target"><div class="panel-head"><div><h2>Target konten</h2><p>Video yang disetujui hari kerja ini.</p></div><div class="metric-icon mint">${icon('video-camera')}</div></div>
        ${target ? `<div class="target-score"><strong>${approved}</strong><span> / ${target} video</span></div>${progress(approved,target)}`
          : '<div class="target-score"><strong>Bebas target</strong></div>'}
        ${plan.adjustment ? `<p class="target-note quiet">Target disesuaikan · ${escape(plan.adjustment.reason)}</p>` : ''}
        <div class="target-summary"><span>${pending} menunggu review</span><span>${shift?.revisions || 0} perlu revisi</span></div>
        <a class="button primary" href="#konten">${icon('link-simple')} Setor link video</a>
      </section></div>
      <div class="metrics employee-metrics">
        ${metric('Video tambahan',shift?.bonus || 0,'Disetujui untuk hari kerja ini','sparkle','purple')}
        ${metric('Insentif hari kerja',rupiah(shift?.amount || 0),rupiah(shift?.rate ?? s.settings.rate) + ' per video tambahan','wallet','yellow')}
        ${metric('Insentif belum dibayar',rupiah(getSum(s.totals,'amount')-getSum(s.totals,'paid')),'Pada periode yang ditampilkan di Insentif','coins','mint')}
      </div>`;
}

function blockerCards(s, owner) {
  return s.blockers.map(b => `<div class="case-row"><div class="notice-icon rose">${icon('flag')}</div>
    <div class="case-copy"><strong>${escape(b.kind)}${owner ? ' · ' + escape(b.name) : ''}</strong><p>${escape(b.note)}</p>
    <small>${dateLabel(b.day)}${b.resolution ? ' · ' + escape(b.resolution) : ''}</small></div>
    ${b.resolved_at ? badge('done') : owner ? button('Tangani','check','resolve','secondary','data-id="' + b.id + '"') : badge('pending')}</div>`).join('');
}

function correctionCards(s, owner) {
  return s.corrections.map(c => `<div class="case-row"><div class="notice-icon blue">${icon('note-pencil')}</div>
    <div class="case-copy"><strong>${owner ? escape(c.name) + ' · ' : ''}${dateLabel(c.day)}</strong>
    <p>${clockLabel(c.start_at)}–${clockLabel(c.end_at)} WIB · Istirahat ${c.break_minutes} mnt · ${escape(c.reason)}</p>
    ${c.response ? `<small>${escape(c.response)}</small>` : ''}</div>
    ${c.status === 'pending' && owner ? `<div class="case-actions">${button('Setujui','check','decide-correction','secondary','data-id="' + c.id + '" data-status="approved"')}${button('Tolak','','decide-correction','quiet-button','data-id="' + c.id + '" data-status="rejected"')}</div>` : badge(c.status)}</div>`).join('');
}

export function attendanceView(s, owner, user) {
  const rows = owner ? teamRows(s,true) : attendanceEntries(s,false,user).map(({ day, shift }) => {
    const plan = dailyPlan(s,user.id,day,shift);
    const actual = shift && !shift.provisional;
    const waiting = shift && s.corrections.some(c => c.shift_id === shift.id && c.status === 'pending');
    const correction = waiting ? '<span class="quiet">Menunggu</span>'
      : shift ? button('Koreksi','note-pencil','correct','quiet-button','data-id="' + shift.id + '"') : '';
    return `<tr><td><strong>${dateLabel(day)}</strong></td><td>${badge(plan.status)}</td>
      <td>${clockLabel(actual ? shift.start_at : null)}</td><td>${clockLabel(shift?.end_at)}</td>
      <td>${actual ? duration(worked(shift,s.now),true) : '—'}</td>
      <td>${plan.target ? (shift?.approved ?? 0) + ' / ' + plan.target : 'Bebas target'}</td>
      <td class="wrap">${recapNotes(shift,plan).map(escape).join('<br>') || '—'}</td><td>${correction}</td></tr>`;
  }).join('');
  const sections = [
    ['Koreksi absensi','Jam kerja yang diajukan untuk diperbaiki.',correctionCards(s,owner),'note-pencil','Tidak ada pengajuan koreksi'],
    ['Kendala produksi','Laporan kendala dan tindak lanjutnya.',blockerCards(s,owner),'flag','Belum ada laporan kendala'],
  ];
  return pageHead(owner ? 'Absensi tim' : 'Riwayat kerja', 'Lihat jam kerja, izin, dan alasan penyesuaian target.',
    (owner ? '' : button('Ajukan absensi terlewat','note-pencil','correct-missing','secondary')) + button('Ekspor CSV','download-simple','export-attendance','secondary'))
    + `<section class="panel"><div class="panel-head"><div><h2>Catatan absensi</h2><p>Jam ditampilkan dalam WIB.</p></div>${owner ? dayFilter(s) : ''}</div>
    ${owner ? '' : rangeFilter(s)}${table(owner ? ['Karyawan','Status','Masuk','Durasi','Target','Pulang','Catatan'] : ['Tanggal','Status','Masuk','Pulang','Durasi','Target','Catatan',''],
      rows,empty('clock','Belum ada catatan absensi'))}</section>
    <div class="sub-grid">${sections.map(([title,desc,body,glyph,noData]) => `<section class="panel"><div class="panel-head"><div><h2>${title}</h2><p>${desc}</p></div></div>
      ${body || empty(glyph,noData)}</section>`).join('')}</div>`;
}

function requestCard(r, owner) {
  const label = requestLabels[r.kind] + (r.kind === 'target' ? ' · ' + r.target + ' video' : '');
  const pending = r.status === 'pending';
  return `<div class="case-row"><div class="notice-icon ${r.kind === 'target' ? 'purple' : 'blue'}">${icon(r.kind === 'target' ? 'target' : 'calendar-blank')}</div>
    <div class="case-copy"><strong>${owner ? escape(r.name) + ' · ' : ''}${label}</strong>
      <p>${dateLabel(r.day)} · ${escape(r.reason)}</p>
      ${pending ? '' : `<small>${escape(r.reviewer)} · ${dateLabel(r.reviewed_at)}${r.response ? ' · ' + escape(r.response) : ''}</small>`}</div>
    ${pending && owner ? `<div class="case-actions">${button('Setujui','check','decide-request','secondary','data-id="' + r.id + '" data-status="approved"')}${button('Tolak','','decide-request','quiet-button','data-id="' + r.id + '" data-status="rejected"')}</div>`
      : badge(r.status)}</div>`;
}

export function dailyRequestsView(s, owner) {
  const controls = owner ? (s.team.length ? button('Atur target harian','target','adjust-target','primary') : '')
    : button('Ajukan izin','calendar-blank','request-leave','secondary') + button('Ajukan penyesuaian target','target','request-target','primary');
  const pending = s.dailyRequests.filter(r => r.status === 'pending').map(r => requestCard(r,owner)).join('');
  const decisions = s.dailyRequests.filter(r => r.status !== 'pending').map(r => requestCard(r,owner)).join('');
  return pageHead('Pengajuan', 'Izin tidak masuk, izin pulang lebih awal, dan penyesuaian target per tanggal kerja.', controls)
    + `<section class="panel"><div class="panel-head"><div><h2>Menunggu keputusan</h2><p>Pengajuan mulai berlaku setelah disetujui owner.</p></div></div>
      ${pending || empty('clipboard-text','Tidak ada pengajuan yang menunggu')}</section>
    <section class="panel section-gap"><div class="panel-head"><div><h2>Riwayat keputusan</h2><p>Keputusan 30 hari terakhir dan pengajuan pada periode yang dipilih.</p></div></div>
      ${rangeFilter(s)}${decisions || empty('calendar-check','Belum ada keputusan')}</section>`;
}

const labels = { pending: 'Menunggu', approved: 'Disetujui', revision: 'Perlu revisi', rejected: 'Ditolak', day: 'Semua status' };
export function contentView(s, owner, tab, selection, user, previewId) {
  const filters = owner ? ['pending','day'] : ['day','pending','approved','revision','rejected'];
  const active = submissionShift(s);
  const list = s.videos.filter(v => owner && tab === 'pending' ? v.status === 'pending'
    : v.day === s.day && (tab === 'day' || v.status === tab));
  const shownSelection = list.filter(v => selection.has(v.id));
  const previewable = new Set(owner ? list.filter(v => v.platform === 'TikTok' && tiktokPreviewSource(v.url)).map(v => v.id) : []);
  const preview = list.find(v => v.id === previewId && previewable.has(v.id)) ?? list.find(v => previewable.has(v.id));
  const rows = list.map(v => {
    const review = owner && tab === 'pending';
    return `<tr>${review ? `<td class="check-col"><input type="checkbox" aria-label="Pilih video ${v.id}" data-select="${v.id}" ${selection.has(v.id) ? 'checked' : ''}></td>` : ''}
      ${owner ? `<td><div class="person">${avatar(v.name,v.user_id)}<span><strong>${escape(v.name)}</strong><small>${dateLabel(v.day)}</small></span></div></td>` : ''}
      <td><a class="video-link" href="${escape(v.url)}" target="_blank" rel="noreferrer">${icon('arrow-up-right')}<span>${escape(v.platform)}</span></a>
      <small class="table-sub url" title="${escape(v.url)}">${escape(v.url.replace(/^https?:\/\//,''))}</small>
      ${previewable.has(v.id) ? button('Pratinjau','play-circle','preview-tiktok','quiet-button preview-button',
        'data-id="' + v.id + '" aria-controls="tiktok-preview" aria-pressed="' + (preview.id === v.id) + '" aria-label="Pratinjau TikTok, video ' + v.id + '"') : ''}</td>
      <td>${badge(v.payment_id ? 'paid' : v.status)}${v.reason ? `<small class="table-sub wrap">${escape(v.reason)}</small>` : ''}</td>
      <td>${v.category === 'bonus' ? 'Tambahan' : v.category === 'base' ? 'Pokok' : '—'}</td><td>${v.category === 'bonus' ? rupiah(v.amount) : '—'}${bonusReasonNote(v)}</td>
      ${owner ? (review ? `<td><button type="button" class="text-link" data-act="review-one" data-id="${v.id}">Review</button></td>` : '<td></td>')
        : `<td>${v.status === 'revision' ? button('Kirim ulang','arrow-clockwise','resubmit','quiet-button','data-id="' + v.id + '"') : ''}</td>`}</tr>`;
  }).join('');
  const review = owner && tab === 'pending';
  return pageHead(owner ? 'Review konten' : 'Konten saya', owner ? 'Periksa link video dan setujui satu per satu atau sekaligus.' : 'Setor link video dan pantau hasil review.',
    owner ? dayFilter(s) : (active?.day && active.day !== s.day ? button('Buka hari kerja aktif','calendar-blank','active-day','secondary') : ''))
    + (preview ? `<section class="panel tiktok-preview" id="tiktok-preview" aria-labelledby="tiktok-preview-title" data-video-id="${preview.id}">
      <div class="tiktok-preview-info">
        <h2 id="tiktok-preview-title" tabindex="-1">Pratinjau TikTok</h2>
        <p>${escape(preview.name)} · Video #${preview.id} · ${dateLabel(preview.day)}</p>
        <div class="tiktok-preview-actions">
          ${preview.status === 'pending' ? button('Review video ini','check-square','review-one','secondary','data-id="' + preview.id + '"') : ''}
          <a class="text-link" href="${escape(preview.url)}" target="_blank" rel="noreferrer">Buka di TikTok ${icon('arrow-up-right')}</a>
        </div>
        <p class="quiet" data-tiktok-status role="status">Memuat pemutar TikTok…</p>
      </div>
      <div class="tiktok-player" data-tiktok-player></div>
    </section>` : '')
    + (owner ? '' : `<section class="panel submit-panel"><div class="panel-head"><div><h2>Setor link video</h2><p>Satu link per baris. Kamu bisa menyetor hingga 100 link sekaligus.</p></div><span class="metric-icon mint">${icon('link-simple')}</span></div>
        <form data-form="submit-links" class="link-form"><label class="sr-only" for="links">Link video</label>
        <textarea id="links" name="links" rows="4" placeholder="https://www.tiktok.com/@akun/video/..." ${active ? 'required' : 'disabled'}></textarea>
        <div class="form-foot"><span class="quiet">${active ? 'Hari kerja ' + dateLabel(active.day) : 'Pilih tanggal dengan absensi tercatat.'}</span>
        <button class="button primary" ${active ? '' : 'disabled'} type="submit">${icon('paper-plane-tilt')}Kirim link</button></div></form></section>`)
    + `<section class="panel"><div class="panel-head"><div><h2>Daftar video</h2><p>${owner ? 'Cek akses video, akun penugasan, dan kesesuaian dengan brief.' : escape(user.name) + ' · ' + dateLabel(s.day)}</p></div>${owner ? '' : dayFilter(s)}</div>
      <div class="tab-row">${filters.map(filter => `<button type="button" class="tab ${tab === filter ? 'active' : ''}" data-act="tab" data-tab="${filter}">${labels[filter]}</button>`).join('')}</div>
      ${review ? `<div class="batch-bar"><span>${shownSelection.length} dipilih dari ${list.length} video</span>${button('Review pilihan','check-square','review-many','primary',shownSelection.length ? '' : 'disabled')}</div>` : ''}
      ${table([...(review ? [`<input type="checkbox" aria-label="Pilih video yang ditampilkan" data-select-all ${list.length && shownSelection.length === list.length ? 'checked' : ''} ${list.length ? '' : 'disabled'}>`] : []),
        ...(owner ? ['Karyawan'] : []),'Link video','Status','Kategori','Insentif',''],rows,empty('video-camera','Belum ada video di daftar ini'))}
    </section>`;
}

function bonusReasonNote(video) {
  return video.bonus_reason ? `<small class="table-sub wrap">${escape(video.bonus_reason)}</small>` : '';
}

export function incentiveView(s, owner) {
  const total = getSum(s.totals,'amount');
  const paid = getSum(s.totals,'paid');
  const rows = s.totals.map(t => {
    const due = s.bonusVideos.filter(v => v.user_id === t.user_id && !v.payment_id);
    return `<tr><td><div class="person">${avatar(t.name,t.user_id)}<span><strong>${escape(t.name)}</strong><small>${t.count} video tambahan</small></span></div></td>
      <td>${rupiah(t.amount)}</td><td>${rupiah(t.paid)}</td><td><strong>${rupiah(t.amount-t.paid)}</strong></td>
      <td>${due.length ? button('Catat pembayaran','wallet','payment','secondary','data-id="' + t.user_id + '"') : badge('paid')}</td></tr>`;
  }).join('');
  const paidRows = s.payments.map(p => `<tr><td><strong>${escape(p.name)}</strong></td><td>${dateLabel(p.paid_at)}</td>
    <td>${dateLabel(p.from_day)} – ${dateLabel(p.to_day)}</td><td>${p.count}</td><td><strong>${rupiah(p.amount)}</strong></td><td class="wrap">${escape(p.note || '—')}</td></tr>`).join('');
  const bonusRows = s.bonusVideos.map(v => `<tr><td>${dateLabel(v.day)}</td>${owner ? `<td>${escape(v.name)}</td>` : ''}
    <td><a class="video-link" href="${escape(v.url)}" target="_blank" rel="noreferrer">${icon('arrow-up-right')}${escape(v.platform)} · Video ${v.id}</a></td>
    <td>${rupiah(v.amount)}${bonusReasonNote(v)}</td><td>${v.payment_id ? badge('paid') : 'Belum dibayar'}</td></tr>`).join('');
  return pageHead(owner ? 'Insentif tim' : 'Insentif saya', 'Rekap video tambahan yang disetujui dan riwayat pembayaran.',
    button('Ekspor CSV','download-simple','export-bonus','secondary'))
    + `<div class="metrics employee-metrics">
      ${metric('Insentif disetujui',rupiah(total),getSum(s.totals,'count') + ' video tambahan','coins','mint')}
      ${metric('Belum dibayar',rupiah(total-paid),'Insentif yang masih tercatat terbuka','wallet','yellow')}
      ${metric('Sudah dibayar',rupiah(paid),'Pembayaran pada video dalam periode','check-circle','blue')}
    </div>
    <section class="panel"><div class="panel-head"><div><h2>${owner ? 'Rekap per karyawan' : 'Video tambahan'}</h2><p>Filter berdasarkan tanggal kerja.</p></div></div>
      ${rangeFilter(s)}
      ${owner ? table(['Karyawan','Disetujui','Sudah dibayar','Sisa',''],rows,empty('wallet','Belum ada insentif di periode ini'))
        : table(['Tanggal kerja','Video','Nominal','Status'],bonusRows,empty('wallet','Belum ada insentif di periode ini'))}</section>
    <section class="panel section-gap"><div class="panel-head"><div><h2>Riwayat pembayaran</h2><p>Periode kerja yang beririsan dengan filter.</p></div></div>
      ${table(['Karyawan','Tanggal bayar','Periode asal','Video','Nominal','Catatan'],paidRows,empty('receipt','Belum ada pembayaran tercatat'))}</section>
    ${owner ? `<section class="panel section-gap"><div class="panel-head"><div><h2>Rincian video tambahan</h2><p>Telusuri link yang membentuk nominal insentif.</p></div></div>
     ${table(['Tanggal kerja','Karyawan','Video','Nominal','Status'],bonusRows,empty('video-camera','Belum ada video tambahan'))}</section>` : ''}`;
}

const salaryRate = value => 'Rp' + value.toLocaleString('id-ID', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
}) + '/jam';

export function payrollView(s, owner) {
  const title = owner ? 'Penghasilan tim' : 'Penghasilan saya';
  if (!s.payroll) return pageHead(title,'Memuat rekap jam dan estimasi gaji.');

  const { month, weeks, employees, monthlySalary, salaryMinutes } = s.payroll;
  const active = employees.filter(employee => employee.active);
  const ownEstimate = employees[0]?.estimate;
  const dayOfWeek = new Date(s.today + 'T00:00:00Z').getUTCDay();
  const nextDefault = dayOfWeek === 0 || dayOfWeek === 6;
  const weekName = week => 'Mulai ' + dateLabel(week,true);
  const emptyEstimate = empty('calendar-blank','Jadwal gaji belum tersedia untuk bulan ini',
    'Simpan satu hari libur mingguan untuk mulai menghitung estimasi.');
  const pickMonth = `<label class="date-picker">${icon('calendar-blank')}<span class="sr-only">Bulan gaji</span>
    <input type="month" aria-label="Bulan gaji" data-salary-month value="${month}"></label>`;
  const payrollEmployees = employees.filter(employee => employee.active || employee.estimate?.creditedMs > 0);
  const rows = payrollEmployees.map(employee => {
    const estimate = employee.estimate;
    return `<tr><td><strong>${escape(employee.name)}</strong></td>
      <td>${estimate ? duration(estimate.plannedMs,true) : '—'}</td>
      <td>${estimate ? duration(estimate.creditedMs,true) : '—'}</td>
      <td>${estimate ? salaryRate(estimate.hourlyRate) : '—'}</td>
      <td><strong>${estimate ? rupiah(estimate.amount) : '—'}</strong></td></tr>`;
  }).join('');
  const dayRows = ownEstimate?.days.map(entry => {
    const status = entry.rest ? 'Libur mingguan' : entry.actualMs != null ? 'Selesai'
      : entry.open ? 'Menunggu check-out atau koreksi' : entry.day < s.today ? 'Belum ada absensi selesai' : 'Terjadwal';
    return `<tr><td>${dateLabel(entry.day,true)}</td><td>${status}</td>
      <td>${entry.actualMs == null ? '—' : duration(entry.actualMs,true)}</td>
      <td>${entry.earnedMs ? duration(entry.earnedMs,true) : '—'}</td></tr>`;
  }).join('') ?? '';
  const scheduleRows = active.map(employee => `<tr>${owner ? '<td><strong>' + escape(employee.name) + '</strong></td>' : ''}
    ${employee.daysOff.map(day => `<td>${day ? dateLabel(day,true) : 'Belum dipilih'}</td>`).join('')}</tr>`).join('');
  const form = active.length ? `<form class="filters" data-form="payroll-schedule">
    ${owner ? `<label>Karyawan<select name="userId" required><option value="">Pilih karyawan</option>
      ${active.map(employee => `<option value="${employee.id}">${escape(employee.name)}</option>`).join('')}</select></label>` : ''}
    <label>Minggu<select name="week">
      ${weeks.map((week,index) => `<option value="${week}" ${Boolean(index) === nextDefault ? 'selected' : ''}>${weekName(week)}</option>`).join('')}
    </select></label>
    <label>Hari libur<select name="weekday" required><option value="">Pilih hari</option>
      ${['Senin','Selasa','Rabu','Kamis','Jumat','Sabtu','Minggu'].map((day,index) => `<option value="${index + 1}">${day}</option>`).join('')}
    </select></label>
    <button type="submit" class="button primary">${icon('floppy-disk')}Simpan jadwal</button>
  </form>` : '';
  const details = `<section class="panel section-gap"><div class="panel-head"><div><h2>${owner ? 'Rekap gaji' : 'Rincian jam'}</h2>
    <p>Tarif dihitung dari ${rupiah(monthlySalary)} dibagi jam terjadwal sebulan. Estimasi memakai jam efektif sesi yang sudah selesai, sampai ${salaryMinutes / 60} jam per hari kerja.</p></div></div>
    ${owner ? table(['Karyawan','Jam terjadwal','Jam dihitung','Tarif','Estimasi gaji'],rows,emptyEstimate)
      : table(['Tanggal','Status','Jam efektif','Jam dihitung'],dayRows,emptyEstimate)}</section>`;
  return pageHead(title,'Estimasi gaji berdasarkan absensi.',pickMonth)
    + (owner || !ownEstimate ? '' : `<div class="metrics employee-metrics">
      ${metric('Estimasi gaji',rupiah(ownEstimate.amount),'Di luar insentif video','money','mint')}
      ${metric('Tarif per jam',salaryRate(ownEstimate.hourlyRate),rupiah(monthlySalary) + ' untuk jadwal sebulan penuh','coins','blue')}
      ${metric('Jam dihitung',duration(ownEstimate.creditedMs,true),'Dari ' + duration(ownEstimate.plannedMs,true) + ' terjadwal','clock','purple')}
    </div>`)
    + `<section class="panel"><div class="panel-head"><div><h2>Libur mingguan</h2>
      <p>Pilih satu hari Senin–Minggu. Pilihan berulang setiap minggu sampai diubah.</p></div></div>
      ${form}
      ${table([...(owner ? ['Karyawan'] : []),'Minggu ini','Minggu depan'],scheduleRows,empty('users','Belum ada karyawan aktif'))}</section>`
    + details
    + `<div class="section-gap"><a class="button secondary" href="#insentif">${icon('wallet')}Lihat insentif video</a></div>`;
}

export function employeesView(s) {
  const rows = s.team.map(u => `<tr><td><div class="person">${avatar(u.name,u.id)}<span><strong>${escape(u.name)}</strong><small>@${escape(u.username)}</small></span></div></td>
    <td>${dateLabel(u.joined_day)}</td><td><div class="employee-actions">
      ${button('Reset password','key','reset','secondary','data-id="' + u.id + '"')}
      ${button('Hapus','trash','archive-employee','remove-button','data-id="' + u.id + '" aria-label="Hapus ' + escape(u.name) + '"')}
    </div></td></tr>`).join('');
  return pageHead('Karyawan','Kelola akun untuk anggota tim produksi.',button('Tambah karyawan','plus','employee','primary'))
    + `<section class="panel"><div class="panel-head"><div><h2>Anggota tim</h2><p>${s.team.length} akun karyawan</p></div></div>
      ${table(['Nama','Ditambahkan',''],rows,empty('users','Belum ada karyawan','Tambah akun, lalu bagikan username dan password kepada pemiliknya.'))}</section>`;
}

export function settingsView(s) {
  const labels = [[1,'Senin'],[2,'Selasa'],[3,'Rabu'],[4,'Kamis'],[5,'Jumat'],[6,'Sabtu'],[0,'Minggu']];
  return pageHead('Pengaturan','Atur ketentuan kerja yang digunakan oleh tim.')
    + `<section class="panel settings-panel"><div class="panel-head"><div><h2>Jam kerja dan target</h2><p>Perubahan durasi, target, dan tarif berlaku mulai sesi berikutnya.</p></div></div>
    <form data-form="settings" class="settings-form">
      <label>Nama bisnis<input name="name" type="text" value="${escape(s.settings.name)}" maxlength="60" required></label>
      <div class="field-grid">
        <label>Durasi efektif (menit)<input name="minutes" type="number" min="30" max="1440" value="${s.settings.minutes}" required></label>
        <label>Target video harian<input name="target" type="number" min="1" max="300" value="${s.settings.target}" required></label>
        <label>Insentif per video (Rp)<input name="rate" type="number" min="0" max="1000000" value="${s.settings.rate}" required></label>
      </div>
      <fieldset><legend>Hari kerja</legend><div class="days">${labels.map(([day,label]) => `<label><input type="checkbox" name="days" value="${day}" ${s.settings.days.includes(day) ? 'checked' : ''}>${label}</label>`).join('')}</div></fieldset>
      <label>Jam pengingat check-in (opsional, WIB)<input name="cutoff" type="time" value="${escape(s.settings.cutoff)}"></label>
      <p class="quiet">Pengingat check-in berlaku pada hari kerja. Karyawan tetap dapat check-in sesuai waktu mulai yang sebenarnya.</p>
      <button class="button primary" type="submit">${icon('floppy-disk')}Simpan pengaturan</button>
    </form></section>`;
}

const copyBtn = (value, label) => `<button type="button" class="icon-button cred-copy" data-act="copy" data-copy="${escape(value)}" aria-label="Salin ${label}" title="Salin ${label}">${icon('copy')}</button>`;

function credRows(a) {
  const combined = 'Email: ' + a.email + '\nPassword: ' + a.password + (a.twofa ? '\n2FA: ' + a.twofa : '') + (a.code_url ? '\nHTTP: ' + a.code_url : '');
  const secret = (label, value) => `<div class="cred-row"><span class="cred-label">${label}</span>
    <code class="cred-val" data-secret data-value="${escape(value)}">••••••••</code>${copyBtn(value, label.toLowerCase())}</div>`;
  return `<div class="cred-rows">
    <div class="cred-row"><span class="cred-label">Email</span><code class="cred-val">${escape(a.email)}</code>${copyBtn(a.email, 'email')}</div>
    ${secret('Password', a.password)}
    ${a.twofa ? secret('2FA', a.twofa) : ''}
    ${a.code_url ? `<div class="cred-row"><span class="cred-label">HTTP</span><a class="cred-val cred-link" href="${escape(a.code_url)}" target="_blank" rel="noopener noreferrer">Buka link kode</a>${copyBtn(a.code_url, 'link HTTP')}</div>` : ''}
    <button type="button" class="button secondary cred-copy-all" data-act="copy" data-copy="${escape(combined)}">${icon('copy')}<span>Salin semua</span></button>
  </div>`;
}

function stockCard(a, foot) {
  const typeBadge = `<span class="badge ${a.type === 'sharing' ? 'purple' : 'blue'}"><span></span>${a.type === 'sharing' ? 'Sharing' : 'Private'}</span>`;
  return `<article class="panel stock-card" data-card>
    <div class="stock-card-head"><div class="stock-card-title"><strong>${escape(a.product)}</strong>${typeBadge}</div>
      <button type="button" class="button quiet-button stock-reveal" data-act="reveal-card" aria-pressed="false">${icon('eye')}<span>Lihat</span></button></div>
    ${credRows(a)}${foot}</article>`;
}

export function stockView(s, owner, view) {
  const { tab, product, type } = view;
  const products = [...new Set(s.stock.map(a => a.product))].sort((a, b) => a.localeCompare(b, 'id'));
  const accounts = s.stock.filter(a => (!product || a.product === product) && (!type || a.type === type));
  const totalAvailable = s.stock.reduce((n, a) => n + a.available, 0);
  const totalSent = s.stock.reduce((n, a) => n + a.sent, 0);
  const sentByAccount = new Map();
  for (const slot of s.stockSlots) {
    if (slot.status !== 'sent') continue;
    if (!sentByAccount.has(slot.account_id)) sentByAccount.set(slot.account_id, []);
    sentByAccount.get(slot.account_id).push(slot);
  }
  const availableFoot = a => `<div class="stock-card-foot">
    <span class="quiet">${a.type === 'sharing' ? a.available + ' dari ' + a.capacity + ' slot tersedia' : 'Siap dikirim'}</span>
    <div class="stock-actions">${button('Tandai terkirim', 'paper-plane-tilt', 'send-stock', 'primary', 'data-id="' + a.id + '"')}
      ${owner ? button('Hapus', 'trash', 'archive-stock', 'remove-button', 'data-id="' + a.id + '" aria-label="Hapus ' + escape(a.product) + '"') : ''}</div></div>`;
  const sentFoot = a => `<div class="sent-list">${(sentByAccount.get(a.id) || []).map(slot => `<div class="sent-item">
    <div><strong>${slot.buyer ? escape(slot.buyer) : 'Tanpa catatan pembeli'}</strong>
      <small>${dateLabel(slot.sent_at)} · ${clockLabel(slot.sent_at)} WIB${slot.sent_by ? ' · oleh ' + escape(slot.sent_by) : ''}</small></div>
    ${button('Kembalikan', 'arrow-counter-clockwise', 'return-stock', 'quiet-button', 'data-id="' + slot.id + '"')}</div>`).join('')}</div>`;
  const shown = tab === 'available' ? accounts.filter(a => a.available > 0) : accounts.filter(a => a.sent > 0);
  const cards = shown.map(a => stockCard(a, tab === 'available' ? availableFoot(a) : sentFoot(a))).join('');
  const list = cards ? `<div class="stock-grid">${cards}</div>`
    : tab === 'available'
      ? empty('vault', 'Belum ada akun siap dikirim', s.stock.length ? 'Tidak ada stok untuk filter ini, atau semuanya sudah terkirim.' : 'Tekan Tambah akun untuk mulai mengisi stok.')
      : empty('paper-plane-tilt', 'Belum ada akun terkirim', 'Slot yang kamu tandai terkirim akan muncul di sini.');
  const segments = [['', 'Semua'], ['private', 'Private'], ['sharing', 'Sharing']];
  return pageHead('Stok akun', 'Kelola akun jualan: private dan sharing, yang belum dan sudah dikirim ke pembeli.',
    button('Tambah akun', 'plus', 'add-stock', 'primary'))
    + `<div class="metrics">
      ${metric('Slot tersedia', totalAvailable, 'Siap dikirim ke pembeli', 'vault', 'mint')}
      ${metric('Sudah terkirim', totalSent, 'Slot yang sudah diberikan', 'paper-plane-tilt', 'blue')}
      ${metric('Produk aktif', products.length, 'Jenis akun di stok', 'squares-four', 'purple')}
    </div>
    <section class="panel"><div class="panel-head"><div><h2>Daftar stok</h2><p>Password dan 2FA disembunyikan sampai kamu menekan Lihat.</p></div>
      <div class="stock-filter"><label class="sr-only" for="stock-product-filter">Produk</label>
        <select id="stock-product-filter" data-stock-product><option value="">Semua produk</option>
          ${products.map(p => `<option value="${escape(p)}" ${p === product ? 'selected' : ''}>${escape(p)}</option>`).join('')}</select>
        <div class="segmented">${segments.map(([value, label]) => `<button type="button" class="seg ${type === value ? 'active' : ''}" data-act="stock-type" data-type="${value}">${label}</button>`).join('')}</div>
      </div></div>
      <div class="tab-row"><button type="button" class="tab ${tab === 'available' ? 'active' : ''}" data-act="stock-tab" data-tab="available">Belum dikirim</button>
        <button type="button" class="tab ${tab === 'sent' ? 'active' : ''}" data-act="stock-tab" data-tab="sent">Sudah dikirim</button></div>
      ${list}</section>`;
}

export function sopView(s) {
  const parts = [
    ['sign-in','Mulai kerja','Check-in saat benar-benar mulai. Target durasi saat ini ' + duration(s.settings.minutes * 60_000) + ' efektif. Gunakan tombol istirahat dan lanjut saat mengambil jeda.'],
    ['video-camera','Setor hasil','Kumpulkan link video dari akun penugasan, satu link per baris. Owner meninjau video yang bisa dibuka dan sesuai brief. Satu link video yang dikenali hanya bisa diklaim sekali.'],
    ['target','Penuhi target','Target saat ini ' + s.settings.target + ' video disetujui per hari kerja. Video berstatus perlu revisi bisa dikirim ulang. Durasi kerja dan target video dicatat masing-masing.'],
    ['clipboard-text','Ajukan izin atau target','Pilih tanggal kerja dan isi alasan di menu Pengajuan. Izin dan perubahan target dicatat di rekap setelah owner menyetujuinya.'],
    ['wallet','Lihat insentif','Tarif standar sesi baru ' + rupiah(s.settings.rate) + ' per video tambahan yang disetujui. Owner bisa menetapkan nominal khusus dengan alasan saat review. Penyesuaian target harian hanya berlaku untuk evaluasi produksi. Pembayaran ditandai oleh owner.'],
    ['flag','Laporkan kendala','Laporkan jika bahan belum tersedia, akun bermasalah, atau unggahan gagal. Laporan masuk ke daftar tindak lanjut owner.'],
    ['sign-out','Akhiri kerja','Check-out saat selesai bekerja. Jika durasi masih kurang, gunakan izin pulang awal yang disetujui atau isi alasan saat check-out. Ajukan koreksi jika catatan jam perlu diperbaiki.'],
  ];
  return pageHead('SOP kerja','Panduan absensi dan pelaporan konten untuk tim.')
    + `<div class="sop-grid">${parts.map(([glyph,title,desc]) => `<article class="panel sop-card"><span class="metric-icon mint">${icon(glyph)}</span>
    <h2>${title}</h2><p>${desc}</p></article>`).join('')}</div>`;
}
