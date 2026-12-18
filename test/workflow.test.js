import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { postgresDatabase } from '../src/database.js';
import { createApp } from '../src/server.js';
import { openStore, initializeStore, setSetting, getSetting } from '../src/store.js';
import { minute, workday, timestamp, videoLink } from '../src/domain.js';
import {
  attendanceAction, requestCorrection, decideCorrection, addBlocker, resolveBlocker,
  submitLinks, resubmit, reviewVideos, recordPayment, appState,
  addDailyRequest, decideDailyRequest,
} from '../src/operations.js';
import { deliverPush, scheduleReminders, validSubscription } from '../src/reminders.js';
import { attendanceEntries, attendanceView, dailyPlan, dailyRequestsView } from '../public/views.js';
import vercelHandler from '../api/index.js';

const employee = { id: 2, name: 'Nadia', username: 'nadia', role: 'employee', joined_day: '2026-12-01' };
const owner = { id: 1, name: 'Raka', username: 'raka', role: 'owner', joined_day: '2026-12-01' };
const day = '2026-12-16';
const start = timestamp(day, '10:00');

const migrationDir = new URL('../supabase/migrations/', import.meta.url);
const migrations = await Promise.all((await readdir(migrationDir)).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFile(new URL(name, migrationDir), 'utf8')));
const backends = [
  ['SQLite', async () => openStore(':memory:')],
  ['PostgreSQL', async () => {
    const pg = new PGlite({ parsers: { 1082: value => value, 20: Number } });
    for (const migration of migrations) await pg.exec(migration);
    let tail = Promise.resolve();
    return postgresDatabase({
      async connect() {
        const previous = tail;
        let release;
        tail = new Promise(resolve => { release = resolve; });
        await previous;
        return { query: (sql, args) => pg.query(sql, args), release };
      },
      end: () => pg.close(),
    });
  }],
];

async function fixture(t, open) {
  const db = await open();
  t.after(() => db.close());
  await initializeStore(db);
  for (const user of [owner,employee]) {
    await db.run('INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,?,?)',
      user.name,user.username,'',user.role,user.joined_day);
  }
  return db;
}

for (const [name, open] of backends) {
  test(`counts only effective work, keeps the actual checkout, and audits approved corrections (${name})`, async t => {
    const db = await fixture(t, open);
    const { id } = await attendanceAction(db,employee,{action:'in'},start);
    await attendanceAction(db,employee,{action:'pause'},start + 3 * 60 * minute);
    await attendanceAction(db,employee,{action:'resume'},start + 4 * 60 * minute);
    await assert.rejects(() => attendanceAction(db,employee,{action:'out'},start + 8.5 * 60 * minute),/Tuliskan alasan/);
    const end = start + 9 * 60 * minute;
    await attendanceAction(db,employee,{action:'out'},end);
    assert.deepEqual({ ...(await db.get('SELECT end_at,break_ms FROM shifts WHERE id=?', id)) },{end_at:end,break_ms:60*minute});
    const { id: correction } = await requestCorrection(db,employee,{
      shiftId:id,start:day + 'T10:00',end:day + 'T19:10',breaks:60,reason:'Menyelesaikan revisi',
    },end + 15 * minute);
    await decideCorrection(db,owner,correction,{status:'approved'},end + 20 * minute);
    const event = await db.get("SELECT detail FROM audit WHERE action='correction_approved'");
    assert.equal(JSON.parse(event.detail).previous.end_at,end);
    assert.equal((await db.get('SELECT end_at FROM shifts WHERE id=?', id)).end_at,end+10*minute);
  });

  test(`records a missed check-in only after review and accepts work across midnight (${name})`, async t => {
    const db = await fixture(t, open);
    const night = day + 'T23:00';
    const morning = '2026-12-17T08:00';
    const now = timestamp('2026-12-17','09:00');
    const { id } = await requestCorrection(db,employee,{start:night,end:morning,breaks:60,reason:'Lupa check-in'},now);
    const shift = await db.get('SELECT * FROM shifts');
    assert.equal(shift.day,day);
    assert.equal(shift.provisional,1);
    assert.equal(shift.end_at,null);
    await assert.rejects(() => submitLinks(db,employee,{shiftId:shift.id,links:'https://example.com/video'},now),/absensi yang sudah tercatat/);
    await decideCorrection(db,owner,id,{status:'approved'},now);
    assert.equal((await db.get('SELECT provisional FROM shifts')).provisional,0);
    const submitted = await submitLinks(db,employee,{shiftId:shift.id,links:'https://example.com/video'},now);
    assert.equal(submitted.inserted,1);
    assert.equal(workday(timestamp('2026-12-17')), '2026-12-17');
    await assert.rejects(() => requestCorrection(db,employee,{
      start:'2026-12-17T06:00',end:'2026-12-17T09:00',breaks:0,reason:'Tumpang tindih',
    },now),/bertumpang tindih/);
  });

  test(`deduplicates links and snapshots bonuses, revisions, and payments (${name})`, async t => {
    const db = await fixture(t, open);
    await attendanceAction(db,employee,{action:'in'},start);
    const base = Array.from({length:24},(_,i) => 'https://www.tiktok.com/@akun/video/' + (12340+i));
    const result = await submitLinks(db,employee,{links:[...base,base[0]+'?utm_source=x','javascript:alert(1)'].join('\n')},start+minute);
    assert.equal(result.inserted,24);
    assert.equal(result.errors.length,2);
    assert.equal(videoLink('https://www.youtube.com/watch?v=AbC123deFX9').key,videoLink('https://youtu.be/AbC123deFX9?utm_source=x').key);
    const ids = (await db.all("SELECT id FROM videos ORDER BY id")).map(v => v.id);
    await setSetting(db,'business',{...await getSetting(db,'business'),rate:700,target:10});
    await reviewVideos(db,owner,{ids:ids.slice(0,23).reverse(),status:'approved'},start+2*minute);
    await reviewVideos(db,owner,{ids:[ids.at(-1)],status:'revision',reason:'Sesuaikan brief'},start+2*minute);
    const firstBatch = ids.slice(20,23);
    assert.equal((await db.get('SELECT SUM(amount) AS total FROM videos')).total,1500);
    const payment = await recordPayment(db,owner,{userId:employee.id,from:day,to:day,videoIds:firstBatch},start+3*minute);
    assert.equal(payment.amount,1500);
    await assert.rejects(() => recordPayment(db,owner,{userId:employee.id,from:day,to:day,videoIds:firstBatch},start+3*minute),/Daftar insentif sudah berubah/);
    await resubmit(db,employee,ids.at(-1),{url:base.at(-1)},start+4*minute);
    await reviewVideos(db,owner,{ids:[ids.at(-1)],status:'approved'},start+5*minute);
    const state = await appState(db,employee,new URLSearchParams({day,from:day,to:day}),start+5*minute);
    assert.equal(state.totals[0].amount,2000);
    assert.equal(state.totals[0].paid,1500);
    assert.equal(state.payments[0].count,3);
  });

  test(`suppresses reminders during open blockers, queues push, and deduplicates events (${name})`, async t => {
    const db = await fixture(t, open);
    const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
    const subscription = {endpoint,keys:{p256dh:'a'.repeat(87),auth:'a'.repeat(22)}};
    assert.equal(validSubscription(subscription),true);
    assert.equal(validSubscription({...subscription,endpoint:'https://fcm.googleapis.com.example.net/a'}),false);
    await db.run('INSERT INTO subscriptions(user_id,endpoint,subscription) VALUES(?,?,?)', employee.id,endpoint,JSON.stringify(subscription));
    await attendanceAction(db,employee,{action:'in'},start);
    const {id} = await addBlocker(db,employee,{kind:'Unggahan gagal',note:'Akun sedang bermasalah'},start+minute);
    await scheduleReminders(db,start+4*60*minute);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'shift:%:progress'")).n,0);
    await resolveBlocker(db,owner,id,{resolution:'Akses sudah diperbaiki'},start+4*60*minute);
    await scheduleReminders(db,start+5*60*minute);
    await scheduleReminders(db,start+5*60*minute+30_000);
    await scheduleReminders(db,start+8*60*minute);
    await scheduleReminders(db,start+9*60*minute);
    const events = (await db.all(`
      SELECT event_key FROM notifications n JOIN push_queue q ON n.id=q.notification_id
      WHERE event_key LIKE 'shift:%' ORDER BY n.id
    `)).map(row => row.event_key.split(':').at(-1));
    assert.deepEqual(events,['progress','checkout','missing']);
    const queued = (await db.get('SELECT COUNT(*) AS count FROM push_queue')).count;
    await db.run('UPDATE push_queue SET next_attempt=?', Date.now() - 1);
    const delivered = [];
    const send = async (_subscription, payload) => { delivered.push(JSON.parse(payload).id); };
    await Promise.all([deliverPush(db, send), deliverPush(db, send)]);
    assert.equal(delivered.length, queued);
    assert.equal(new Set(delivered).size, queued);
    assert.equal((await db.get('SELECT COUNT(*) AS count FROM push_queue')).count, 0);
  });

  test(`applies approved leave and daily targets while keeping the session bonus quota (${name})`, async t => {
    const db = await fixture(t, open);
    const nextDay = '2026-12-17';
    const params = new URLSearchParams({day,from:day,to:nextDay});
    const state = async (user = employee, time = start) => appState(db,user,params,time);
    const plan = data => dailyPlan(data,employee.id,day,data.attendance[0]);
    await setSetting(db,'business',{...await getSetting(db,'business'),cutoff:'11:00'});
    await attendanceAction(db,employee,{action:'in'},start);

    const proposed = {day,kind:'target',target:0,reason:'Bahan belum tersedia <uji>'};
    await assert.rejects(() => addDailyRequest(db,employee,{...proposed,target:-1},start),/bilangan bulat/);
    const { id: targetId } = await addDailyRequest(db,employee,proposed,start);
    await assert.rejects(() => addDailyRequest(db,employee,proposed,start),/Sudah ada pengajuan/);
    assert.equal(plan(await state()).target,20);
    await decideDailyRequest(db,owner,targetId,{status:'approved',response:'Produksi ditunda'},start);
    await assert.rejects(() => decideDailyRequest(db,owner,targetId,{status:'approved'},start),/sudah ditangani/);
    assert.equal(plan(await state()).target,0);
    await scheduleReminders(db,start+4*60*minute);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'shift:%:progress'")).n,0);

    const early = {day,kind:'early_leave',reason:'Janji dokter'};
    const denied = await addDailyRequest(db,employee,early,start);
    const checkout = () => attendanceAction(db,employee,{action:'out'},start+5*60*minute);
    await assert.rejects(checkout,/Tuliskan alasan/);
    await assert.rejects(() => decideDailyRequest(db,owner,denied.id,{status:'rejected'},start),/Isi alasan/);
    await decideDailyRequest(db,owner,denied.id,{status:'rejected',response:'Pilih jadwal baru'},start);
    await assert.rejects(checkout,/Tuliskan alasan/);
    const allowed = await addDailyRequest(db,employee,early,start+minute);
    await decideDailyRequest(db,owner,allowed.id,{status:'approved'},start+minute);
    await checkout();
    assert.equal(plan(await state()).status,'early_leave');

    const links = Array.from({length:21},(_,i) => 'https://www.tiktok.com/@akun/video/' + (432100+i));
    const result = await submitLinks(db,employee,{shiftId:(await state()).attendance[0].id,links:links.join('\n')},start+6*60*minute);
    assert.equal(result.inserted,21);
    const ids = (await db.all('SELECT id FROM videos ORDER BY id')).map(v => v.id);
    await reviewVideos(db,owner,{ids,status:'approved'},start+6*60*minute);
    const employeeState = await state(employee,start+6*60*minute);
    assert.equal(employeeState.attendance[0].target,20);
    assert.equal(employeeState.bonusVideos.length,1);
    assert.equal(employeeState.bonusVideos[0].amount,500);
    assert.match(attendanceView(employeeState,false,employee),/Bahan belum tersedia &lt;uji&gt;/);
    assert.match(attendanceView(await state(owner),true,owner),/Produksi ditunda/);
    assert.match(dailyRequestsView(employeeState,false),/Pilih jadwal baru/);

    await addDailyRequest(db,owner,{...proposed,userId:employee.id,target:12,reason:'Bahan sudah tersedia'},start+7*60*minute);
    assert.equal(plan(await state()).target,12);
    const permission = await addDailyRequest(db,employee,{day:nextDay,kind:'leave',reason:'Urusan keluarga'},start);
    await decideDailyRequest(db,owner,permission.id,{status:'approved'},start);
    await scheduleReminders(db,timestamp(nextDay,'11:00'));
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'checkin:%'")).n,0);
    const later = await state(employee,timestamp(nextDay,'11:00'));
    assert.equal(dailyPlan(later,employee.id,nextDay,null).status,'leave');
    assert.equal(attendanceEntries(later,false,employee).find(row => row.day === nextDay).shift,null);
    assert.match(attendanceView(later,false,employee),/Urusan keluarga/);
  });

  test(`protects owner actions, blocks cross-origin posts, and scopes employee records (${name})`, async t => {
    const db = await open();
    const {server} = await createApp({db,runJobs:false});
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await db.close();
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (path, data, cookie, origin = base) => fetch(base + '/api' + path, {
      method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(cookie ? {Cookie:cookie} : {})},
      body:JSON.stringify(data),
    });
    const cookieOf = r => r.headers.get('set-cookie').split(';')[0];
    const setup = await post('/setup',{name:'Owner Uji',username:'owner',password:'Testing123456',business:'Tim Uji'});
    assert.equal(setup.status,201);
    const ownerCookie = cookieOf(setup);
    assert.equal((await post('/employees',{name:'Nadia Uji',username:'nadia',password:'Testing123456'},ownerCookie)).status,201);
    assert.equal((await post('/employees',{name:'Dimas Uji',username:'dimas',password:'Testing123456'},ownerCookie)).status,201);
    const nadia = cookieOf(await post('/login',{username:'nadia',password:'Testing123456'}));
    const dimas = cookieOf(await post('/login',{username:'dimas',password:'Testing123456'}));
    assert.equal((await post('/attendance',{action:'in'},nadia,'https://wrong.example')).status,403);
    const checkIn = await post('/attendance',{action:'in'},nadia);
    assert.equal(checkIn.status,200);
    const {id} = await checkIn.json();
    assert.equal((await post('/videos',{shiftId:id,links:'https://example.com/video'},dimas)).status,400);
    assert.equal((await post('/videos/review',{ids:[1],status:'approved'},nadia)).status,403);
    const requested = await post('/daily-requests',{day:workday(),kind:'target',target:12,reason:'Bahan terbatas'},nadia);
    assert.equal(requested.status,200);
    const decision = '/daily-requests/' + (await requested.json()).id + '/decide';
    assert.equal((await post(decision,{status:'approved'},nadia)).status,403);
    const ownState = await fetch(base + '/api/state',{headers:{Cookie:dimas}});
    const unrelated = await ownState.json();
    assert.deepEqual(unrelated.attendance,[]);
    assert.deepEqual(unrelated.dailyRequests,[]);
    assert.equal((await post(decision,{status:'approved',response:'Disetujui'},ownerCookie)).status,200);
    const nadiaState = await fetch(base + '/api/state',{headers:{Cookie:nadia}});
    assert.equal((await nadiaState.json()).dailyRequests[0].status,'approved');

    const issue = (cookie, current = 'Testing123456') => post('/recovery-code',{current},cookie);
    const recover = (code, username = 'owner', origin = base) =>
      post('/recover-password',{username,code,password:'NewTesting654321'},null,origin);
    assert.equal((await issue(nadia)).status,403);
    assert.equal((await issue(ownerCookie,'wrong')).status,403);
    const first = await issue(ownerCookie);
    assert.equal(first.status,200);
    const {code: stale} = await first.json();
    const {code} = await (await issue(ownerCookie)).json();
    assert.equal((await recover(stale)).status,403);
    assert.equal((await recover(code,'nadia')).status,403);
    assert.equal((await recover(code,'owner','https://wrong.example')).status,403);
    const recovery = await getSetting(db,'owner_password_recovery');
    assert.notEqual(recovery.digest,code);
    await setSetting(db,'owner_password_recovery',{...recovery,expires:Date.now()-1});
    assert.equal((await recover(code)).status,403);
    await setSetting(db,'owner_password_recovery',recovery);
    const responses = await Promise.all([recover(code),recover(code)]);
    assert.deepEqual(responses.map(r => r.status).sort(),[200,403]);
    assert.equal(await getSetting(db,'owner_password_recovery'),null);
    assert.equal(responses.find(r => r.ok).headers.get('set-cookie'),null);
    assert.equal((await fetch(base + '/api/state',{headers:{Cookie:ownerCookie}})).status,401);
    assert.equal((await post('/login',{username:'owner',password:'Testing123456'})).status,401);
    assert.equal((await post('/login',{username:'owner',password:'NewTesting654321'})).status,200);
  });
}

test('the Vercel export responds with a setup error when DATABASE_URL is absent', async t => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  const server = createServer(vercelHandler);
  t.after(async () => {
    if (previous !== undefined) process.env.DATABASE_URL = previous;
    await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const result = await fetch('http://127.0.0.1:' + server.address().port + '/api/session');
  assert.equal(result.status, 503);
  assert.match((await result.json()).error, /Database online belum siap/);
});

test('the hosted API handles Vercel rewrites, trusted origins, and secured cron requests', async t => {
  const db = await backends[1][1]();
  const cronSecret = 'cron-secret-untuk-pengujian';
  const { server } = await createApp({
    db, hosted: true, runJobs: false, origin: 'https://tim.example', setupToken: 'setup-kode-pengujian', cronSecret,
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (endpoint, options = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(base + '/api/index?__route=' + encodeURIComponent(endpoint), {
      ...options, headers: { Host: 'tim.example', ...options.headers },
    }, async response => {
      try {
        response.setEncoding('utf8');
        let raw = '';
        for await (const part of response) raw += part;
        resolve({ status: response.statusCode, headers: new Headers(response.headers), payload: JSON.parse(raw) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(options.body);
  });
  assert.equal((await request('session', { headers: { Host: 'salah.example' } })).status, 403);
  assert.equal((await request('cron/reminders')).status, 401);
  assert.equal((await request('cron/reminders', { headers: { Authorization: 'Bearer ' + cronSecret } })).status, 200);
  const setup = { name: 'Owner Uji', username: 'owner', password: 'Testing123456', business: 'Tim Uji' };
  const configure = (token, origin = 'https://tim.example') => request('setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ ...setup, token }),
  });
  assert.equal((await configure('keliru')).status, 403);
  assert.equal((await configure('setup-kode-pengujian', 'https://salah.example')).status, 403);
  const account = await configure('setup-kode-pengujian');
  assert.equal(account.status, 201, account.payload.error);
  const cookie = account.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly.*Secure/);
  const session = await request('session', { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(session.payload.user.role, 'owner');
  assert.equal((await configure('setup-kode-pengujian')).status, 409);
});
