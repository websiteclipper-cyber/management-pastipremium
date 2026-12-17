import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { openStore, setSetting, getSetting } from '../src/store.js';
import { minute, workday, timestamp, videoLink } from '../src/domain.js';
import {
  attendanceAction, requestCorrection, decideCorrection, addBlocker, resolveBlocker,
  submitLinks, resubmit, reviewVideos, recordPayment, appState,
} from '../src/operations.js';
import { scheduleReminders, validSubscription } from '../src/reminders.js';

const employee = { id: 2, name: 'Nadia', username: 'nadia', role: 'employee', joined_day: '2026-12-01' };
const owner = { id: 1, name: 'Raka', username: 'raka', role: 'owner', joined_day: '2026-12-01' };
const day = '2026-12-16';
const start = timestamp(day, '10:00');

function fixture(t) {
  const db = openStore(':memory:');
  const insert = db.prepare('INSERT INTO users(name,username,password,role,joined_day) VALUES(?,?,?,?,?)');
  for (const user of [owner,employee]) insert.run(user.name,user.username,'',user.role,user.joined_day);
  t.after(() => db.close());
  return db;
}

test('counts only effective work, keeps the actual checkout, and audits approved corrections', t => {
  const db = fixture(t);
  const { id } = attendanceAction(db,employee,{action:'in'},start);
  attendanceAction(db,employee,{action:'pause'},start + 3 * 60 * minute);
  attendanceAction(db,employee,{action:'resume'},start + 4 * 60 * minute);
  assert.throws(() => attendanceAction(db,employee,{action:'out'},start + 8.5 * 60 * minute),/Tuliskan alasan/);
  const end = start + 9 * 60 * minute;
  attendanceAction(db,employee,{action:'out'},end);
  assert.deepEqual({ ...db.prepare('SELECT end_at,break_ms FROM shifts WHERE id=?').get(id) },{end_at:end,break_ms:60*minute});
  const { id: correction } = requestCorrection(db,employee,{
    shiftId:id,start:day + 'T10:00',end:day + 'T19:10',breaks:60,reason:'Menyelesaikan revisi',
  },end + 15 * minute);
  decideCorrection(db,owner,correction,{status:'approved'},end + 20 * minute);
  const event = db.prepare("SELECT detail FROM audit WHERE action='correction_approved'").get();
  assert.equal(JSON.parse(event.detail).previous.end_at,end);
  assert.equal(db.prepare('SELECT end_at FROM shifts WHERE id=?').get(id).end_at,end+10*minute);
});

test('records a missed check-in only after review and accepts work across midnight', t => {
  const db = fixture(t);
  const night = day + 'T23:00';
  const morning = '2026-12-17T08:00';
  const now = timestamp('2026-12-17','09:00');
  const { id } = requestCorrection(db,employee,{start:night,end:morning,breaks:60,reason:'Lupa check-in'},now);
  const shift = db.prepare('SELECT * FROM shifts').get();
  assert.equal(shift.day,day);
  assert.equal(shift.provisional,1);
  assert.equal(shift.end_at,null);
  assert.throws(() => submitLinks(db,employee,{shiftId:shift.id,links:'https://example.com/video'},now),/absensi yang sudah tercatat/);
  decideCorrection(db,owner,id,{status:'approved'},now);
  assert.equal(db.prepare('SELECT provisional FROM shifts').get().provisional,0);
  assert.equal(submitLinks(db,employee,{shiftId:shift.id,links:'https://example.com/video'},now).inserted,1);
  assert.equal(workday(timestamp('2026-12-17')), '2026-12-17');
  assert.throws(() => requestCorrection(db,employee,{
    start:'2026-12-17T06:00',end:'2026-12-17T09:00',breaks:0,reason:'Tumpang tindih',
  },now),/bertumpang tindih/);
});

test('deduplicates links and snapshots bonuses, revisions, and payments', t => {
  const db = fixture(t);
  attendanceAction(db,employee,{action:'in'},start);
  const base = Array.from({length:24},(_,i) => 'https://www.tiktok.com/@akun/video/' + (12340+i));
  const result = submitLinks(db,employee,{links:[...base,base[0]+'?utm_source=x','javascript:alert(1)'].join('\n')},start+minute);
  assert.equal(result.inserted,24);
  assert.equal(result.errors.length,2);
  assert.equal(videoLink('https://www.youtube.com/watch?v=AbC123deFX9').key,videoLink('https://youtu.be/AbC123deFX9?utm_source=x').key);
  const ids = db.prepare("SELECT id FROM videos ORDER BY id").all().map(v => v.id);
  setSetting(db,'business',{...getSetting(db,'business'),rate:700,target:10});
  reviewVideos(db,owner,{ids:ids.slice(0,23).reverse(),status:'approved'},start+2*minute);
  reviewVideos(db,owner,{ids:[ids.at(-1)],status:'revision',reason:'Sesuaikan brief'},start+2*minute);
  const firstBatch = ids.slice(20,23);
  assert.equal(db.prepare('SELECT SUM(amount) AS total FROM videos').get().total,1500);
  const payment = recordPayment(db,owner,{userId:employee.id,from:day,to:day,videoIds:firstBatch},start+3*minute);
  assert.equal(payment.amount,1500);
  assert.throws(() => recordPayment(db,owner,{userId:employee.id,from:day,to:day,videoIds:firstBatch},start+3*minute),/Daftar insentif sudah berubah/);
  resubmit(db,employee,ids.at(-1),{url:base.at(-1)},start+4*minute);
  reviewVideos(db,owner,{ids:[ids.at(-1)],status:'approved'},start+5*minute);
  const state = appState(db,employee,new URLSearchParams({day,from:day,to:day}),start+5*minute);
  assert.equal(state.totals[0].amount,2000);
  assert.equal(state.totals[0].paid,1500);
  assert.equal(state.payments[0].count,3);
});

test('suppresses reminders during open blockers, queues push, and deduplicates events', t => {
  const db = fixture(t);
  const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
  const subscription = {endpoint,keys:{p256dh:'a'.repeat(87),auth:'a'.repeat(22)}};
  assert.equal(validSubscription(subscription),true);
  assert.equal(validSubscription({...subscription,endpoint:'https://fcm.googleapis.com.example.net/a'}),false);
  db.prepare('INSERT INTO subscriptions(user_id,endpoint,subscription) VALUES(?,?,?)')
    .run(employee.id,endpoint,JSON.stringify(subscription));
  attendanceAction(db,employee,{action:'in'},start);
  const {id} = addBlocker(db,employee,{kind:'Unggahan gagal',note:'Akun sedang bermasalah'},start+minute);
  scheduleReminders(db,start+4*60*minute);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_key LIKE 'shift:%:progress'").get().n,0);
  resolveBlocker(db,owner,id,{resolution:'Akses sudah diperbaiki'},start+4*60*minute);
  scheduleReminders(db,start+5*60*minute);
  scheduleReminders(db,start+5*60*minute+30_000);
  scheduleReminders(db,start+8*60*minute);
  scheduleReminders(db,start+9*60*minute);
  const events = db.prepare(`
    SELECT event_key FROM notifications n JOIN push_queue q ON n.id=q.notification_id
    WHERE event_key LIKE 'shift:%' ORDER BY n.id
  `).all().map(row => row.event_key.split(':').at(-1));
  assert.deepEqual(events,['progress','checkout','missing']);
});

test('protects owner actions, blocks cross-origin posts, and scopes employee records', async t => {
  const {server,db} = createApp({runJobs:false});
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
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
  const ownState = await fetch(base + '/api/state',{headers:{Cookie:dimas}});
  assert.deepEqual((await ownState.json()).attendance,[]);
});
