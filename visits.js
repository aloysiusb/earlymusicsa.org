/**
 * visits.js — a small, private visitor count, so a question like "did the radio
 * spot bring people to the site?" has an answer.
 *
 * What is counted: a person's browser fetching a public page (HTML), once per
 * page load. Images, stylesheets, the admin pages, prefetches and anything that
 * looks like a bot or an uptime check are left out.
 *
 * What is stored: per day (San Antonio time) the page path and a count, the
 * site a visitor came from (host only), and a count of distinct visitors.
 * No IP address, no cookie, nothing that identifies a person is ever written.
 * Distinct visitors are told apart by a hash of address + browser + a random
 * salt that lives only in memory and changes every day, so yesterday's hashes
 * cannot be linked to today's, and a restart starts the day's set afresh
 * (which can count a returning visitor twice on that day; it errs high, never
 * low, and only on restart days).
 */

import { createHash, randomBytes } from 'node:crypto';

const TZ = 'America/Chicago';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** YYYY-MM-DD in San Antonio. */
export function dayOf(date = new Date()) {
  return dayFmt.format(date);
}

const BOT = /bot|crawl|spider|slurp|scrap|preview|fetch|monitor|uptime|pingdom|lighthouse|headless|phantom|curl|wget|python|java\/|go-http|okhttp|axios|node|httpclient|libwww|facebookexternalhit|embedly|whatsapp|telegram|discord|slack|render|semrush|ahrefs|bing|yandex|baidu|duckduck|petal|bytespider|gpt|claude|anthropic|perplexity|ccbot|dataforseo/i;

/** True for requests that come from a person's browser. */
export function looksHuman(headers) {
  const ua = String(headers['user-agent'] || '');
  if (!ua.startsWith('Mozilla/') || BOT.test(ua)) return false;
  const purpose = String(headers['sec-purpose'] || headers.purpose || headers['x-moz'] || '');
  if (/prefetch|preview/i.test(purpose)) return false;
  return true;
}

/** "/", "/about.html", "/events/x.html"; directory pages end in "/". */
export function pagePath(pathname) {
  let p = String(pathname || '/');
  if (p.endsWith('/index.html')) p = p.slice(0, -'index.html'.length);
  return p.slice(0, 300);
}

const PRIVATE = new Set(['/admin.html', '/guide.html']);

/** The referring site's host, or '' for direct visits and the site's own links. */
export function referrerHost(headers, ownHost) {
  try {
    const host = new URL(String(headers.referer || '')).hostname.replace(/^www\./, '');
    const own = String(ownHost || '').split(':')[0].replace(/^www\./, '');
    if (!host || host === own || host.endsWith('earlymusicsa.org') || host.endsWith('onrender.com')) return '';
    return host.slice(0, 120);
  } catch { return ''; }
}

export function migrateVisits(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_views (
      day TEXT NOT NULL, path TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, path));
    CREATE TABLE IF NOT EXISTS visit_days (
      day TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, visitors INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS visit_referrers (
      day TEXT NOT NULL, host TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, host));`);
}

export function makeCounter(db, { now = () => new Date() } = {}) {
  migrateVisits(db);
  let salt = randomBytes(16);
  let saltDay = '';
  let seen = new Set();

  const bumpPage = db.prepare(`INSERT INTO page_views (day, path, views) VALUES (?, ?, 1)
    ON CONFLICT(day, path) DO UPDATE SET views = views + 1`);
  const bumpDay = db.prepare(`INSERT INTO visit_days (day, views, visitors) VALUES (?, 1, ?)
    ON CONFLICT(day) DO UPDATE SET views = views + 1, visitors = visitors + excluded.visitors`);
  const bumpRef = db.prepare(`INSERT INTO visit_referrers (day, host, views) VALUES (?, ?, 1)
    ON CONFLICT(day, host) DO UPDATE SET views = views + 1`);

  return {
    /**
     * Call for a successful GET of a public HTML page. Never throws: a counting
     * problem must not cost a visitor their page.
     */
    record(req, pathname, ip) {
      try {
        if (req.method !== 'GET' || !looksHuman(req.headers)) return false;
        const path = pagePath(pathname);
        if (PRIVATE.has(path)) return false;
        const day = dayOf(now());
        if (day !== saltDay) { saltDay = day; salt = randomBytes(16); seen = new Set(); }
        const id = createHash('sha256').update(salt).update(String(ip || '')).update('|')
          .update(String(req.headers['user-agent'] || '')).digest('base64').slice(0, 16);
        const isNew = !seen.has(id);
        if (isNew) seen.add(id);
        bumpPage.run(day, path);
        bumpDay.run(day, isNew ? 1 : 0);
        const ref = referrerHost(req.headers, req.headers.host);
        if (ref) bumpRef.run(day, ref);
        return true;
      } catch (err) {
        console.error('[visits]', err.message);
        return false;
      }
    },

    /** Daily totals, top pages and top referring sites for the last `days` days. */
    report(days = 30) {
      const n = Math.max(1, Math.min(366, Number(days) || 30));
      // Step back from today's San Antonio date in whole calendar days (UTC
      // arithmetic on the date itself, so a daylight-saving change can't skip
      // or repeat a day).
      const today = Date.parse(dayOf(now()) + 'T00:00:00Z');
      const back = i => new Date(today - i * 86400000).toISOString().slice(0, 10);
      const from = back(n - 1);
      const daily = db.prepare('SELECT day, views, visitors FROM visit_days WHERE day >= ? ORDER BY day').all(from);
      const byDay = new Map(daily.map(r => [r.day, r]));
      const filled = [];
      for (let i = n - 1; i >= 0; i--) {
        const d = back(i);
        const r = byDay.get(d);
        filled.push({ day: d, views: r ? r.views : 0, visitors: r ? r.visitors : 0 });
      }
      const pages = db.prepare(`SELECT path, SUM(views) AS views FROM page_views WHERE day >= ?
        GROUP BY path ORDER BY views DESC, path LIMIT 25`).all(from);
      const referrers = db.prepare(`SELECT host, SUM(views) AS views FROM visit_referrers WHERE day >= ?
        GROUP BY host ORDER BY views DESC, host LIMIT 15`).all(from);
      const since = db.prepare('SELECT MIN(day) AS first FROM visit_days').get().first || null;
      return {
        from, days: filled, countingSince: since,
        pages: pages.map(r => ({ path: r.path, views: r.views })),
        referrers: referrers.map(r => ({ host: r.host, views: r.views })),
      };
    },
  };
}
