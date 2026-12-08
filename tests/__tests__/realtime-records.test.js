/**
 * Who is on which page right now, and each site's all-time records, against a
 * real libSQL file (not mocks): both are computed in SQL from raw events.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'zta-records-'));
process.env.TURSO_DATABASE_URL = `file:${join(dir, 'records.db')}`;

let mod;
const SITE = 'site_recordstest';
const OTHER = 'site_othersite';

const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];

async function insert(site, session, visitor, time, type, path, { country = null, duration = 0 } = {}) {
  await mod.turso.execute({
    sql: `INSERT INTO pageviews (timestamp, site_id, identity_hash, session_hash, event_type, page_path, context_country, meta_duration)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [time, site, visitor, session, type, path, country, duration]
  });
}

beforeAll(async () => {
  mod = await import('../../netlify/functions/lib/turso.js');
  await mod.initSchema();

  // Yesterday-ish: four visitors inside one 5-minute window (the peak), and
  // one long visit of 5 pages with 40 minutes of engagement.
  for (const v of ['a', 'b', 'c', 'd']) await insert(SITE, `old-${v}`, `old-${v}`, at(1500 + ['a', 'b', 'c', 'd'].indexOf(v)), 'pageview', '/');
  const long = ['/', '/docs', '/docs/a', '/docs/b', '/pricing'];
  for (const [i, p] of long.entries()) await insert(SITE, 'long', 'old-e', at(1400 - i * 10), 'pageview', p, { country: 'KR' });
  await insert(SITE, 'long', 'old-e', at(1355), 'engagement', '/pricing', { duration: 2400 });

  // Right now: v1 moved / -> /docs, v2 on /docs, v3 on /pricing, v4 left 10 min ago.
  await insert(SITE, 's1', 'v1', at(4), 'pageview', '/', { country: 'JP' });
  await insert(SITE, 's1', 'v1', at(1), 'pageview', '/docs', { country: 'JP' });
  await insert(SITE, 's2', 'v2', at(2), 'pageview', '/docs', { country: 'CN' });
  await insert(SITE, 's3', 'v3', at(3), 'pageview', '/pricing', { country: 'US' });
  await insert(SITE, 's4', 'v4', at(10), 'pageview', '/blog');

  // Another site's busier window must not count here.
  for (const v of ['x1', 'x2', 'x3', 'x4', 'x5', 'x6']) await insert(OTHER, v, v, at(2), 'pageview', '/');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('getRealtime: on the site now', () => {
  it('lists each current visitor once, on their latest page, with their visit so far', async () => {
    const rt = await mod.getRealtime(SITE);
    expect(rt.active_visitors).toBe(3);
    expect(rt.on_site_now.map(v => [v.page, v.country, v.pages])).toEqual([
      ['/docs', 'JP', 2],
      ['/docs', 'CN', 1],
      ['/pricing', 'US', 1]
    ]);
    expect(rt.on_site_now[0].visitStart).toBe(at(4));
    expect(JSON.stringify(rt.on_site_now)).not.toMatch(/v1|s1/); // no visitor or session hashes
  });

  it('counts current visitors per page', async () => {
    const rt = await mod.getRealtime(SITE);
    expect(rt.active_pages).toEqual([
      { page: '/docs', visitors: 2 },
      { page: '/pricing', visitors: 1 }
    ]);
  });
});

describe('site records', () => {
  it('backfills from stored events on first read', async () => {
    const records = await mod.getSiteRecords(SITE);
    expect(records.peakConcurrent.value).toBe(4);
    expect(records.longestVisit.value).toBe(2400);
    expect(records.longestVisit.detail).toMatchObject({ pages: 5, country: 'KR' });
    expect(records.mostPagesVisit.value).toBe(5);
  });

  it('raises a record at ingest only when it is beaten', async () => {
    // Two more visitors now: 5 on the site, beating the peak of 4.
    const events = ['v5', 'v6'].map(v => ({
      timestamp: at(0), site_id: SITE, identity_hash: v, session_hash: `sess-${v}`, event_type: 'pageview',
      payload: JSON.stringify({ page_path: '/' }), context_device: 'desktop', context_browser: 'chrome',
      context_os: 'macos', context_country: 'KR', context_region: null
    }));
    await mod.ingestEvents('pageviews', events);
    let records = await mod.getSiteRecords(SITE);
    expect(records.peakConcurrent.value).toBe(5);

    // A short visit leaves the longest one alone.
    await mod.ingestEvents('pageviews', [{ ...events[0], event_type: 'engagement', meta_duration: 30 }]);
    records = await mod.getSiteRecords(SITE);
    expect(records.longestVisit.value).toBe(2400);
  });

  it('reads best days from the daily rollups', async () => {
    await mod.turso.execute({
      sql: `INSERT INTO daily_rollups (site_id, date, pageviews, unique_visitors, sessions) VALUES (?, '2026-11-02', 90, 40, 45), (?, '2026-11-03', 120, 30, 35)`,
      args: [SITE, SITE]
    });
    const records = await mod.getSiteRecords(SITE);
    expect(records.bestDayVisitors).toEqual({ value: 40, date: '2026-11-02' });
    expect(records.bestDayPageviews).toEqual({ value: 120, date: '2026-11-03' });
  });

  it('is erased with the site', async () => {
    await mod.purgeSiteData(SITE);
    const rows = await mod.turso.execute({ sql: 'SELECT COUNT(*) AS n FROM site_records WHERE site_id = ?', args: [SITE] });
    expect(Number(rows.rows[0].n)).toBe(0);
  });
});
