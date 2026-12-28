import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import { postgresDatabase } from '../src/database.js';
import { createApp } from '../src/server.js';
import { openStore, initializeStore, setSetting, getSetting } from '../src/store.js';
import { elapsed, minute, workday, timestamp, videoLink } from '../src/domain.js';
import { addDays, mondayOf } from '../src/payroll.js';
import {
  attendanceAction, requestCorrection, decideCorrection, addBlocker, resolveBlocker,
  submitLinks, resubmit, reviewVideos, recordPayment, appState,
  addDailyRequest, decideDailyRequest,
  addStock, sendStockSlot, returnStockSlot, archiveStockAccount,
  savePayrollSchedule, archiveEmployee,
} from '../src/operations.js';
import { deliverPush, scheduleReminders, validSubscription } from '../src/reminders.js';
import { gmailRecoveryMailer } from '../src/recovery-email.js';
import { attendanceEntries, attendanceView, contentView, dailyPlan, dailyRequestsView, employeeHome, incentiveView, payrollView, stockView } from '../public/views.js';
import { resolveTikTokVideoId } from '../src/tiktok-preview.js';
import vercelHandler from '../api/index.js';

const employee = { id: 2, name: 'Nadia', username: 'nadia', role: 'employee', joined_day: '2026-12-01' };
const owner = { id: 1, name: 'Raka', username: 'raka', role: 'owner', joined_day: '2026-12-01' };
const day = '2026-12-16';
const start = timestamp(day, '10:00');

test('resolves TikTok short links through supported HTTPS redirects only', async () => {
  const id = '6718335390845095173';
  const longLink = 'https://www.tiktok.com/@demo/video/' + id + '?utm_source=share';
  const shortLink = 'https://vt.tiktok.com/Demo123/';
  const calls = [];
  const request = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect,'manual');
    return new Response(null,{status:302,headers:{location:calls.length === 1 ? 'https://www.tiktok.com/t/Next123/' : longLink}});
  };
  assert.equal(await resolveTikTokVideoId(longLink,request),id);
  assert.deepEqual(calls,[]);
  assert.equal(await resolveTikTokVideoId(shortLink + '?utm_source=share',request),id);
  assert.deepEqual(calls,[shortLink,'https://www.tiktok.com/t/Next123/']);

  for (const target of ['https://tiktok.com.example.org/t/Demo123/', 'http://vt.tiktok.com/Next123/', 'https://www.tiktok.com/login']) {
    const seen = [];
    assert.equal(await resolveTikTokVideoId(shortLink,async url => {
      seen.push(url);
      return new Response(null,{status:301,headers:{location:target}});
    }),null);
    assert.deepEqual(seen,[shortLink]);
  }
  assert.equal(await resolveTikTokVideoId(shortLink,async () => new Response(null,{status:302,headers:{location:shortLink}})),null);
});

const migrationDir = new URL('../supabase/migrations/', import.meta.url);
const migrations = await Promise.all((await readdir(migrationDir)).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFile(new URL(name, migrationDir), 'utf8')));

test('allows the hosted payroll role to save schedules with RLS enforced', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE ROLE ruang_kerja_app;
    CREATE ROLE ruang_kerja_runtime IN ROLE ruang_kerja_app;
    CREATE ROLE anonymous_client;
  `);
  for (const migration of migrations) await pg.exec(migration);
  await pg.exec(`
    GRANT USAGE ON SCHEMA ruang_kerja TO ruang_kerja_app;
    INSERT INTO ruang_kerja.users(id,name,username,password,role,joined_day)
      VALUES(2,'Nadia','nadia','','employee','2026-12-01');
    SET ROLE ruang_kerja_runtime;
    INSERT INTO ruang_kerja.payroll_schedules(user_id,week_start,weekday) VALUES(2,'2026-12-07',2);
    UPDATE ruang_kerja.payroll_schedules SET weekday=7 WHERE user_id=2;
  `);
  const { rows } = await pg.query('SELECT weekday FROM ruang_kerja.payroll_schedules WHERE user_id=2');
  assert.deepEqual(rows,[{ weekday:7 }]);
  await assert.rejects(() => pg.query('DELETE FROM ruang_kerja.payroll_schedules WHERE user_id=2'),{code:'42501'});
  await pg.exec('SET ROLE anonymous_client');
  await assert.rejects(() => pg.query('SELECT weekday FROM ruang_kerja.payroll_schedules'),{code:'42501'});
});

test('widens the existing SQLite payroll schedule constraint without losing saved days', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ruang-kerja-rest-'));
  const file = join(dir, 'legacy.sqlite');
  t.after(() => rm(dir,{recursive:true,force:true}));
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, archived_day TEXT);
      INSERT INTO users(id) VALUES (2);
      CREATE TABLE payroll_schedules (
        user_id INTEGER NOT NULL REFERENCES users(id),
        week_start TEXT NOT NULL CHECK (strftime('%w',week_start)='1'),
        weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 5),
        PRIMARY KEY (user_id,week_start)
      );
      INSERT INTO payroll_schedules VALUES (2,'2026-12-07',2);
    `);
  } finally {
    legacy.close();
  }

  for (let pass = 0; pass < 2; pass++) {
    const db = openStore(file);
    try {
      assert.equal((await db.get("SELECT weekday FROM payroll_schedules WHERE week_start='2026-12-07'")).weekday,2);
      if (pass === 0) await db.run("INSERT INTO payroll_schedules VALUES (2,'2026-12-14',7)");
      assert.equal((await db.get("SELECT weekday FROM payroll_schedules WHERE week_start='2026-12-14'")).weekday,7);
    } finally {
      await db.close();
    }
  }
});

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
  test(`uses scheduled days and completed effective hours for monthly salary estimates (${name})`, async t => {
    const db = await fixture(t, open);
    const monday = '2026-12-07';
    const tuesday = '2026-12-08';
    const wednesday = '2026-12-09';
    const saturday = '2026-12-12';
    const hour = 60 * minute;
    await db.run("INSERT INTO users(name,username,password,role,joined_day) VALUES('Rini','rini','','employee',?)", monday);
    await setSetting(db,'business',{...await getSetting(db,'business'),minutes:360,cutoff:'09:00'});
    await assert.rejects(() => savePayrollSchedule(db,employee,{week:monday,weekday:8},timestamp(monday)),/Senin–Minggu/);
    await savePayrollSchedule(db,employee,{userId:3,week:monday,weekday:2},timestamp(monday));
    await assert.rejects(() => attendanceAction(db,employee,{action:'in'},timestamp(tuesday,'10:00')),/libur mingguan/);
    await scheduleReminders(db,timestamp(tuesday,'10:00'));
    await scheduleReminders(db,timestamp(saturday,'10:00'));
    assert.deepEqual((await db.all("SELECT user_id,event_key FROM notifications WHERE event_key LIKE 'checkin:%' ORDER BY event_key"))
      .map(row => [row.user_id,row.event_key]),[[3,'checkin:' + tuesday + ':3'],[2,'checkin:' + saturday + ':2']]);
    await assert.rejects(() => savePayrollSchedule(db,employee,{week:monday,weekday:3},timestamp(wednesday)),/sudah lewat/);
    await savePayrollSchedule(db,owner,{userId:2,week:'2026-12-14',weekday:4},timestamp(saturday));

    const began = timestamp(monday,'10:00');
    const { id } = await attendanceAction(db,employee,{action:'in'},began);
    assert.equal((await db.get('SELECT minutes FROM shifts WHERE id=?',id)).minutes,480);
    await attendanceAction(db,employee,{action:'out'},began + 10 * hour);

    const short = timestamp(wednesday,'11:00');
    const { id: shortId } = await attendanceAction(db,employee,{action:'in'},short);
    await attendanceAction(db,employee,{action:'out',reason:'Pulang lebih awal'},short + 4 * hour);
    await attendanceAction(db,employee,{action:'in'},timestamp(saturday,'16:00'));
    const now = timestamp(saturday,'20:00');
    const params = new URLSearchParams({ salaryMonth:'2026-12',day:tuesday });
    const readEmployee = () => appState(db,employee,params,now);
    const state = await readEmployee();
    const [entry] = state.payroll.employees;
    assert.equal(state.payroll.employees.length,1);
    assert.equal(dailyPlan(state,employee.id,tuesday).status,'rest');
    assert.deepEqual(entry.daysOff,[tuesday,'2026-12-17']);
    assert.equal(entry.estimate.plannedMs,208 * hour);
    assert.equal(entry.estimate.creditedMs,12 * hour);
    assert.equal(entry.estimate.amount,46154);
    assert.equal(entry.estimate.days.find(row => row.day === monday).actualMs,10 * hour);
    assert.match(payrollView(state,false),/Rp46\.154/);
    assert.match(payrollView(state,false),/Rp3\.846,15\/jam/);
    const team = await appState(db,owner,params,now);
    assert.equal(team.payroll.employees.find(entry => entry.id === 3).estimate,null);

    const { id: correction } = await requestCorrection(db,employee,{
      shiftId:shortId,start:wednesday + 'T11:00',end:wednesday + 'T17:00',reason:'Perbaiki checkout',
    },now);
    assert.equal((await readEmployee()).payroll.employees[0].estimate.creditedMs,12 * hour);
    await decideCorrection(db,owner,correction,{status:'approved'},now);
    assert.equal((await readEmployee()).payroll.employees[0].estimate.creditedMs,14 * hour);

    await db.run("INSERT INTO users(name,username,password,role,joined_day) VALUES('Bayu','bayu','','employee',?)", monday);
    await db.run("INSERT INTO users(name,username,password,role,joined_day) VALUES('Dewi','dewi','','employee',?)", monday);
    await savePayrollSchedule(db,owner,{userId:4,week:monday,weekday:2},timestamp(monday));
    await archiveEmployee(db,owner,employee.id,now);
    await archiveEmployee(db,owner,3,now);
    await archiveEmployee(db,owner,4,now);
    const recap = payrollView(await appState(db,owner,params,now),true).split('<h2>Rekap gaji</h2>')[1];
    assert.match(recap,/<strong>Nadia<\/strong>/);
    assert.match(recap,/<strong>Dewi<\/strong>/);
    assert.doesNotMatch(recap,/<strong>(Rini|Bayu)<\/strong>/);
  });

  test(`allows a single Saturday or Sunday rest day and excludes it from counted hours (${name})`, async t => {
    const db = await fixture(t, open);
    const monday = '2026-12-07';
    const saturday = '2026-12-12';
    const sunday = '2026-12-13';
    const nextMonday = '2026-12-14';
    const nextSaturday = '2026-12-19';
    const hour = 60 * minute;
    await savePayrollSchedule(db,employee,{week:monday,weekday:6},timestamp(monday));
    await savePayrollSchedule(db,employee,{week:monday,weekday:7},timestamp(monday,'11:00'));
    assert.deepEqual((await db.all('SELECT weekday FROM payroll_schedules')).map(row => row.weekday),[7]);
    await assert.rejects(() => attendanceAction(db,employee,{action:'in'},timestamp(sunday,'10:00')),/libur mingguan/);
    const began = timestamp(saturday,'10:00');
    await attendanceAction(db,employee,{action:'in'},began);
    await attendanceAction(db,employee,{action:'out'},began + 8 * hour);
    await savePayrollSchedule(db,employee,{week:nextMonday,weekday:6},timestamp(sunday));
    await assert.rejects(() => attendanceAction(db,employee,{action:'in'},timestamp(nextSaturday,'10:00')),/libur mingguan/);

    const state = await appState(db,employee,new URLSearchParams({day:sunday,salaryMonth:'2026-12'}),timestamp(sunday,'11:00'));
    const [entry] = state.payroll.employees;
    assert.deepEqual(entry.daysOff,[sunday,nextSaturday]);
    assert.equal(dailyPlan(state,employee.id,sunday).status,'rest');
    assert.equal(entry.estimate.days.find(row => row.day === sunday).earnedMs,0);
    assert.equal(entry.estimate.plannedMs,216 * hour);
    assert.equal(entry.estimate.creditedMs,8 * hour);
    assert.match(payrollView(state,false),/<option value="6">Sabtu<\/option>/);
    assert.match(payrollView(state,false),/<option value="7">Minggu<\/option>/);
  });

  test(`counts work from check-in, keeps manual checkout, and audits approved corrections (${name})`, async t => {
    const db = await fixture(t, open);
    const { id } = await attendanceAction(db,employee,{action:'in'},start);
    await assert.rejects(() => attendanceAction(db,employee,{action:'pause'},start + minute),/Tindakan absensi tidak dikenal/);
    await assert.rejects(() => attendanceAction(db,employee,{action:'resume'},start + 2 * minute),/Tindakan absensi tidak dikenal/);
    await assert.rejects(() => attendanceAction(db,employee,{action:'out'},start + 7.5 * 60 * minute),/Tuliskan alasan/);
    const end = start + 9 * 60 * minute;
    await attendanceAction(db,employee,{action:'out',shiftId:id},end);
    await scheduleReminders(db,end + minute);
    const finished = await db.get('SELECT * FROM shifts WHERE id=?', id);
    assert.equal(finished.end_at,end);
    assert.equal(finished.auto_checkout_at,null);
    assert.equal(elapsed(finished).effective,end-start);
    const { id: correction } = await requestCorrection(db,employee,{
      shiftId:id,start:day + 'T10:00',end:day + 'T19:10',reason:'Menyelesaikan revisi',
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
    const { id } = await requestCorrection(db,employee,{start:night,end:morning,reason:'Lupa check-in'},now);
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
      start:'2026-12-17T06:00',end:'2026-12-17T09:00',reason:'Tumpang tindih',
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

  test(`sets a custom incentive only for additional videos and pays the approved amount (${name})`, async t => {
    const db = await fixture(t, open);
    await attendanceAction(db,employee,{action:'in'},start);
    const links = Array.from({length:23},(_,i) => 'https://www.tiktok.com/@akun/video/' + (104300+i)).join('\n');
    assert.equal((await submitLinks(db,employee,{links},start+minute)).inserted,23);
    const ids = (await db.all('SELECT id FROM videos ORDER BY id')).map(v => v.id);
    await reviewVideos(db,owner,{ids:ids.slice(0,18),status:'approved'},start+2*minute);
    const params = new URLSearchParams({day,from:day,to:day});
    const before = await appState(db,owner,params,start+2*minute);
    assert.equal(before.videos.find(v => v.id === ids[20]).approved_in_shift,18);

    const selection = ids.slice(18).reverse();
    const decision = {ids:selection,status:'approved',reason:'Sudah sesuai brief'};
    const custom = {videoId:ids[20],amount:2000,reason:'Editing <khusus>'};
    await assert.rejects(() => reviewVideos(db,owner,{...decision,customBonuses:[{...custom,videoId:ids[19]}]}),/kuota pokok/);
    await assert.rejects(() => reviewVideos(db,owner,{...decision,customBonuses:[{...custom,reason:'  '}]}),/Isi nominal khusus/);
    await assert.rejects(() => reviewVideos(db,owner,{...decision,customBonuses:[{...custom,amount:123.5}]}),/Isi nominal khusus/);
    await assert.rejects(() => reviewVideos(db,owner,{...decision,status:'revision',customBonuses:[custom]}),/saat menyetujui/);
    assert.equal((await db.get("SELECT COUNT(*) AS total FROM videos WHERE status='pending'")).total,5);

    await reviewVideos(db,owner,{...decision,customBonuses:[custom]},start+3*minute);
    const state = await appState(db,employee,params,start+3*minute);
    assert.equal(state.videos.find(v => v.id === ids[19]).category,'base');
    assert.equal(state.totals[0].amount,3000);
    assert.deepEqual(state.bonusVideos.map(v => v.amount).sort((a,b) => a-b),[500,500,2000]);
    const special = state.bonusVideos.find(v => v.id === custom.videoId);
    assert.equal(special.bonus_reason,custom.reason);
    assert.equal(special.reason,decision.reason);
    assert.match(incentiveView(state,false),/Editing &lt;khusus&gt;/);
    assert.match(incentiveView(await appState(db,owner,params,start+3*minute),true),/Editing &lt;khusus&gt;/);
    const savedAudit = await db.get("SELECT detail FROM audit WHERE action='approved' AND entity='video' AND entity_id=?",custom.videoId);
    assert.equal(JSON.parse(savedAudit.detail).bonusReason,custom.reason);

    const payment = await recordPayment(db,owner,{userId:employee.id,from:day,to:day,videoIds:ids.slice(20)},start+4*minute);
    assert.equal(payment.amount,3000);
    await assert.rejects(() => reviewVideos(db,owner,{ids:[custom.videoId],status:'approved',customBonuses:[{...custom,amount:4000}]}),
      /Antrean sudah berubah/);
    const paid = await appState(db,employee,params,start+4*minute);
    assert.equal(paid.totals[0].paid,3000);
    assert.equal(paid.bonusVideos.find(v => v.id === custom.videoId).amount,2000);
  });

  test(`automatically checks out at the recorded target and queues each event once (${name})`, async t => {
    const db = await fixture(t, open);
    const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
    const subscription = {endpoint,keys:{p256dh:'a'.repeat(87),auth:'a'.repeat(22)}};
    assert.equal(validSubscription(subscription),true);
    assert.equal(validSubscription({...subscription,endpoint:'https://fcm.googleapis.com.example.net/a'}),false);
    await db.run('INSERT INTO subscriptions(user_id,endpoint,subscription) VALUES(?,?,?)', employee.id,endpoint,JSON.stringify(subscription));
    const { id: shiftId } = await attendanceAction(db,employee,{action:'in'},start);
    const params = new URLSearchParams({ day });
    const home = employeeHome(await appState(db,employee,params,start),employee);
    assert.match(home,/<dt>Check-out otomatis<\/dt><dd>18\.00<\/dd>/);
    assert.doesNotMatch(home,/Istirahat|Lanjut kerja/);
    const {id} = await addBlocker(db,employee,{kind:'Unggahan gagal',note:'Akun sedang bermasalah'},start+minute);
    await scheduleReminders(db,start+4*60*minute);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'shift:%:progress'")).n,0);
    await resolveBlocker(db,owner,id,{resolution:'Akses sudah diperbaiki'},start+4*60*minute);
    await scheduleReminders(db,start+5*60*minute);
    await scheduleReminders(db,start+5*60*minute+30_000);
    const end = start + 480 * minute;
    await scheduleReminders(db,end - 1);
    assert.equal((await db.get('SELECT end_at FROM shifts WHERE id=?',shiftId)).end_at,null);
    const processedAt = end + 55_000;
    await Promise.all([scheduleReminders(db,processedAt),scheduleReminders(db,processedAt + 1)]);
    assert.deepEqual({ ...(await db.get('SELECT end_at,auto_checkout_at FROM shifts WHERE id=?',shiftId)) },
      {end_at:end,auto_checkout_at:processedAt});
    assert.deepEqual(await attendanceAction(db,employee,{action:'out',shiftId},processedAt + 2),{id:shiftId});
    const state = await appState(db,employee,params,processedAt);
    assert.equal(state.active,null);
    assert.match(attendanceView(state,false,employee),/Check-out otomatis/);
    assert.match(attendanceView(await appState(db,owner,params,processedAt),true,owner),/Check-out otomatis/);
    const events = (await db.all(`
      SELECT event_key FROM notifications n JOIN push_queue q ON n.id=q.notification_id
      WHERE event_key LIKE 'shift:%' ORDER BY n.id
    `)).map(row => row.event_key.split(':').at(-1));
    assert.deepEqual(events,['progress','auto-checkout']);
    const queued = (await db.get('SELECT COUNT(*) AS count FROM push_queue')).count;
    await db.run('UPDATE push_queue SET next_attempt=?', Date.now() - 1);
    const delivered = [];
    const send = async (_subscription, payload) => { delivered.push(JSON.parse(payload).id); };
    await Promise.all([deliverPush(db, send), deliverPush(db, send)]);
    assert.equal(delivered.length, queued);
    assert.equal(new Set(delivered).size, queued);
    assert.equal((await db.get('SELECT COUNT(*) AS count FROM push_queue')).count, 0);
    const { id: correctionId } = await requestCorrection(db,employee,{
      shiftId,start:day + 'T10:00',end:day + 'T17:45',reason:'Pulang lebih awal',
    },processedAt);
    await decideCorrection(db,owner,correctionId,{status:'approved'},processedAt);
    const corrected = await db.get('SELECT * FROM shifts WHERE id=?',shiftId);
    assert.equal(corrected.auto_checkout_at,null);
    assert.equal(elapsed(corrected).effective,465 * minute);
  });

  test(`closes overnight sessions using their saved duration and completed legacy breaks (${name})`, async t => {
    const db = await fixture(t, open);
    const night = timestamp(day,'20:00');
    const settings = await getSetting(db,'business');
    await setSetting(db,'business',{...settings,minutes:360});
    const { id } = await attendanceAction(db,employee,{action:'in'},night);
    await db.run('UPDATE shifts SET break_ms=?, pause_at=? WHERE id=?',30 * minute,night + 120 * minute,id);
    await setSetting(db,'business',settings);
    const end = night + 390 * minute;
    await scheduleReminders(db,end + minute);
    const shift = await db.get('SELECT * FROM shifts WHERE id=?',id);
    assert.equal(shift.day,day);
    assert.equal(shift.end_at,end);
    assert.equal(shift.pause_at,null);
    assert.equal(elapsed(shift).effective,360 * minute);
    const { id: correctionId } = await requestCorrection(db,employee,{
      shiftId:id,start:day + 'T20:00',end:'2026-12-17T03:00',reason:'Menyelesaikan pekerjaan',
    },end + 31 * minute);
    await decideCorrection(db,owner,correctionId,{status:'approved'},end + 31 * minute);
    assert.equal(elapsed(await db.get('SELECT * FROM shifts WHERE id=?',id)).effective,390 * minute);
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
    const payrollWeek = addDays(mondayOf(workday()),7);
    const payrollPath = '/api/state?salaryMonth=' + payrollWeek.slice(0,7);
    assert.equal((await post('/payroll/schedule',{week:payrollWeek,weekday:3},nadia)).status,200);
    assert.equal((await fetch(base + payrollPath)).status,401);
    const payrollOf = async cookie => (await (await fetch(base + payrollPath,{headers:{Cookie:cookie}})).json()).payroll.employees;
    assert.deepEqual((await payrollOf(nadia)).map(row => [row.name, Boolean(row.estimate)]),[['Nadia Uji',true]]);
    assert.deepEqual((await payrollOf(dimas)).map(row => [row.name, Boolean(row.estimate)]),[['Dimas Uji',false]]);
    assert.deepEqual((await payrollOf(ownerCookie)).map(row => [row.name, Boolean(row.estimate)]),
      [['Dimas Uji',false],['Nadia Uji',true]]);
    assert.equal((await post('/attendance',{action:'in'},nadia,'https://wrong.example')).status,403);
    const checkIn = await post('/attendance',{action:'in'},nadia);
    assert.equal(checkIn.status,200);
    const {id} = await checkIn.json();
    assert.equal((await post('/videos',{shiftId:id,links:'https://example.com/video'},dimas)).status,400);
    assert.equal((await post('/videos',{shiftId:id,links:'https://www.tiktok.com/@demo/video/6718335390845095173'},nadia)).status,200);
    const video = await db.get('SELECT id FROM videos WHERE shift_id=?',id);
    const preview = cookie => fetch(base + '/api/videos/' + video.id + '/tiktok-preview',{headers:{Cookie:cookie}});
    assert.equal((await preview(nadia)).status,403);
    const ownerPreview = await preview(ownerCookie);
    assert.equal(ownerPreview.status,200);
    assert.deepEqual(await ownerPreview.json(),{videoId:'6718335390845095173'});
    assert.match(ownerPreview.headers.get('content-security-policy'),/frame-src https:\/\/www\.tiktok\.com;/);
    const ownerVideoState = await (await fetch(base + '/api/state',{headers:{Cookie:ownerCookie}})).json();
    assert.match(contentView(ownerVideoState,true,'pending',new Set(),{}),/Pratinjau TikTok/);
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
    const employeeVideoState = await nadiaState.json();
    assert.equal(employeeVideoState.dailyRequests[0].status,'approved');
    assert.doesNotMatch(contentView(employeeVideoState,false,'day',new Set(),{name:'Nadia Uji'}),/Pratinjau TikTok/);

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

  test(`removes employee access while retaining attendance, content, and unpaid incentives (${name})`, async t => {
    const db = await open();
    const {server} = await createApp({db,runJobs:false});
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await db.close();
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (path, body, cookie) => fetch(base + '/api' + path, {
      method:'POST',headers:{'Content-Type':'application/json',Origin:base,...(cookie ? {Cookie:cookie} : {})},
      body:JSON.stringify(body),
    });
    const cookieOf = response => response.headers.get('set-cookie').split(';')[0];
    const password = 'Testing123456';
    const ownerCookie = cookieOf(await post('/setup',{name:'Owner Uji',username:'owner',password,business:'Tim Uji'}));
    const created = await post('/employees',{name:'Nadia Uji',username:'nadia',password},ownerCookie);
    assert.equal(created.status,201);
    const {id: userId} = await created.json();
    const login = () => post('/login',{username:'nadia',password});
    const employeeCookie = cookieOf(await login());
    const archive = '/employees/' + userId + '/archive';
    assert.equal((await post(archive,{},employeeCookie)).status,403);
    const ownerAccount = await db.get("SELECT id FROM users WHERE role='owner'");
    assert.equal((await post('/employees/' + ownerAccount.id + '/archive',{},ownerCookie)).status,404);

    const workDate = workday();
    const settings = await getSetting(db,'business');
    await setSetting(db,'business',{...settings,target:1});
    const {id: shiftId} = await (await post('/attendance',{action:'in'},employeeCookie)).json();
    const links = 'https://www.tiktok.com/@akun/video/123450\nhttps://www.tiktok.com/@akun/video/123451';
    assert.equal((await (await post('/videos',{shiftId,links},employeeCookie)).json()).inserted,2);
    const ids = (await db.all('SELECT id FROM videos ORDER BY id')).map(v => v.id);
    assert.equal((await post('/videos/review',{ids,status:'approved'},ownerCookie)).status,200);

    assert.equal((await post(archive,{},ownerCookie)).status,200);
    assert.equal((await post(archive,{},ownerCookie)).status,404);
    assert.equal((await login()).status,401);
    assert.equal((await post('/attendance',{action:'in'},employeeCookie)).status,401);
    assert.equal((await post('/employees/' + userId + '/password',{password},ownerCookie)).status,404);
    assert.equal(await db.get('SELECT 1 FROM sessions WHERE user_id=?',userId),undefined);
    assert.equal((await db.get("SELECT action FROM audit WHERE action='archive_employee' AND entity_id=?",userId)).action,'archive_employee');

    const response = await fetch(base + '/api/state?' + new URLSearchParams({day:workDate,from:workDate,to:workDate}),
      {headers:{Cookie:ownerCookie}});
    const state = await response.json();
    assert.deepEqual(state.team,[]);
    const [retained] = attendanceEntries(state,true);
    assert.equal(retained.user.id,userId);
    assert.equal(retained.shift.end_at,null);
    assert.ok(retained.shift.detached_at);
    assert.equal(state.videos.length,2);
    const [bonus] = state.bonusVideos;
    assert.equal(bonus.amount,settings.rate);
    const payment = await post('/payments',{userId,from:workDate,to:workDate,videoIds:[bonus.id]},ownerCookie);
    assert.equal(payment.status,200);
    assert.equal((await payment.json()).amount,settings.rate);
  });

  test(`recovers the owner by verified email with expiring, one-time links (${name})`, async t => {
    const db = await open();
    const messages = [];
    const deferred = [];
    const origin = 'https://tim.example';
    const {server} = await createApp({db,origin,setupToken:'setup-email-uji',runJobs:false,
      recoveryMailer: async message => { messages.push(message); }, defer: promise => deferred.push(promise)});
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await db.close();
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (path, body, cookie, origin = base) => fetch(base + '/api/' + path,{
      method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(cookie ? {Cookie:cookie} : {})},
      body:JSON.stringify(body),
    });
    const current = 'OriginalTesting123';
    const email = 'owner@example.com';
    const setup = await post('setup',{name:'Owner Uji',username:'owner',password:current,token:'setup-email-uji'});
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const request = async address => {
      const response = await post('request-email-reset',{email:address});
      assert.equal(response.status,202);
      await Promise.all(deferred.splice(0));
      return response.json();
    };
    const extract = kind => {
      const {to,text} = messages.at(-1);
      assert.equal(to,email);
      const link = new URL(text.split('\n')[2]);
      assert.equal(link.origin,origin);
      assert.equal(link.search,'');
      assert.ok(link.hash.startsWith('#' + kind + '='));
      return link.hash.split('=')[1];
    };
    const reset = token => post('reset-email-password',{token,password:'UpdatedTesting123'});
    assert.equal((await post('recovery-email',{email,current})).status,401);
    assert.equal((await post('recovery-email',{email,current:'wrong'},cookie)).status,403);
    assert.equal((await post('recovery-email',{email,current},cookie)).status,200);
    const verify = extract('verify-recovery-email');
    const generic = await request(email);
    assert.equal(messages.length,1);
    assert.equal((await reset(verify)).status,403);
    assert.equal((await post('verify-recovery-email',{token:verify})).status,200);
    assert.equal((await post('verify-recovery-email',{token:verify})).status,403);
    assert.deepEqual(await request('wrong@example.com'),generic);
    assert.equal(messages.length,1);
    const backup = await post('recovery-code',{current},cookie);
    const {code} = await backup.json();
    assert.deepEqual(await request('OWNER@EXAMPLE.COM'),generic);
    const token = extract('reset-email-password');
    await request(email);
    assert.equal(messages.length,2);
    const saved = await getSetting(db,'owner_email_recovery');
    assert.notEqual(saved.reset.digest,token);
    await setSetting(db,'owner_email_recovery',{...saved,reset:{...saved.reset,expires:Date.now()-1}});
    assert.equal((await reset(token)).status,403);
    await setSetting(db,'owner_email_recovery',saved);
    assert.equal((await post('reset-email-password',{token,password:'UpdatedTesting123'},null,'https://wrong.example')).status,403);
    const results = await Promise.all([reset(token),reset(token)]);
    assert.deepEqual(results.map(r => r.status).sort(),[200,403]);
    assert.equal(results.find(r => r.ok).headers.get('set-cookie'),null);
    assert.equal((await fetch(base + '/api/state',{headers:{Cookie:cookie}})).status,401);
    assert.equal((await post('recover-password',{code,username:'owner',password:'AnotherTesting123'})).status,403);
    assert.equal((await post('login',{username:'owner',password:'UpdatedTesting123'})).status,200);
    assert.equal((await getSetting(db,'owner_email_recovery')).email,email);
  });

  test(`tracks private and sharing stock across slots, sending, and return (${name})`, async t => {
    const db = await fixture(t, open);
    const bulk = await addStock(db, owner, {
      product: 'Netflix', type: 'sharing', capacity: 3,
      lines: 'a@mail.com | pass1 | 2fa one\nb@mail.com,pass2\nbaris-tanpa-pemisah-dan-password',
    }, start);
    assert.equal(bulk.inserted, 2);
    assert.equal(bulk.errors.length, 1);
    assert.equal(bulk.errors[0].line, 3);
    await addStock(db, employee, { product: 'Canva', type: 'private', capacity: 9, lines: 'c@mail.com passC' }, start);

    assert.equal((await db.get('SELECT COUNT(*) AS n FROM stock_slots')).n, 3 + 3 + 1);
    const accountA = await db.get("SELECT id,capacity,twofa FROM stock_accounts WHERE email='a@mail.com'");
    assert.equal(accountA.twofa, '2fa one');
    assert.equal((await db.get("SELECT capacity FROM stock_accounts WHERE email='c@mail.com'")).capacity, 1);

    const params = new URLSearchParams();
    let state = await appState(db, owner, params, start);
    assert.equal(state.stock.length, 3);
    let netflixA = state.stock.find(a => a.id === accountA.id);
    assert.equal(netflixA.type, 'sharing');
    assert.equal(netflixA.available, 3);
    assert.equal(netflixA.sent, 0);

    const sent = await sendStockSlot(db, employee, accountA.id, { buyer: 'Budi' }, start + minute);
    state = await appState(db, owner, params, start + minute);
    netflixA = state.stock.find(a => a.id === accountA.id);
    assert.equal(netflixA.available, 2);
    assert.equal(netflixA.sent, 1);
    const sentSlot = state.stockSlots.find(s => s.id === sent.id);
    assert.equal(sentSlot.status, 'sent');
    assert.equal(sentSlot.buyer, 'Budi');
    assert.equal(sentSlot.sent_by, 'Nadia');
    assert.match(stockView(state, true, { tab: 'sent', product: '', type: '' }), /Budi/);
    assert.match(stockView(state, true, { tab: 'available', product: 'Netflix', type: 'sharing' }), /Netflix/);

    await assert.rejects(returnStockSlot(db, owner, sent.id + 999, start + 2 * minute), /tidak ditemukan/i);
    await returnStockSlot(db, owner, sent.id, start + 2 * minute);
    netflixA = (await appState(db, owner, params, start + 2 * minute)).stock.find(a => a.id === accountA.id);
    assert.equal(netflixA.available, 3);
    assert.equal(netflixA.sent, 0);

    await assert.rejects(archiveStockAccount(db, employee, accountA.id, start + 3 * minute), /owner/i);
    await archiveStockAccount(db, owner, accountA.id, start + 3 * minute);
    state = await appState(db, employee, params, start + 3 * minute);
    assert.equal(state.stock.find(a => a.id === accountA.id), undefined);
    assert.equal(state.stock.length, 2);
  });

  test(`parses stock paste by the dominant delimiter and rejects shifted columns (${name})`, async t => {
    const db = await fixture(t, open);
    const result = await addStock(db, owner, {
      product: 'Spotify', type: 'private', capacity: 1,
      lines: [
        'tab@mail.com\tpa|ss\t123 456', // tab line whose password holds a '|'
        'dash@mail.com----pw2----SECRET2FA----http://10.0.0.1:28017/getcode?id=dash', // ---- with optional HTTP link
        'nolink@mail.com----pw3----NOCODE', // ---- line without the optional HTTP link
        '|nomail@mail.com|999',         // empty email must be rejected
        'nopass@mail.com||888',         // empty password must be rejected
      ].join('\n'),
    }, start);
    assert.equal(result.inserted, 3);
    assert.deepEqual(result.errors.map(e => e.line), [4, 5]);
    const saved = await db.get("SELECT email,password,twofa,code_url FROM stock_accounts WHERE email='tab@mail.com'");
    assert.deepEqual([saved.email, saved.password, saved.twofa, saved.code_url], ['tab@mail.com', 'pa|ss', '123 456', null]);
    const dash = await db.get("SELECT twofa,code_url FROM stock_accounts WHERE email='dash@mail.com'");
    assert.deepEqual([dash.twofa, dash.code_url], ['SECRET2FA', 'http://10.0.0.1:28017/getcode?id=dash']);
    const noLink = await db.get("SELECT twofa,code_url FROM stock_accounts WHERE email='nolink@mail.com'");
    assert.deepEqual([noLink.twofa, noLink.code_url], ['NOCODE', null]);
  });

  test(`keeps the rest of the app loading when stock tables are missing (${name})`, async t => {
    const db = await fixture(t, open);
    await db.run('DROP TABLE stock_slots');
    await db.run('DROP TABLE stock_accounts');
    const state = await appState(db, owner, new URLSearchParams(), start);
    assert.deepEqual(state.stock, []);
    assert.deepEqual(state.stockSlots, []);
    assert.ok(Array.isArray(state.attendance));
    assert.equal(state.settings.name, 'Ruang Kerja');
  });
}

test('uses the Gmail OAuth grant to send a plain-text recovery link', async () => {
  const env = {
    GMAIL_CLIENT_ID: 'client-uji', GMAIL_CLIENT_SECRET: 'secret-uji',
    GMAIL_REFRESH_TOKEN: 'refresh-uji', GMAIL_SENDER_EMAIL: 'pengirim@example.com',
  };
  const calls = [];
  const send = gmailRecoveryMailer(env, async (url, options) => {
    calls.push({ url, options });
    return url === 'https://oauth2.googleapis.com/token'
      ? Response.json({access_token:'access-uji'})
      : Response.json({id:'pesan-uji'});
  });
  assert.equal(gmailRecoveryMailer({}),null);
  assert.equal(gmailRecoveryMailer({...env,GMAIL_SENDER_EMAIL:'test@example.com\r\nCc: other@example.com'}),null);
  const to = 'owner+recovery@example.com';
  const subject = 'Verifikasi akun – PastiPremium';
  const text = 'Buka tautan berikut:\n\nhttps://tim.example/#verify-recovery-email=kode-uji';
  await assert.rejects(() => send({to:to+', other@example.com',subject,text}),/Alamat email/);
  assert.equal(calls.length,0);
  await send({to,subject,text});
  assert.deepEqual(calls.map(call => call.url),[
    'https://oauth2.googleapis.com/token','https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  ]);
  assert.deepEqual(Object.fromEntries(calls[0].options.body),{
    client_id:env.GMAIL_CLIENT_ID, client_secret:env.GMAIL_CLIENT_SECRET,
    refresh_token:env.GMAIL_REFRESH_TOKEN, grant_type:'refresh_token',
  });
  assert.equal(calls[1].options.headers.authorization,'Bearer access-uji');
  const {raw} = JSON.parse(calls[1].options.body);
  const [headers, encodedBody] = Buffer.from(raw,'base64url').toString().split('\r\n\r\n');
  assert.match(headers,/From: PastiPremium <pengirim@example\.com>/);
  assert.ok(headers.includes('To: ' + to));
  assert.ok(headers.includes('Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?='));
  assert.equal(Buffer.from(encodedBody,'base64').toString(),text.replace(/\n/g,'\r\n'));
});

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
