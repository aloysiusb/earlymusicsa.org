// The visitor count: people counted, robots and private pages not, nothing identifying stored.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { makeCounter, looksHuman, pagePath, referrerHost, dayOf } from './visits.js';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('  ok', name); };

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const req = (ua, extra = {}) => ({ method: 'GET', headers: { 'user-agent': ua, host: 'earlymusicsa.org', ...extra } });

check('people count, robots and checks do not', () => {
  assert.equal(looksHuman({ 'user-agent': CHROME }), true);
  assert.equal(looksHuman({ 'user-agent': IPHONE }), true);
  for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 (compatible; bingbot/2.0)',
    'curl/8.0', 'Render/1.0', '', 'python-requests/2.31', 'facebookexternalhit/1.1',
    'Mozilla/5.0 (compatible; AhrefsBot/7.0)', 'Mozilla/5.0 AppleWebKit (KHTML) HeadlessChrome/120']) {
    assert.equal(looksHuman({ 'user-agent': ua }), false, ua);
  }
  assert.equal(looksHuman({ 'user-agent': CHROME, 'sec-purpose': 'prefetch' }), false);
});

check('page paths and referring sites', () => {
  assert.equal(pagePath('/index.html'), '/');
  assert.equal(pagePath('/calendar/index.html'), '/calendar/');
  assert.equal(pagePath('/events/x.html'), '/events/x.html');
  assert.equal(referrerHost({ referer: 'https://www.tpr.org/arts/story' }, 'earlymusicsa.org'), 'tpr.org');
  assert.equal(referrerHost({ referer: 'https://earlymusicsa.org/calendar/' }, 'earlymusicsa.org'), '');
  assert.equal(referrerHost({}, 'earlymusicsa.org'), '');
  assert.equal(referrerHost({ referer: 'not a url' }, 'earlymusicsa.org'), '');
});

check('counts visits, distinct visitors and sources; leaves out admin pages', () => {
  const db = new DatabaseSync(':memory:');
  const now = new Date('2026-11-14T18:00:00Z');
  const c = makeCounter(db, { now: () => now });
  assert.equal(c.record(req(CHROME), '/', '10.0.0.1'), true);
  c.record(req(CHROME), '/events/flights.html', '10.0.0.1');      // same person, second page
  c.record(req(IPHONE, { referer: 'https://www.tpr.org/x' }), '/', '10.0.0.2');
  assert.equal(c.record(req('Googlebot/2.1'), '/', '10.0.0.3'), false);
  assert.equal(c.record(req(CHROME), '/admin.html', '10.0.0.1'), false);
  assert.equal(c.record({ ...req(CHROME), method: 'HEAD' }, '/', '10.0.0.4'), false);

  const r = c.report(7);
  assert.equal(r.days.length, 7);
  const today = r.days.at(-1);
  assert.equal(today.day, '2026-11-14');
  assert.equal(today.views, 3);
  assert.equal(today.visitors, 2);
  assert.deepEqual(r.pages[0], { path: '/', views: 2 });
  assert.deepEqual(r.referrers, [{ host: 'tpr.org', views: 1 }]);
  assert.equal(r.days[0].views, 0, 'empty days are filled in');

  // Nothing identifying is written anywhere.
  const dump = JSON.stringify(['page_views', 'visit_days', 'visit_referrers']
    .map(t => db.prepare(`SELECT * FROM ${t}`).all()));
  assert.ok(!dump.includes('10.0.0') && !dump.includes('Chrome') && !dump.includes('iPhone'));
});

check('a new day starts a new visitor set', () => {
  const db = new DatabaseSync(':memory:');
  let now = new Date('2026-11-14T18:00:00Z');
  const c = makeCounter(db, { now: () => now });
  c.record(req(CHROME), '/', '10.0.0.1');
  now = new Date('2026-11-15T18:00:00Z');
  c.record(req(CHROME), '/', '10.0.0.1');
  const r = c.report(2);
  assert.deepEqual(r.days.map(d => d.visitors), [1, 1]);
});

check('days are San Antonio days, across the daylight-saving change', () => {
  assert.equal(dayOf(new Date('2026-11-15T05:30:00Z')), '2026-11-14'); // 11:30pm Central
  const db = new DatabaseSync(':memory:');
  // 00:30 Central on Nov 2, the first midnight after clocks went back on Nov 1.
  const c = makeCounter(db, { now: () => new Date('2026-11-02T06:30:00Z') });
  const days = c.report(5).days.map(d => d.day);
  assert.deepEqual(days, ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
});

check('a broken database never throws at the visitor', () => {
  const db = new DatabaseSync(':memory:');
  const c = makeCounter(db);
  db.close();
  const err = console.error; console.error = () => {};
  try { assert.equal(c.record(req(CHROME), '/', '1.2.3.4'), false); } finally { console.error = err; }
});

console.log(`visits: ${passed} checks passed`);
