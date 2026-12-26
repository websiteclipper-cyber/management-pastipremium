import {
  escape, icon, avatar, button, empty, rupiah, dateLabel, clockLabel, localInput, timer, duration, worked, submissionShift,
  ownerHome, employeeHome, attendanceView, contentView, incentiveView, employeesView, settingsView, sopView, stockView,
  attendanceEntries, dailyPlan, dailyRequestsView, payrollView, recapNotes, requestLabels, statusLabel,
} from './views.js';
import { bonusVideoIds, maxIncentiveAmount } from './video-incentives.js';
import { tiktokPlayerOrigin, tiktokPreviewSource } from './tiktok.js';

const shell = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const routes = {
  owner: [['ringkasan','squares-four','Ringkasan'], ['absensi','clock','Absensi'],
    ['konten','video-camera','Konten'], ['penghasilan','money','Penghasilan'], ['insentif','wallet','Insentif'], ['pengajuan','clipboard-text','Pengajuan'], ['karyawan','users','Karyawan'],
    ['stok','vault','Stok akun'],
    ['pengaturan','gear-six','Pengaturan'], ['sop','book-open','SOP kerja']],
  employee: [['hari-ini','house','Hari ini'], ['konten','video-camera','Konten saya'],
    ['penghasilan','money','Penghasilan saya'], ['insentif','wallet','Insentif saya'], ['riwayat','clock-counter-clockwise','Riwayat kerja'],
    ['pengajuan','clipboard-text','Pengajuan'], ['stok','vault','Stok akun'], ['sop','book-open','SOP kerja']],
};
let session;
let data;
let filter = {};
let salaryMonth = '';
let selection = new Set();
let contentTab = '';
let stockTab = 'available';
let stockProduct = '';
let stockType = '';
let drawer = false;
let inbox = false;
let refreshId = 0;
let clockDelta = 0;
let toastTimer;
let activeSubmit;
let worker;
let emailLink;
let tiktokPreviewId;
let tiktokPlaying = false;
let tiktokLoadTimer;

const role = () => session.user.role;
const owner = () => role() === 'owner';
const route = () => {
  const requested = location.hash.slice(1);
  return routes[role()].some(([name]) => name === requested) ? requested : routes[role()][0][0];
};
const trim = (name, fields) => String(fields.get(name) ?? '').trim();
const person = id => data.team.find(u => u.id === id);
const brand = name => `<span class="brand-mark">${icon('check-square-offset')}</span><span class="brand-name">${escape(name)}</span>`;

async function api(path, payload) {
  const request = payload == null ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  };
  const response = await fetch('/api' + path, request);
  let result;
  try { result = await response.json(); } catch { throw new Error('Respons server tidak dapat dibaca.'); }
  if (!response.ok) {
    if (response.status === 401 && session?.user) {
      session.user = null;
      if (dialog.open) dialog.close();
      render();
    }
    throw new Error(result.error || 'Permintaan belum berhasil.');
  }
  return result;
}

function say(message, isError = false) {
  clearTimeout(toastTimer);
  toast.classList.toggle('error', isError);
  toast.innerHTML = `${icon(isError ? 'warning-circle' : 'check-circle')}<span>${escape(message)}</span>`;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 6500 : 3800);
}

async function refresh(repaint = true, preservePreview = false) {
  const id = ++refreshId;
  const params = new URLSearchParams(Object.entries(filter).filter(([, value]) => value));
  if (route() === 'penghasilan') params.set('salaryMonth', salaryMonth || 'current');
  const next = await api('/state?' + params);
  if (id !== refreshId || !session.user || (preservePreview && tiktokPlaying)) return;
  const unchanged = preservePreview && data && Object.keys(next).every(key =>
    key === 'now' || JSON.stringify(next[key]) === JSON.stringify(data[key]));
  data = next;
  clockDelta = next.now - Date.now();
  if (repaint && !unchanged) render();
}

function resetContext() {
  data = undefined;
  filter = {};
  salaryMonth = '';
  selection.clear();
  contentTab = '';
  stockTab = 'available';
  stockProduct = '';
  stockType = '';
  tiktokPreviewId = undefined;
  drawer = false;
  inbox = false;
}

async function startSession(user, resetHash = true) {
  session.user = user;
  resetContext();
  if (resetHash) history.replaceState(null,'', location.pathname + '#' + routes[user.role][0][0]);
  await refresh();
}

function loginScreen() {
  const setup = session.needsSetup;
  const field = (label, name, type = 'text', auto = '', props = '') =>
    input(label, name, type, '', `${auto ? 'autocomplete="' + auto + '"' : ''} ${props} required`);
  return `<main class="auth">
    <section class="auth-main">
      <div class="brand auth-brand">${brand(session.name)}</div>
      <div class="auth-form">
        <h1>${setup ? 'Buat akun owner' : 'Masuk ke Ruang Kerja'}</h1>
        <p>${setup ? 'Siapkan akun pertama untuk mengelola tim.' : 'Catat jam kerja dan pantau hasil produksi tim.'}</p>
        <form data-form="${setup ? 'setup' : 'login'}" class="stack">
          ${setup ? field('Nama bisnis','business','text','organization','maxlength="60"') + field('Nama owner','name','text','name','maxlength="80"') : ''}
          ${field('Username','username','text','username','autocapitalize="none" maxlength="40"')}
          ${field('Password','password','password',setup ? 'new-password' : 'current-password',setup ? 'minlength="10" maxlength="128"' : 'maxlength="128"')}
          ${setup && session.setupToken ? field('Kode setup','token','password','off') : ''}
          <button class="button primary auth-submit" type="submit">${setup ? 'Buat akun dan masuk' : 'Masuk'} ${icon('arrow-right')}</button>
          <p role="alert" class="form-error" hidden></p>
        </form>
        ${!setup && !session.demo ? `<button class="text-link recovery-link" type="button" data-act="forgot-password">Lupa password?</button>` : ''}
        ${session.demo ? `<div class="demo-choices"><span>Coba dengan data demo</span>
          ${button('Sebagai owner','squares-four','demo-owner','secondary')}
          ${button('Sebagai karyawan','identification-card','demo-employee','secondary')}</div>` : ''}
      </div>
      <footer>${icon('shield-check')} Akses internal tim
        <a href="/tentang.html">Tentang</a><a href="/privasi.html">Privasi</a><a href="/ketentuan.html">Ketentuan</a>
      </footer>
    </section>
    <aside class="auth-art"><div class="auth-ring"></div><div class="auth-art-copy"><span class="brand-mark">${icon('check-square-offset')}</span>
      <h2>Kerja tercatat.<br>Tim lebih rapi.</h2><p>Absensi, target video, dan insentif dalam satu tempat.</p></div></aside>
  </main>`;
}

function inboxView() {
  const unread = data.notifications.filter(n => !n.read_at).length;
  return `<div class="inbox"><div class="inbox-head"><h2>Notifikasi</h2>
    <button type="button" class="text-link" data-act="read" ${unread ? '' : 'disabled'}>Tandai dibaca</button></div>
    <div class="inbox-items">${data.notifications.length ? data.notifications.map(n => `<a href="#${escape(n.route)}" class="inbox-item ${n.read_at ? '' : 'unread'}" data-act="inbox-link">
      <span class="bell-dot"></span><span><strong>${escape(n.title)}</strong><small>${escape(n.body)}</small><time>${dateLabel(n.created_at)} · ${clockLabel(n.created_at)} WIB</time></span></a>`).join('')
      : empty('bell','Belum ada notifikasi')}</div>
    <div class="inbox-foot">${button('Pengaturan notifikasi','gear-six','notifications','secondary')}</div></div>`;
}

function sidebar(active) {
  const user = session.user;
  const name = data.settings.name;
  const nav = routes[role()];
  const counts = owner() ? {
    konten: data.videos.filter(v => v.status === 'pending').length,
    pengajuan: data.dailyRequests.filter(r => r.status === 'pending').length,
  } : {};
  return `<aside class="sidebar ${drawer ? 'open' : ''}">
    <a class="brand" href="#${nav[0][0]}" aria-label="${escape(name)}">${brand(name)}</a>
    <div class="workspace"><span class="workspace-icon">${icon(owner() ? 'buildings' : 'briefcase')}</span>
      <div><strong>${owner() ? 'Ruang owner' : 'Ruang karyawan'}</strong><small>Operasional tim</small></div>
      <span class="workspace-status" title="Aktif"></span>
    </div>
    <nav aria-label="Navigasi utama"><div class="nav-label">MENU UTAMA</div>
      ${nav.map(([path, glyph, label]) => `${path === (owner() ? 'pengaturan' : 'sop') ? '<div class="nav-divider"></div>' : ''}
       <a href="#${path}" ${path === active ? 'class="active" aria-current="page"' : ''}>${icon(glyph)}<span>${label}</span>
       ${counts[path] ? `<b class="nav-count">${counts[path]}</b>` : ''}</a>`).join('')}
    </nav>
    <div class="sidebar-foot">
      ${session.demo ? `<button class="demo-switch" type="button" data-act="demo-${owner() ? 'employee' : 'owner'}">${icon('arrows-left-right')} Coba tampilan ${owner() ? 'karyawan' : 'owner'}</button>` : ''}
      <button class="profile" type="button" data-act="profile">${avatar(user.name,user.id,'profile-avatar')}<span><strong>${escape(user.name)}</strong>
        <small>${owner() ? 'Owner' : 'Karyawan'}</small></span>${icon('dots-three-vertical')}</button>
    </div>
    </aside>`;
}

function render() {
  clearTimeout(tiktokLoadTimer);
  tiktokPlaying = false;
  if (!session) return;
  if (!session.user) {
    shell.innerHTML = loginScreen();
    return;
  }
  if (!data) return;
  const active = route();
  const page = {
    ringkasan: () => ownerHome(data,session.user), 'hari-ini': () => employeeHome(data,session.user),
    absensi: () => attendanceView(data,true,session.user), riwayat: () => attendanceView(data,false,session.user),
    pengajuan: () => dailyRequestsView(data,owner()),
    konten: () => contentView(data,owner(),contentTab || (owner() ? 'pending' : 'day'),selection,session.user,tiktokPreviewId),
    penghasilan: () => payrollView(data,owner()), insentif: () => incentiveView(data,owner()), karyawan: () => employeesView(data),
    stok: () => stockView(data,owner(),{ tab: stockTab, product: stockProduct, type: stockType }),
    pengaturan: () => settingsView(data), sop: () => sopView(data),
  };
  const unread = data.notifications.filter(n => !n.read_at).length;
  const label = routes[role()].find(([path]) => path === active)[2];
  shell.innerHTML = `<div class="layout">${sidebar(active)}${drawer ? '<button aria-label="Tutup menu" type="button" class="drawer-shade" data-act="menu"></button>' : ''}
    <div class="main">
      <header class="topbar"><div class="top-left"><button class="icon-button mobile-menu" type="button" aria-label="Menu utama" data-act="menu">${icon('list')}</button>
        <span class="crumb">${icon('house')}<span>Ruang kerja</span>${icon('caret-right')}<strong>${label}</strong></span></div>
        <div class="top-right">${session.demo ? `<span class="demo-pill"><span></span> Mode demo</span>` : ''}
          <button class="icon-button bell ${inbox ? 'selected' : ''}" type="button" aria-label="Notifikasi${unread ? ', ' + unread + ' baru' : ''}" aria-expanded="${inbox}" data-act="inbox">
            ${icon('bell')}${unread ? '<span></span>' : ''}</button>
          ${inbox ? inboxView() : ''}
        </div>
      </header>
      <main class="main-inner" id="main-content">${page[active]()}</main>
    </div></div>`;
  document.title = label + ' · ' + data.settings.name;
  const preview = shell.querySelector('#tiktok-preview');
  if (preview) void loadTikTokPreview(preview);
}

async function loadTikTokPreview(panel) {
  const video = data.videos.find(v => v.id === Number(panel.dataset.videoId));
  const source = tiktokPreviewSource(video?.url);
  const status = panel.querySelector('[data-tiktok-status]');
  let videoId = source?.id;
  if (source?.shortUrl) {
    try { ({ videoId } = await api('/videos/' + video.id + '/tiktok-preview')); } catch {}
  }
  if (!panel.isConnected) return;
  if (typeof videoId !== 'string' || !/^\d{1,24}$/.test(videoId)) {
    status.textContent = 'Pratinjau tidak tersedia. Coba buka video di TikTok.';
    return;
  }
  const frame = document.createElement('iframe');
  frame.title = 'Pemutar TikTok, video ' + video.id;
  frame.allow = 'fullscreen';
  frame.referrerPolicy = 'no-referrer';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
  frame.src = tiktokPlayerOrigin + '/player/v1/' + videoId + '?autoplay=0&rel=0';
  frame.addEventListener('load', () => {
    if (!panel.isConnected || status.hasAttribute('data-player-error')) return;
    clearTimeout(tiktokLoadTimer);
    status.textContent = '';
  }, {once:true});
  tiktokLoadTimer = setTimeout(() => {
    status.textContent = 'Pemutar belum siap. Jika video tidak muncul, coba buka di TikTok.';
  }, 10_000);
  panel.querySelector('[data-tiktok-player]').append(frame);
}

window.addEventListener('message', event => {
  if (event.origin !== tiktokPlayerOrigin || event.data?.['x-tiktok-player'] !== true) return;
  const panel = shell.querySelector('#tiktok-preview');
  if (!panel || panel.querySelector('iframe')?.contentWindow !== event.source) return;
  if (event.data.type === 'onStateChange') tiktokPlaying = event.data.value === 1;
  const status = panel.querySelector('[data-tiktok-status]');
  if (event.data.type === 'onPlayerReady' || tiktokPlaying) {
    clearTimeout(tiktokLoadTimer);
    status.removeAttribute('data-player-error');
    status.textContent = '';
  } else if (event.data.type === 'onPlayerError' || event.data.type === 'onError') {
    clearTimeout(tiktokLoadTimer);
    tiktokPlaying = false;
    status.setAttribute('data-player-error','');
    status.textContent = 'Video tidak bisa diputar di sini. Coba buka di TikTok.';
  }
});

function modal(title, description, form, fields, label, { meta = '', warning = false } = {}) {
  dialog.innerHTML = `<div class="modal-head"><div><h2 id="modal-title">${title}</h2>${description ? `<p>${description}</p>` : ''}</div>
    <button type="button" class="icon-button" aria-label="Tutup" data-act="close">${icon('x')}</button></div>
    <form class="modal-form stack" data-form="${form}" ${meta}>${fields}<p role="alert" class="form-error" hidden></p>
    <div class="modal-actions">${button('Batal','','close','secondary')}<button class="button ${warning ? 'danger' : 'primary'}" type="submit">${label}</button></div></form>`;
  dialog.setAttribute('aria-labelledby','modal-title');
  if (!dialog.open) dialog.showModal();
}

const area = (label, name, props = '') => `<label>${label}<textarea name="${name}" rows="3" maxlength="300" ${props}></textarea></label>`;
function input(label, name, type, value = '', props = '') {
  const field = `<label>${label}<input name="${name}" type="${type}" value="${escape(value)}" ${props}></label>`;
  if (type !== 'password') return field;
  return `<div class="password-field">${field}<button type="button" class="icon-button password-toggle"
    data-act="toggle-password" aria-label="Lihat ${label.toLowerCase()}" title="Lihat ${label.toLowerCase()}">${icon('eye')}</button></div>`;
}

const newPasswordFields = () =>
  input('Password baru','password','password','','required minlength="10" maxlength="128" autocomplete="new-password"')
  + input('Ulangi password baru','confirm','password','','required minlength="10" maxlength="128" autocomplete="new-password"');

function readEmailLink() {
  const match = location.hash.match(/^#(verify-recovery-email|reset-email-password)=([a-f0-9]{64})$/);
  if (!match) return false;
  emailLink = { action: match[1], token: match[2] };
  history.replaceState(null,'',location.pathname + location.search);
  return true;
}

function openEmailLink() {
  if (!emailLink || !session.recoveryEmailAvailable) return;
  if (emailLink.action === 'verify-recovery-email') {
    modal('Verifikasi email pemulihan','Konfirmasi untuk mengaktifkan alamat ini sebagai email pemulihan owner.',
      'verify-recovery-email','','Aktifkan email');
  } else {
    modal('Buat password baru','Isi password baru untuk akun owner PastiPremium.',
      'reset-email-password',newPasswordFields(),'Reset password owner');
  }
}

function finishPasswordReset(username) {
  session.user = null;
  resetContext();
  dialog.close();
  render();
  shell.querySelector('[name="username"]').value = username;
  shell.querySelector('[name="password"]').focus();
  say('Password berhasil direset. Silakan masuk dengan password baru.');
}

function openProfile() {
  dialog.innerHTML = `<div class="modal-head"><div><h2 id="modal-title">Akun saya</h2><p>@${escape(session.user.username)}</p></div>
    <button type="button" class="icon-button" aria-label="Tutup" data-act="close">${icon('x')}</button></div>
    <div class="modal-form profile-actions">${button('Ganti password','key','password','secondary')}
    ${owner() && session.recoveryEmailAvailable ? button('Email pemulihan','envelope','recovery-email','secondary') : ''}
    ${owner() && !session.demo ? button('Buat kode pemulihan','key','recovery-code','secondary') : ''}
    ${button('Pengaturan notifikasi','bell','notifications','secondary')}${button('Keluar','sign-out','logout','secondary')}</div>`;
  dialog.setAttribute('aria-labelledby','modal-title');
  if (!dialog.open) dialog.showModal();
}

function openNotifications() {
  const available = Boolean(session.pushKey && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  dialog.innerHTML = `<div class="modal-head"><div><h2 id="modal-title">Pengingat di perangkat</h2>
    <p>Aktifkan pengingat absensi dan konten agar pemberitahuan bisa muncul saat aplikasi ditutup.</p></div>
    <button type="button" class="icon-button" aria-label="Tutup" data-act="close">${icon('x')}</button></div>
    <div class="modal-form profile-actions">
      ${available ? button('Aktifkan pengingat','bell-ringing','push-on','primary') + button('Matikan di perangkat ini','bell-slash','push-off','secondary')
        : `<p class="quiet">${session.demo ? 'Pengiriman push dinonaktifkan di mode demo. Pengingat tetap muncul di kotak notifikasi.' : 'Browser ini belum menyediakan push untuk alamat ini. Buka aplikasi melalui HTTPS atau localhost. Gunakan kotak notifikasi untuk membaca pengingat.'}</p>`}
    </div>`;
  dialog.setAttribute('aria-labelledby','modal-title');
  if (!dialog.open) dialog.showModal();
}

async function setupPush(enable) {
  if (!worker) throw new Error('Pengingat belum tersedia di browser ini.');
  if (enable && await Notification.requestPermission() !== 'granted') throw new Error('Izin notifikasi belum diberikan oleh browser.');
  const registration = await worker;
  let subscription = await registration.pushManager.getSubscription();
  if (!enable) {
    if (subscription) {
      await api('/push/remove', { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
    }
    return;
  }
  const raw = atob(session.pushKey.replace(/-/g,'+').replace(/_/g,'/'));
  const key = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('/push', subscription.toJSON());
}

async function call(path, payload, message) {
  const result = await api(path,payload);
  if (dialog.open) dialog.close();
  await refresh();
  if (message) say(message);
  return result;
}

function review(ids) {
  const videos = data.videos.filter(v => ids.includes(v.id) && v.status === 'pending');
  if (!videos.length) return;
  shell.querySelector('#tiktok-preview iframe')?.contentWindow?.postMessage({type:'pause','x-tiktok-player':true}, tiktokPlayerOrigin);
  const bonusIds = bonusVideoIds(videos);
  const extraVideos = videos.filter(v => bonusIds.has(v.id));
  const fields = extraVideos.map(v => `<fieldset class="bonus-option">
    <legend>Video #${v.id} · ${escape(v.name)}</legend>
    <a class="video-link bonus-link" href="${escape(v.url)}" target="_blank" rel="noreferrer">${icon('arrow-up-right')}${escape(v.url.replace(/^https?:\/\//,''))}</a>
    <span class="quiet">Tarif standar ${rupiah(v.rate)}</span>
    ${input('Nominal khusus (Rp)', 'bonus-' + v.id, 'number', '', `min="1" max="${maxIncentiveAmount}" step="1"`)}
    ${area('Alasan nominal khusus','bonus-reason-' + v.id)}
  </fieldset>`).join('');
  modal('Review ' + videos.length + ' video','Periksa akun, akses, dan brief sebelum mengambil keputusan.','review',
    `<label>Keputusan<select name="status"><option value="approved">Setujui</option><option value="revision">Minta revisi</option><option value="rejected">Tolak</option></select></label>
    <fieldset class="review-incentives" data-review-incentives>
      ${extraVideos.length ? `<details>
        <summary>Atur insentif khusus (${extraVideos.length} video tambahan)</summary>
        <p class="quiet">Kosongkan nominal untuk memakai tarif standar. Isi alasan jika mengatur nominal khusus.</p>
        ${fields}
      </details>` : '<p class="quiet">Pilihan ini masih masuk kuota video pokok.</p>'}
    </fieldset>
    ${area('Alasan (wajib untuk revisi atau penolakan)','reason')}`,'Simpan keputusan',
    { meta: 'data-ids="' + videos.map(v => v.id).join(',') + '"' });
}

function exportCsv(type) {
  const first = data.from;
  const last = data.to;
  const rows = type === 'attendance'
    ? [['Nama','Tanggal kerja','Status','Check-in WIB','Check-out WIB','Menit efektif','Konten disetujui','Target harian','Catatan'],
      ...attendanceEntries(data,owner(),session.user).flatMap(({ user, day, shift }) => {
        const plan = dailyPlan(data,user.id,day,shift);
        const actual = shift && !shift.provisional;
        if (!actual && !plan.leave && !plan.early && !plan.adjustment) return [];
        return [[user.name,day,statusLabel(plan.status),actual ? clockLabel(shift.start_at) : '',shift?.end_at ? clockLabel(shift.end_at) : '',
          actual ? Math.floor(worked(shift,data.now)/60_000) : '',shift?.approved ?? 0,plan.target,recapNotes(shift,plan).join(' | ')]];
      })]
    : [['Nama','Tanggal kerja','Link','Nominal','Status','Alasan nominal khusus'],
      ...data.bonusVideos.map(v => [v.name,v.day,v.url,v.amount,v.payment_id ? 'Dibayar' : 'Belum dibayar',v.bonus_reason])];
  const cell = value => {
    let content = String(value ?? '');
    if (/^\s*[=+@-]/.test(content)) content = "'" + content;
    return '"' + content.replace(/"/g,'""') + '"';
  };
  const csv = new Blob(['\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(csv);
  const link = document.createElement('a');
  link.href = url;
  link.download = (type === 'attendance' ? 'absensi-' + (owner() ? data.day : first + '_' + last) : 'insentif-' + first + '_' + last) + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

const actions = {
  menu: () => { drawer = !drawer; render(); },
  inbox: () => { inbox = !inbox; render(); },
  read: () => call('/notifications/read',{},'Notifikasi ditandai dibaca.'),
  'inbox-link': () => { inbox = false; render(); },
  'demo-owner': async () => startSession((await api('/demo',{ role:'owner' })).user),
  'demo-employee': async () => startSession((await api('/demo',{ role:'employee' })).user),
  profile: openProfile,
  close: () => dialog.close(),
  notifications: openNotifications,
  'push-on': async () => { await setupPush(true); dialog.close(); say('Pengingat di perangkat ini aktif.'); },
  'push-off': async () => { await setupPush(false); dialog.close(); say('Pengingat di perangkat ini dimatikan.'); },
  logout: async () => {
    if (session.pushKey && worker) {
      const registration = await worker.catch(() => null);
      const sub = await registration?.pushManager.getSubscription();
      if (sub) await api('/push/remove',{ endpoint: sub.endpoint });
    }
    await api('/logout',{});
    dialog.close();
    session.user = null;
    resetContext();
    history.replaceState(null,'',location.pathname);
    render();
  },
  password: () => modal('Ganti password','Gunakan minimal 10 karakter.','password',
    input('Password sekarang','current','password','','required autocomplete="current-password"')
    + input('Password baru','password','password','','required minlength="10" autocomplete="new-password"'),'Simpan password'),
  'forgot-password': () => {
    if (!session.recoveryEmailAvailable) return actions['recover-password']();
    modal('Lupa password','Masukkan email pemulihan owner. Karyawan bisa menghubungi owner untuk reset password.',
      'request-email-reset',input('Email pemulihan','email','email','','required maxlength="254" autocomplete="email"')
      + '<div><button class="text-link" type="button" data-act="recover-password">Pakai kode cadangan</button></div>',
      'Kirim tautan reset');
  },
  'recovery-email': async () => {
    const { email, pending } = await api('/recovery-email');
    const description = (email ? 'Email aktif · ' + escape(email) + '. ' : 'Belum ada email aktif. ')
      + (pending ? 'Menunggu verifikasi · ' + escape(pending) + '.' : 'Buka tautan verifikasi untuk mengaktifkan email.');
    modal('Email pemulihan',description,'recovery-email',
      input('Alamat email','email','email',pending || email,'required maxlength="254" autocomplete="email"')
      + input('Password sekarang','current','password','','required maxlength="128" autocomplete="current-password"'),
      'Kirim verifikasi');
  },
  'recover-password': () => modal('Reset password','Owner dapat memakai kode pemulihan. Karyawan yang lupa password dapat menghubungi owner.','recover-password',
    input('Username owner','username','text','','required autocomplete="username" autocapitalize="none" maxlength="40"')
    + input('Kode pemulihan','code','password','','required autocomplete="off" maxlength="64"')
    + newPasswordFields(),
    'Reset password owner'),
  'recovery-code': () => modal('Buat kode pemulihan','Simpan kode untuk berjaga-jaga jika lupa password. Kode berlaku 30 hari dan menggantikan kode sebelumnya.','recovery-code',
    input('Password sekarang','current','password','','required autocomplete="current-password" maxlength="128"'),'Buat kode'),
  'check-in': async () => { await call('/attendance',{action:'in'},'Check-in berhasil.'); },
  pause: () => call('/attendance',{action:'pause'},'Istirahat dimulai.'),
  resume: () => call('/attendance',{action:'resume'},'Waktu kerja dilanjutkan.'),
  'check-out': () => {
    const shift = data.active;
    const short = worked(shift, Date.now() + clockDelta) < shift.minutes * 60_000;
    const permission = dailyPlan(data,session.user.id,shift.day,shift).early;
    const message = short && permission ? 'Izin pulang lebih awal disetujui. Jam pulang aktual akan dicatat.'
      : short ? 'Durasi kerja efektif masih di bawah target.' : 'Jam pulang akan dicatat sesuai waktu sekarang.';
    modal('Check-out',message,'checkout',short && !permission ? area('Alasan pulang lebih awal','reason','required') : '', 'Catat jam pulang');
  },
  correct: el => {
    const id = Number(el.dataset.id);
    const shift = [data.active, ...data.attendance, ...data.history].find(a => a?.id === id);
    modal('Ajukan koreksi absensi','Gunakan waktu aktual dalam WIB. Koreksi menunggu persetujuan owner.','correct',
      input('Jam masuk','start','datetime-local',localInput(shift.start_at),'required')
      + input('Jam pulang','end','datetime-local',localInput(shift.end_at ?? Date.now() + clockDelta),'required')
      + input('Istirahat (menit)','breaks','number',shift.corrected_break ?? Math.floor((shift.break_ms + (shift.pause_at ? Math.max(0,(shift.detached_at ?? data.now)-shift.pause_at) : 0)) / 60_000),'required min="0"')
      + area('Alasan koreksi','reason','required'),'Kirim pengajuan',{meta:'data-id="' + id + '"'});
  },
  'correct-missing': () => modal('Ajukan absensi terlewat','Masukkan tanggal dan waktu kerja aktual dalam WIB. Owner akan meninjau pengajuan.','correct',
    input('Jam masuk','start','datetime-local','','required')
    + input('Jam pulang','end','datetime-local','','required')
    + input('Istirahat (menit)','breaks','number',0,'required min="0"')
    + area('Alasan koreksi','reason','required'),'Kirim pengajuan'),
  'decide-correction': el => {
    const reject = el.dataset.status === 'rejected';
    modal(reject ? 'Tolak koreksi' : 'Setujui koreksi','Keputusan ini akan terlihat di riwayat karyawan.','decide-correction',
      area(reject ? 'Alasan penolakan' : 'Catatan (opsional)','response',reject ? 'required' : ''),
      reject ? 'Tolak koreksi' : 'Setujui koreksi',{ meta:'data-id="' + el.dataset.id + '" data-status="' + el.dataset.status + '"', warning:reject });
  },
  'request-leave': () => modal('Ajukan izin','Pilih jenis izin dan tanggal kerja untuk ditinjau owner.','daily-request',
    `<label><span id="leave-kind-label">Jenis izin</span><select name="kind" aria-labelledby="leave-kind-label" required><option value="leave">Izin tidak masuk</option>
      <option value="early_leave">Izin pulang lebih awal</option></select></label>`
    + input('Tanggal kerja','day','date',data.active?.day ?? data.today,'required')
    + area('Alasan izin','reason','required'),'Kirim pengajuan'),
  'request-target': () => modal('Ajukan penyesuaian target','Isi 0 untuk mengajukan bebas target. Kuota dasar insentif tetap mengikuti sesi kerja.','daily-request',
    '<input type="hidden" name="kind" value="target">'
    + input('Tanggal kerja','day','date',data.active?.day ?? data.today,'required')
    + input('Target video yang diajukan','target','number','','min="0" max="300" required')
    + area('Alasan penyesuaian','reason','required'),'Kirim pengajuan'),
  'adjust-target': () => modal('Atur target harian','Target langsung berlaku untuk tanggal yang dipilih. Isi 0 untuk bebas target. Kuota dasar insentif tetap mengikuti sesi kerja.','daily-request',
    '<input type="hidden" name="kind" value="target">'
    + `<label><span id="target-employee-label">Karyawan</span><select name="userId" aria-labelledby="target-employee-label" required><option value="">Pilih karyawan</option>
      ${data.team.map(u => `<option value="${u.id}">${escape(u.name)} (@${escape(u.username)})</option>`).join('')}</select></label>`
    + input('Tanggal kerja','day','date',data.day,'required')
    + input('Target video','target','number','','min="0" max="300" required')
    + area('Alasan penyesuaian','reason','required'),'Simpan target'),
  'decide-request': el => {
    const request = data.dailyRequests.find(r => r.id === Number(el.dataset.id) && r.status === 'pending');
    if (!request) return;
    const reject = el.dataset.status === 'rejected';
    const label = reject ? 'Tolak pengajuan' : 'Setujui pengajuan';
    const target = request.kind === 'target' ? ' · ' + request.target + ' video' : '';
    const description = escape(request.name) + ' · ' + requestLabels[request.kind] + target + ' · ' + dateLabel(request.day) + ' · ' + escape(request.reason);
    modal(label,description,'decide-request',
      area(reject ? 'Alasan penolakan' : 'Catatan owner (opsional)','response',reject ? 'required' : ''),
      label,{meta:'data-id="' + request.id + '" data-status="' + (reject ? 'rejected' : 'approved') + '"',warning:reject});
  },
  blocker: () => modal('Lapor kendala','Owner akan melihat laporan ini.','blocker',
    `<label>Jenis kendala<select name="kind" required><option value="">Pilih kendala</option>
    <option>Bahan konten belum tersedia</option><option>Akun atau akses bermasalah</option><option>Unggahan gagal</option>
    <option>Kendala lain</option></select></label>` + area('Keterangan','note','required'),'Kirim laporan'),
  resolve: el => modal('Tangani kendala','Catatan akan dikirim ke karyawan melalui notifikasi aplikasi.','resolve',
    area('Catatan penyelesaian','resolution','required'),'Tandai selesai',{meta:'data-id="' + el.dataset.id + '"'}),
  employee: () => modal('Tambah karyawan','Buat akun untuk akses absensi dan laporan kerja.','employee',
    input('Nama lengkap','name','text','','required maxlength="80"')
    + input('Username','username','text','','required minlength="3" maxlength="40" autocapitalize="none"')
    + input('Password awal','password','password','','required minlength="10" maxlength="128" autocomplete="new-password"'),'Buat akun'),
  'archive-employee': el => {
    const employee = person(Number(el.dataset.id));
    if (!employee) return;
    modal('Hapus karyawan',`${escape(employee.name)} (@${escape(employee.username)}) akan kehilangan akses. Sesi absensi yang masih berjalan akan ditandai belum check-out. Riwayat absensi, konten, dan insentif tetap tersedia.`,
      'archive-employee','','Hapus karyawan',{meta:'data-id="' + employee.id + '"',warning:true});
  },
  'toggle-password': el => {
    const field = el.parentElement.querySelector('input');
    const reveal = field.type === 'password';
    field.type = reveal ? 'text' : 'password';
    const label = el.getAttribute('aria-label').replace(/^(Lihat|Sembunyikan)/, reveal ? 'Sembunyikan' : 'Lihat');
    el.setAttribute('aria-label',label);
    el.title = label;
    el.innerHTML = icon(reveal ? 'eye-slash' : 'eye');
  },
  reset: el => modal('Reset password','Buat password baru untuk ' + escape(person(Number(el.dataset.id)).name) + '. Sesi lamanya akan berakhir.','reset',
    input('Password baru','password','password','','required minlength="10" maxlength="128" autocomplete="new-password"'),
    'Simpan password',{meta:'data-id="' + el.dataset.id + '"'}),
  tab: el => { contentTab = el.dataset.tab; selection.clear(); tiktokPreviewId = undefined; render(); },
  'preview-tiktok': el => {
    const id = Number(el.dataset.id);
    if (Number(shell.querySelector('#tiktok-preview')?.dataset.videoId) !== id) {
      tiktokPreviewId = id;
      render();
    }
    const heading = shell.querySelector('#tiktok-preview-title');
    heading?.focus({preventScroll:true});
    heading?.closest('section').scrollIntoView({block:'start'});
  },
  'active-day': async () => { filter.day = data.active?.day ?? data.today; await refresh(); },
  'review-one': el => review([Number(el.dataset.id)]),
  'review-many': () => review([...selection]),
  resubmit: el => {
    const v = data.videos.find(v => v.id === Number(el.dataset.id));
    modal('Kirim ulang video',escape(v.reason || 'Pastikan video sudah diperbaiki sebelum dikirim ulang.'),'resubmit',
      input('Link video','url','url',v.url,'required maxlength="1600"'),'Kirim ulang',{meta:'data-id="' + v.id + '"'});
  },
  payment: el => {
    const id = Number(el.dataset.id);
    const videos = data.bonusVideos.filter(v => v.user_id === id && !v.payment_id);
    const amount = videos.reduce((sum,v) => sum + v.amount, 0);
    if (!videos.length) return;
    modal('Catat pembayaran',escape(videos[0].name) + ' · ' + videos.length + ' video · ' + rupiah(amount) + '. Gunakan setelah pembayaran dilakukan.','payment',
      area('Catatan pembayaran (opsional)','note'),'Tandai sudah dibayar',{meta:'data-id="' + id + '"'});
  },
  'export-attendance': () => exportCsv('attendance'),
  'export-bonus': () => exportCsv('bonus'),
  'add-stock': () => {
    const products = [...new Set(data.stock.map(a => a.product))];
    modal('Tambah stok akun','Satu akun per baris. Pisahkan email, password, 2FA, dan link HTTP dengan ---- (bisa juga tab, |, atau koma). 2FA dan link HTTP boleh dikosongkan.','add-stock',
      `<label>Produk<input name="product" type="text" list="stock-products" maxlength="60" required placeholder="mis. Netflix, Canva Pro"></label>
      <datalist id="stock-products">${products.map(p => `<option value="${escape(p)}"></option>`).join('')}</datalist>
      <label>Jenis akun<select name="type"><option value="private">Private · 1 akun untuk 1 pembeli</option><option value="sharing">Sharing · 1 akun untuk beberapa slot</option></select></label>
      <label data-capacity-field hidden>Jumlah slot per akun sharing<input name="capacity" type="number" min="1" max="100" value="5"></label>
      <label>Daftar akun<textarea name="lines" rows="6" maxlength="100000" required placeholder="email----password----2FA----http://..."></textarea></label>
      ${area('Catatan (opsional)','note')}`,'Tambah akun');
  },
  'send-stock': el => {
    const account = data.stock.find(a => a.id === Number(el.dataset.id));
    if (!account || account.available <= 0) return;
    modal('Tandai terkirim',escape(account.product) + ' · ' + escape(account.email) + '. Satu slot akan pindah ke Sudah Dikirim.','send-stock',
      input('Nama atau catatan pembeli (opsional)','buyer','text','','maxlength="120"'),'Tandai terkirim',{meta:'data-id="' + account.id + '"'});
  },
  'return-stock': el => modal('Kembalikan ke stok','Slot ini akan kembali ke daftar Belum Dikirim dan catatan pembeli dihapus.','return-stock','','Kembalikan',{meta:'data-id="' + el.dataset.id + '"'}),
  'archive-stock': el => {
    const account = data.stock.find(a => a.id === Number(el.dataset.id));
    if (!account) return;
    modal('Hapus akun stok',escape(account.product) + ' · ' + escape(account.email) + ' akan dihapus dari daftar, termasuk riwayat terkirimnya. Catatan pengiriman tetap tersimpan di audit. Tindakan ini tidak bisa dibatalkan dari aplikasi.','archive-stock','','Hapus akun',{meta:'data-id="' + account.id + '"',warning:true});
  },
  'reveal-card': el => {
    const card = el.closest('[data-card]');
    const show = el.getAttribute('aria-pressed') !== 'true';
    card.querySelectorAll('[data-secret]').forEach(span => { span.textContent = show ? span.dataset.value : '••••••••'; });
    el.setAttribute('aria-pressed',String(show));
    el.innerHTML = icon(show ? 'eye-slash' : 'eye') + '<span>' + (show ? 'Sembunyikan' : 'Lihat') + '</span>';
  },
  copy: async el => {
    try {
      await navigator.clipboard.writeText(el.dataset.copy);
      say('Disalin ke clipboard.');
    } catch { say('Tidak bisa menyalin otomatis. Tekan Lihat lalu salin manual.',true); }
  },
  'stock-tab': el => { stockTab = el.dataset.tab; render(); },
  'stock-type': el => { stockType = el.dataset.type; render(); },
};

const forms = {
  login: async fields => startSession((await api('/login',Object.fromEntries(fields))).user),
  setup: async fields => {
    const result = await api('/setup',Object.fromEntries(fields));
    session.needsSetup = false;
    await startSession(result.user);
  },
  range: async fields => {
    const next = { ...filter, from:trim('from',fields), to:trim('to',fields) };
    if (next.from > next.to) throw new Error('Tanggal awal harus sebelum atau sama dengan tanggal akhir.');
    filter = next;
    await refresh();
  },
  checkout: fields => call('/attendance',{action:'out',reason:trim('reason',fields)},'Jam pulang tercatat.'),
  correct: (fields, el) => call('/corrections',{shiftId:el.dataset.id ? Number(el.dataset.id) : null,start:fields.get('start'),end:fields.get('end'),
    breaks:Number(fields.get('breaks')),reason:trim('reason',fields)},'Koreksi diajukan.'),
  'decide-correction': (fields, el) => call('/corrections/' + el.dataset.id + '/decide',
    {status:el.dataset.status,response:trim('response',fields)},'Keputusan koreksi disimpan.'),
  'daily-request': fields => {
    const request = Object.fromEntries(fields);
    if (request.kind === 'target') request.target = Number(request.target);
    if (owner()) request.userId = Number(request.userId);
    return call('/daily-requests',request,owner() ? 'Target harian disimpan.' : 'Pengajuan dikirim.');
  },
  'decide-request': (fields, el) => call('/daily-requests/' + el.dataset.id + '/decide',
    {status:el.dataset.status,response:trim('response',fields)},'Keputusan pengajuan disimpan.'),
  blocker: fields => call('/blockers',Object.fromEntries(fields),'Kendala dilaporkan.'),
  resolve: (fields, el) => call('/blockers/' + el.dataset.id + '/resolve',Object.fromEntries(fields),'Kendala ditangani.'),
  employee: fields => call('/employees',Object.fromEntries(fields),'Akun karyawan dibuat.'),
  'archive-employee': (_, el) => call('/employees/' + el.dataset.id + '/archive',{},'Akun karyawan dihapus dari tim.'),
  reset: (fields, el) => call('/employees/' + el.dataset.id + '/password',Object.fromEntries(fields),'Password karyawan diperbarui.'),
  password: fields => call('/password',Object.fromEntries(fields),'Password diperbarui.'),
  'recover-password': async fields => {
    const { username, code, password, confirm } = Object.fromEntries(fields);
    if (password !== confirm) throw new Error('Ulangi password baru dengan benar.');
    await api('/recover-password',{ username, code, password });
    finishPasswordReset(username.trim());
  },
  'request-email-reset': async fields => {
    await api('/request-email-reset',{email:trim('email',fields)});
    dialog.close();
    say('Jika email terdaftar, tautan reset akan dikirim. Periksa juga folder spam.');
  },
  'recovery-email': async fields => {
    await api('/recovery-email',Object.fromEntries(fields));
    dialog.close();
    say('Tautan verifikasi dikirim. Buka email untuk mengaktifkannya.');
  },
  'verify-recovery-email': async () => {
    await api('/verify-recovery-email',{token:emailLink?.token});
    emailLink = null;
    dialog.close();
    say('Email pemulihan berhasil diaktifkan.');
  },
  'reset-email-password': async fields => {
    const { password, confirm } = Object.fromEntries(fields);
    if (password !== confirm) throw new Error('Ulangi password baru dengan benar.');
    const { username } = await api('/reset-email-password',{token:emailLink?.token,password});
    emailLink = null;
    finishPasswordReset(username);
  },
  'recovery-code': async fields => {
    const { code } = await api('/recovery-code',Object.fromEntries(fields));
    dialog.innerHTML = `<div class="modal-head"><div><h2 id="modal-title">Kode pemulihan owner</h2>
      <p>Simpan sekarang di tempat aman. Kode hanya ditampilkan sekali.</p></div></div>
      <div class="modal-form stack">${input('Kode pemulihan','recovery-result','text',code,'readonly autocomplete="off" spellcheck="false"')}
      <div class="modal-actions">${button('Selesai','','close','primary')}</div></div>`;
    const field = dialog.querySelector('[name="recovery-result"]');
    field.focus();
    field.select();
  },
  review: async (fields, el) => {
    const ids = el.dataset.ids.split(',').map(Number);
    const status = fields.get('status');
    const customBonuses = ids.flatMap(videoId => {
      const amount = trim('bonus-' + videoId,fields);
      const reason = trim('bonus-reason-' + videoId,fields);
      return amount || reason ? [{videoId,amount:Number(amount),reason}] : [];
    });
    await api('/videos/review',{ids,status,reason:trim('reason',fields),customBonuses});
    selection.clear();
    dialog.close();
    await refresh();
    say('Keputusan review disimpan.');
  },
  resubmit: (fields,el) => call('/videos/' + el.dataset.id + '/resubmit',Object.fromEntries(fields),'Video dikirim ulang.'),
  payment: (fields,el) => {
    const id = Number(el.dataset.id);
    const ids = data.bonusVideos.filter(v => v.user_id === id && !v.payment_id).map(v => v.id);
    return call('/payments',{userId:id,from:data.from,to:data.to,videoIds:ids,note:trim('note',fields)},'Pembayaran dicatat.');
  },
  'payroll-schedule': fields => call('/payroll/schedule',{userId:Number(fields.get('userId')),
    week:trim('week',fields),weekday:Number(fields.get('weekday'))},'Jadwal libur disimpan.'),
  settings: fields => call('/settings',{name:trim('name',fields),minutes:Number(fields.get('minutes')),target:Number(fields.get('target')),
    rate:Number(fields.get('rate')),days:fields.getAll('days').map(Number),cutoff:trim('cutoff',fields)},'Pengaturan disimpan.'),
  'submit-links': async fields => {
    const shift = submissionShift(data);
    const result = await api('/videos',{links:fields.get('links'),shiftId:shift?.id});
    filter.day = shift?.day ?? data.today;
    contentTab = 'day';
    await refresh();
    if (result.errors.length) {
      const original = String(fields.get('links')).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const textarea = document.querySelector('#links');
      if (textarea) textarea.value = result.errors.map(e => original[e.line - 1]).join('\n');
      const descriptions = result.errors.slice(0, 8).map(e => 'Baris ' + e.line + ': ' + e.message);
      if (result.errors.length > 8) descriptions.push('+' + (result.errors.length - 8) + ' baris lain');
      say(result.inserted + ' link terkirim. ' + descriptions.join(' '),true);
    } else {
      say(result.inserted + ' link video dikirim.');
    }
  },
  'add-stock': async fields => {
    const result = await api('/stock',{ product:trim('product',fields), type:fields.get('type'),
      capacity:Number(fields.get('capacity')) || 1, lines:fields.get('lines'), note:trim('note',fields) });
    if (dialog.open) dialog.close();
    stockTab = 'available';
    await refresh();
    if (result.errors.length) {
      const descriptions = result.errors.slice(0,8).map(e => 'Baris ' + e.line + ': ' + e.message);
      if (result.errors.length > 8) descriptions.push('+' + (result.errors.length - 8) + ' baris lain');
      say(result.inserted + ' akun ditambahkan. ' + descriptions.join(' '),true);
    } else say(result.inserted + ' akun ditambahkan ke stok.');
  },
  'send-stock': (fields,el) => call('/stock/' + el.dataset.id + '/send',{ buyer:trim('buyer',fields) },'Slot ditandai terkirim.'),
  'return-stock': (_,el) => call('/stock/slots/' + el.dataset.id + '/return',{},'Slot dikembalikan ke stok.'),
  'archive-stock': (_,el) => call('/stock/' + el.dataset.id + '/archive',{},'Akun stok dihapus.'),
};

document.addEventListener('click', event => {
  const el = event.target.closest('[data-act]');
  if (el) {
    const fn = actions[el.dataset.act];
    if (!fn || el.disabled) return;
    if (el.tagName !== 'A') event.preventDefault();
    Promise.resolve().then(() => fn(el)).catch(error => say(error.message,true));
  } else if (drawer && event.target.closest('.sidebar nav a')) {
    drawer = false;
    render();
  } else if (inbox && !event.target.closest('.top-right')) {
    inbox = false;
    document.querySelector('.inbox')?.remove();
    document.querySelector('.bell')?.setAttribute('aria-expanded','false');
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  const fn = forms[form.dataset.form];
  if (!fn) return;
  event.preventDefault();
  if (activeSubmit) return;
  const fields = new FormData(form);
  const error = form.querySelector('.form-error');
  const submit = form.querySelector('button[type=submit]');
  if (error) error.hidden = true;
  if (submit) submit.disabled = true;
  activeSubmit = form;
  try {
    await fn(fields,form);
  } catch (failure) {
    if (error) {
      error.textContent = failure.message;
      error.hidden = false;
    } else say(failure.message,true);
  } finally {
    activeSubmit = null;
    if (submit) submit.disabled = false;
  }
});

document.addEventListener('change', event => {
  const el = event.target;
  if (el.matches('[data-form="review"] select[name="status"]')) {
    const incentives = el.form.querySelector('[data-review-incentives]');
    incentives.hidden = incentives.disabled = el.value !== 'approved';
  } else if (el.matches('[data-form="add-stock"] select[name="type"]')) {
    const field = el.form.querySelector('[data-capacity-field]');
    if (field) field.hidden = el.value !== 'sharing';
  } else if (el.matches('[data-stock-product]')) {
    stockProduct = el.value;
    render();
  } else if (el.matches('[data-day]') && el.value) {
    filter.day = el.value;
    selection.clear();
    refresh().catch(error => say(error.message,true));
  } else if (el.matches('[data-salary-month]')) {
    salaryMonth = el.value;
    refresh().catch(error => say(error.message,true));
  } else if (el.matches('[data-select]')) {
    const id = Number(el.dataset.select);
    if (el.checked && selection.size >= 200) {
      el.checked = false;
      say('Pilih maksimal 200 video sekali review.',true);
      return;
    }
    if (el.checked) selection.add(id);
    else selection.delete(id);
    render();
    document.querySelector('[data-select="' + id + '"]')?.focus({preventScroll:true});
  } else if (el.matches('[data-select-all]')) {
    selection = el.checked ? new Set(data.videos.filter(v => v.status === 'pending').slice(0,200).map(v => v.id)) : new Set();
    render();
    document.querySelector('[data-select-all]')?.focus({preventScroll:true});
  }
});

window.addEventListener('hashchange', () => {
  if (readEmailLink()) {
    if (session) openEmailLink();
    return;
  }
  if (!session?.user) return;
  inbox = false;
  drawer = false;
  selection.clear();
  contentTab = '';
  stockTab = 'available';
  stockProduct = '';
  stockType = '';
  tiktokPreviewId = undefined;
  render();
  window.scrollTo(0,0);
  refresh().catch(error => say(error.message,true));
});

setInterval(() => {
  if (!data || !session?.user || owner() || route() !== 'hari-ini') return;
  const label = document.querySelector('#live-timer');
  const shift = data.active ?? data.attendance.find(a => a.day === data.today);
  if (label && shift) {
    label.textContent = timer(worked(shift,Date.now()+clockDelta));
    if (shift.pause_at && !shift.detached_at && !shift.end_at) {
      const breakLabel = document.querySelector('#live-break');
      if (breakLabel) breakLabel.textContent = duration(shift.break_ms + Math.max(0,Date.now()+clockDelta-shift.pause_at));
    }
  }
},1000);

setInterval(() => {
  if (!session?.user || document.hidden || dialog.open || activeSubmit || inbox || drawer) return;
  const active = document.activeElement;
  if (active?.closest('form') || active?.matches('input,textarea,select,iframe') || document.querySelector('#links')?.value) return;
  if (owner() && route() === 'pengaturan') return;
  if (route() === 'stok') return;
  const hasPreview = Boolean(shell.querySelector('#tiktok-preview'));
  if (hasPreview && tiktokPlaying) return;
  refresh(true,hasPreview).catch(error => say(error.message,true));
},30_000);

async function boot() {
  readEmailLink();
  session = await api('/session');
  if ('serviceWorker' in navigator) worker = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
  if (worker) worker.catch(() => {});
  const demo = new URLSearchParams(location.search).get('demo');
  if (session.demo && ['owner','employee'].includes(demo)) {
    history.replaceState(null,'',location.pathname + location.hash);
    await startSession((await api('/demo',{role:demo})).user, !location.hash);
  } else if (session.user) {
    await refresh();
  } else render();
  openEmailLink();
}

boot().catch(error => { shell.innerHTML = `<div class="loading" role="alert">${escape(error.message)}</div>`; });
