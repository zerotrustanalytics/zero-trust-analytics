/**
 * City map points end to end against a real libSQL file: a tracked visit's
 * Cloudflare coordinates land in city_locations and come back on getStats.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createZTRecord } from '../../netlify/functions/lib/zero-trust-core.js';

const dir = mkdtempSync(join(tmpdir(), 'zta-city-locations-'));
process.env.TURSO_DATABASE_URL = `file:${join(dir, 'cities.db')}`;

const SITE = 'site_citytest';
const HEADERS = {
  'x-country': 'US', 'x-nf-client-connection-region': 'California', 'x-region-code': 'CA',
  'x-city': 'Rocklin', 'x-latitude': '38.79071', 'x-longitude': '-121.23578'
};

let turso;
let getStats;

beforeAll(async () => {
  const mod = await import('../../netlify/functions/lib/turso.js');
  turso = mod.turso;
  getStats = mod.getStats;
  await mod.initSchema();
  const record = createZTRecord({
    siteId: SITE, ip: '203.0.113.9', userAgent: 'Mozilla/5.0 Chrome/120', headers: HEADERS,
    secret: 'test-secret', payload: { page_path: '/' }
  });
  await mod.ingestEvents('pageviews', [record, { ...record, session_hash: 'other' }]);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('city locations', () => {
  it('stores one rounded point per city, nothing per visit', async () => {
    const { rows } = await turso.execute('SELECT label, lat, lon FROM city_locations');
    expect(rows.map(r => ({ ...r }))).toEqual([{ label: 'Rocklin, CA, US', lat: 38.8, lon: -121.2 }]);
    const columns = await turso.execute('PRAGMA table_info(pageviews)');
    expect(columns.rows.map(c => c.name)).not.toContain('city_point');
  });

  it('returns the point with the city on getStats', async () => {
    const today = new Date().toISOString().split('T')[0];
    const stats = await getStats(SITE, today, today);
    expect(stats.cities).toEqual([
      expect.objectContaining({ name: 'Rocklin, CA, US', lat: 38.8, lon: -121.2 })
    ]);
  });
});
