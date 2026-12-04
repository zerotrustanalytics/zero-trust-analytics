/**
 * Marketing channels: the classifier, ingest -> 'channel' rollups -> getStats,
 * and the backfill for data stored before channels existed. Runs against a
 * real libSQL file (not mocks).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { classifyChannel, matchesHost } from '../../netlify/functions/lib/channels.js';

const dir = mkdtempSync(join(tmpdir(), 'zta-channels-'));
process.env.TURSO_DATABASE_URL = `file:${join(dir, 'channels.db')}`;

let db;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('classifyChannel', () => {
  it('returns null without a referrer or UTM tag (Direct is derived)', () => {
    expect(classifyChannel({})).toBeNull();
    expect(classifyChannel({ referrer: '', utmSource: null })).toBeNull();
  });

  it('classifies AI from utm_source even without a referrer', () => {
    expect(classifyChannel({ utmSource: 'chatgpt.com' })).toBe('AI');
    expect(classifyChannel({ utmSource: 'ChatGPT' })).toBe('AI');
    expect(classifyChannel({ referrer: 'www.perplexity.ai' })).toBe('AI');
    expect(classifyChannel({ referrer: 'gemini.google.com' })).toBe('AI');
  });

  it('classifies referrers', () => {
    expect(classifyChannel({ referrer: 'www.google.com' })).toBe('Organic Search');
    expect(classifyChannel({ referrer: 'www.bing.com' })).toBe('Organic Search');
    expect(classifyChannel({ referrer: 't.co' })).toBe('Organic Social');
    expect(classifyChannel({ referrer: 'www.reddit.com' })).toBe('Organic Social');
    expect(classifyChannel({ referrer: 'github.com' })).toBe('Referral');
    expect(classifyChannel({ referrer: 'learn.microsoft.com' })).toBe('Referral');
    expect(classifyChannel({ referrer: 'taskade.com' })).toBe('Referral');
  });

  it('lets utm_medium decide paid, email and the rest', () => {
    expect(classifyChannel({ referrer: 'www.google.com', utmSource: 'google', utmMedium: 'cpc' })).toBe('Paid Search');
    expect(classifyChannel({ utmSource: 'facebook', utmMedium: 'cpc' })).toBe('Paid Social');
    expect(classifyChannel({ utmSource: 'weekly', utmMedium: 'email' })).toBe('Email');
    expect(classifyChannel({ utmSource: 'partner', utmMedium: 'affiliate' })).toBe('Affiliates');
    expect(classifyChannel({ utmSource: 'mastodon', utmMedium: 'social' })).toBe('Organic Social');
    expect(classifyChannel({ utmSource: 'partner-site' })).toBe('Referral');
  });

  it('matches domains exactly and brands by whole label', () => {
    expect(matchesHost('reddit.com', 't.co')).toBe(false);
    expect(matchesHost('www.x.com', 'x.com')).toBe(true);
    expect(matchesHost('box.com', 'x.com')).toBe(false);
    expect(matchesHost('googleblog.example', 'google')).toBe(false);
  });
});

describe('channels end to end', () => {
  const SITE = 'site_channeltest';
  const DAY = '2026-11-10';
  let seq = 0;

  function event(visitor, payload, time = '10:00:00') {
    seq += 1;
    return {
      timestamp: `${DAY} ${time}`,
      site_id: SITE,
      identity_hash: visitor,
      session_hash: `${visitor}-s`,
      event_type: 'pageview',
      context_device: 'desktop',
      context_browser: 'Chrome',
      context_os: 'macOS',
      context_country: 'US',
      context_region: null,
      payload: JSON.stringify({ page_path: `/p${seq}`, ...payload })
    };
  }

  beforeAll(async () => {
    db = await import('../../netlify/functions/lib/turso.js');
    await db.initSchema();
    await db.ingestEvents('pageviews', [
      // ChatGPT link: UTM tag, no referrer.
      event('v1', { utm_source: 'chatgpt.com' }),
      event('v1', {}, '10:01:00'), // later page of the visit: no channel
      event('v2', { referrer_domain: 'www.google.com' }),
      event('v3', { referrer_domain: 'github.com' }),
      event('v4', {}), // direct
      event('v5', {}) // direct
    ]);
  });

  it('stores a channel only on pageviews with acquisition data', async () => {
    const rows = await db.turso.execute({
      sql: `SELECT traffic_channel, COUNT(*) AS n FROM pageviews WHERE site_id = ? GROUP BY 1 ORDER BY 1`,
      args: [SITE]
    });
    expect(rows.rows.map(r => [r.traffic_channel, Number(r.n)])).toEqual([
      [null, 3], ['AI', 1], ['Organic Search', 1], ['Referral', 1]
    ]);
  });

  it('returns channels with Direct from getStats', async () => {
    const stats = await db.getStats(SITE, `${DAY} 00:00:00`, `${DAY} 23:59:59`);
    const channels = Object.fromEntries(stats.channels.map(c => [c.name, c.visitors]));
    expect(channels).toEqual({ AI: 1, 'Organic Search': 1, Referral: 1, Direct: 2 });
    expect(stats.channels.reduce((sum, c) => sum + c.visitors, 0)).toBe(stats.summary.unique_visitors);
  });
});

describe('rebuildChannelRollups', () => {
  const SITE = 'site_backfilltest';
  const RAW_DAY = '2026-11-11';
  const PURGED_DAY = '2026-11-01';

  beforeAll(async () => {
    db = db || await import('../../netlify/functions/lib/turso.js');
    await db.initSchema();
    // Stored before channels existed: traffic_channel is null, no channel rollups.
    const raw = [
      ['a', 'chatgpt.com', null],
      ['b', null, 'www.bing.com'],
      ['b', null, 'www.bing.com'],
      ['c', null, null]
    ];
    for (const [visitor, utmSource, referrer] of raw) {
      await db.turso.execute({
        sql: `INSERT INTO pageviews (timestamp, site_id, identity_hash, session_hash, event_type, page_path, referrer_domain, utm_source)
              VALUES (?, ?, ?, ?, 'pageview', '/', ?, ?)`,
        args: [`${RAW_DAY} 09:00:00`, SITE, visitor, `${visitor}-s`, referrer, utmSource]
      });
    }
    await db.turso.batch([
      { sql: `INSERT INTO daily_rollups (site_id, date, pageviews, unique_visitors) VALUES (?, ?, 4, 3)`, args: [SITE, RAW_DAY] },
      // Purged day: rollups only, no raw events.
      { sql: `INSERT INTO daily_rollups (site_id, date, pageviews, unique_visitors) VALUES (?, ?, 10, 6)`, args: [SITE, PURGED_DAY] },
      { sql: `INSERT INTO dimension_rollups (site_id, date, dimension_type, dimension_value, views, visitors) VALUES (?, ?, 'referrer', 'www.google.com', 4, 3)`, args: [SITE, PURGED_DAY] },
      { sql: `INSERT INTO dimension_rollups (site_id, date, dimension_type, dimension_value, views, visitors) VALUES (?, ?, 'referrer', 'news.example.org', 1, 1)`, args: [SITE, PURGED_DAY] }
    ], 'write');
  });

  it('plans without writing in a dry run', async () => {
    const plan = await db.rebuildChannelRollups(SITE);
    expect(plan).toMatchObject({ dryRun: true, daysFromRaw: 1, daysFromReferrers: 1 });
    expect(plan.visitorsByChannel).toEqual({ AI: 1, 'Organic Search': 4, Referral: 1 });
    const stored = await db.turso.execute({
      sql: `SELECT COUNT(*) AS n FROM dimension_rollups WHERE site_id = ? AND dimension_type = 'channel'`, args: [SITE]
    });
    expect(Number(stored.rows[0].n)).toBe(0);
  });

  it('fills traffic_channel and writes channel rollups per day, idempotently', async () => {
    await db.rebuildChannelRollups(SITE, { dryRun: false });
    await db.rebuildChannelRollups(SITE, { dryRun: false });

    const filled = await db.turso.execute({
      sql: `SELECT identity_hash, traffic_channel FROM pageviews WHERE site_id = ? ORDER BY id`, args: [SITE]
    });
    expect(filled.rows.map(r => r.traffic_channel)).toEqual(['AI', 'Organic Search', 'Organic Search', null]);

    const rollups = await db.turso.execute({
      sql: `SELECT date, dimension_value AS channel, views, visitors FROM dimension_rollups
            WHERE site_id = ? AND dimension_type = 'channel' ORDER BY date, channel`,
      args: [SITE]
    });
    expect(rollups.rows.map(r => [r.date, r.channel, Number(r.views), Number(r.visitors)])).toEqual([
      [PURGED_DAY, 'Organic Search', 4, 3],
      [PURGED_DAY, 'Referral', 1, 1],
      [RAW_DAY, 'AI', 1, 1],
      [RAW_DAY, 'Organic Search', 2, 1]
    ]);

    const stats = await db.getStats(SITE, `${PURGED_DAY} 00:00:00`, `${RAW_DAY} 23:59:59`);
    const channels = Object.fromEntries(stats.channels.map(c => [c.name, c.visitors]));
    expect(channels).toEqual({ 'Organic Search': 4, AI: 1, Referral: 1, Direct: 3 });
  });
});
