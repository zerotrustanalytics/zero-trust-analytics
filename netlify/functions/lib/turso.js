/**
 * TURSO CLIENT - OPTIMIZED
 * ========================
 * Refactored for minimal row reads:
 * - Denormalized columns (no JSON_EXTRACT at read time)
 * - Rollup tables for pre-aggregated stats
 * - Single-pass queries where possible
 * - Redis caching layer for frequently accessed data
 */

import { createClient } from '@libsql/client';
import { Config } from './config.js';
import * as cache from './cache.js';
import { classifyChannel } from './channels.js';

const turso = createClient({
  url: Config.database.url,
  authToken: Config.database.authToken
});

/**
 * Convert BigInt values to numbers
 */
function normalizeRows(rows) {
  return rows.map(row => {
    const normalized = {};
    for (const [key, value] of Object.entries(row)) {
      normalized[key] = typeof value === 'bigint' ? Number(value) : value;
    }
    return normalized;
  });
}

/**
 * Initialize optimized schema
 * - Denormalized columns for common queries
 * - Rollup tables for aggregates
 */
async function initSchema() {
  // Pageviews table - DENORMALIZED (no JSON parsing needed at read time)
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS pageviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      site_id TEXT NOT NULL,
      identity_hash TEXT NOT NULL,
      session_hash TEXT NOT NULL,
      event_type TEXT NOT NULL,

      -- Denormalized from payload (extracted at write time)
      page_path TEXT,
      referrer_domain TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      utm_content TEXT,
      utm_term TEXT,
      city TEXT,
      -- Marketing channel (lib/channels.js); null without referrer/UTM
      traffic_channel TEXT,

      -- Context fields (already denormalized)
      context_device TEXT,
      context_browser TEXT,
      context_os TEXT,
      context_country TEXT,
      context_region TEXT,

      -- Meta fields
      meta_is_bounce INTEGER DEFAULT 0,
      meta_duration INTEGER DEFAULT 0,

      -- Keep original payload for edge cases (but rarely read)
      payload TEXT
    )
  `);

  // Databases created before traffic_channel existed.
  await ensureTrafficChannelColumn();
  await ensureCityLocationsTable();

  // === ROLLUP TABLES ===

  // Daily rollups (updated on each pageview or hourly batch)
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS daily_rollups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      date TEXT NOT NULL,
      pageviews INTEGER DEFAULT 0,
      unique_visitors INTEGER DEFAULT 0,
      sessions INTEGER DEFAULT 0,
      bounces INTEGER DEFAULT 0,
      total_duration INTEGER DEFAULT 0,
      updated_at TEXT,
      UNIQUE(site_id, date)
    )
  `);

  // Page-level rollups
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS page_rollups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      date TEXT NOT NULL,
      page_path TEXT NOT NULL,
      views INTEGER DEFAULT 0,
      visitors INTEGER DEFAULT 0,
      entries INTEGER DEFAULT 0,
      exits INTEGER DEFAULT 0,
      total_duration INTEGER DEFAULT 0,
      UNIQUE(site_id, date, page_path)
    )
  `);

  // Dimension rollups (devices, browsers, countries, etc.)
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS dimension_rollups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      date TEXT NOT NULL,
      dimension_type TEXT NOT NULL,  -- 'device', 'browser', 'os', 'country', 'region', 'city', 'referrer'
      dimension_value TEXT NOT NULL,
      views INTEGER DEFAULT 0,
      visitors INTEGER DEFAULT 0,
      UNIQUE(site_id, date, dimension_type, dimension_value)
    )
  `);

  // UTM rollups
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS utm_rollups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      date TEXT NOT NULL,
      utm_type TEXT NOT NULL,  -- 'source', 'medium', 'campaign', 'content', 'term'
      utm_value TEXT NOT NULL,
      views INTEGER DEFAULT 0,
      visitors INTEGER DEFAULT 0,
      UNIQUE(site_id, date, utm_type, utm_value)
    )
  `);

  // === INDEXES ===

  // Pageviews - optimized for common access patterns
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_pv_site_ts ON pageviews(site_id, timestamp DESC)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_pv_site_date ON pageviews(site_id, DATE(timestamp))`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_pv_site_event_ts ON pageviews(site_id, event_type, timestamp DESC)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_pv_session ON pageviews(session_hash)`);
  // Per-visitor lookups: server-side sessionization and the rollup "first time
  // seen today" checks both filter on (site_id, identity_hash, timestamp).
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_pv_site_identity_ts ON pageviews(site_id, identity_hash, timestamp)`);

  // Rollups - fast lookups
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_daily_site_date ON daily_rollups(site_id, date DESC)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_page_site_date ON page_rollups(site_id, date DESC)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_dim_site_date_type ON dimension_rollups(site_id, date DESC, dimension_type)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_utm_site_date_type ON utm_rollups(site_id, date DESC, utm_type)`);

  // Teams (unchanged)
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      plan TEXT DEFAULT 'free',
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      subscription_status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT
    )
  `);

  await turso.execute(`
    CREATE TABLE IF NOT EXISTS team_members (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT DEFAULT 'member',
      invited_by TEXT,
      invited_at TEXT,
      joined_at TEXT,
      status TEXT DEFAULT 'pending',
      FOREIGN KEY (team_id) REFERENCES teams(id)
    )
  `);

  await turso.execute(`
    CREATE TABLE IF NOT EXISTS monthly_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      month TEXT NOT NULL,
      pageviews INTEGER DEFAULT 0,
      unique_visitors INTEGER DEFAULT 0,
      events INTEGER DEFAULT 0,
      updated_at TEXT,
      UNIQUE(team_id, site_id, month)
    )
  `);

  // Mirror of the site list kept by lib/sites-sync.js (originally for the
  // DigitalOcean track function, which could not read Netlify Blobs).
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS sites_config (
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      user_id TEXT,
      conversion_rules TEXT,
      created_at TEXT,
      updated_at TEXT
    )
  `);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_sites_config_user ON sites_config(user_id)`);

  // All-time bests per site ("high scores"): peak_concurrent, longest_visit,
  // most_pages_visit. Kept up to date at ingest (updateSiteRecords) and
  // backfilled once from raw events (backfillSiteRecords), so they outlive
  // the raw events that set them.
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS site_records (
      site_id TEXT NOT NULL,
      record TEXT NOT NULL,
      value REAL NOT NULL,
      achieved_at TEXT NOT NULL,
      detail TEXT,
      PRIMARY KEY (site_id, record)
    )
  `);

  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_teams_owner ON teams(owner_id)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id)`);
  await turso.execute(`CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id)`);
}

/**
 * Ingest events - extracts JSON fields at write time
 */
function parsePayload(e) {
  try {
    return typeof e.payload === 'string' ? JSON.parse(e.payload) : (e.payload || {});
  } catch {
    return {};
  }
}

// YYYY-MM-DD of a stored timestamp ("YYYY-MM-DD HH:MM:SS" or ISO).
function eventDateOf(e) {
  return e.timestamp.split('T')[0].split(' ')[0];
}

// [start, end) timestamp bounds for a date — a range (unlike DATE(timestamp))
// lets SQLite use the (site_id, identity_hash, timestamp) index.
function dayBounds(date) {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return [`${date} 00:00:00`, `${next.toISOString().split('T')[0]} 00:00:00`];
}

// pageviews.traffic_channel was added after launch. Adding it is idempotent;
// ingest also calls this (once per process) so tracking cannot fail on a
// database whose startup schema init was skipped.
let trafficChannelColumn = null;
function ensureTrafficChannelColumn() {
  if (!trafficChannelColumn) {
    trafficChannelColumn = turso.execute('ALTER TABLE pageviews ADD COLUMN traffic_channel TEXT')
      .catch((err) => {
        if (/duplicate column/i.test(String(err?.message))) return;
        trafficChannelColumn = null; // retry next time
        throw err;
      });
  }
  return trafficChannelColumn;
}

// Where each city label ("Rocklin, CA, US") sits on the world map, to one
// decimal place. Keyed by city, not site or visit: it is geography, holds
// nothing about who visited, and is shared by every site's map.
let cityLocationsTable = null;
function ensureCityLocationsTable() {
  if (!cityLocationsTable) {
    cityLocationsTable = turso.execute(`
      CREATE TABLE IF NOT EXISTS city_locations (
        label TEXT PRIMARY KEY,
        lat REAL NOT NULL,
        lon REAL NOT NULL
      )
    `).catch((err) => {
      cityLocationsTable = null; // retry next time
      throw err;
    });
  }
  return cityLocationsTable;
}

// Upserts for the distinct city points in a batch of records.
function cityLocationStatements(events) {
  const points = new Map();
  for (const e of events) {
    if (e.city_point) points.set(e.city_point.label, e.city_point);
  }
  return [...points.values()].map(({ label, lat, lon }) => ({
    sql: `INSERT INTO city_locations (label, lat, lon) VALUES (?, ?, ?)
          ON CONFLICT(label) DO UPDATE SET lat = excluded.lat, lon = excluded.lon`,
    args: [label, lat, lon]
  }));
}

// SQLite's default limit on ? parameters per statement is 999.
const CITY_LOOKUP_CHUNK = 500;

// Adds lat/lon to each city row that has a known location.
async function withCityLocations(cities) {
  if (cities.length === 0) return cities;
  await ensureCityLocationsTable();
  const located = new Map();
  for (let i = 0; i < cities.length; i += CITY_LOOKUP_CHUNK) {
    const labels = cities.slice(i, i + CITY_LOOKUP_CHUNK).map(c => c.name);
    const result = await turso.execute({
      sql: `SELECT label, lat, lon FROM city_locations WHERE label IN (${labels.map(() => '?').join(', ')})`,
      args: labels
    });
    for (const row of result.rows) located.set(row.label, { lat: Number(row.lat), lon: Number(row.lon) });
  }
  return cities.map(c => (located.has(c.name) ? { ...c, ...located.get(c.name) } : c));
}

// Marketing channel of a pageview's payload, or null (see lib/channels.js).
function channelOf(payload) {
  return classifyChannel({
    referrer: payload.referrer_domain,
    utmSource: payload.utm_source,
    utmMedium: payload.utm_medium
  });
}

// [type, value, column] for each non-empty rollup dimension of a pageview.
function rollupDimensions(e, payload) {
  return [
    ['device', e.context_device, 'context_device'],
    ['browser', e.context_browser, 'context_browser'],
    ['os', e.context_os, 'context_os'],
    ['country', e.context_country, 'context_country'],
    ['region', e.context_region, 'context_region'],
    ['city', payload.city, 'city'],
    ['referrer', payload.referrer_domain, 'referrer_domain'],
    ['channel', channelOf(payload), 'traffic_channel']
  ].filter(([, value]) => value);
}

function rollupUtms(payload) {
  return [
    ['source', payload.utm_source, 'utm_source'],
    ['medium', payload.utm_medium, 'utm_medium'],
    ['campaign', payload.utm_campaign, 'utm_campaign'],
    ['content', payload.utm_content, 'utm_content'],
    ['term', payload.utm_term, 'utm_term']
  ].filter(([, value]) => value);
}

// Every "first time seen today" key a pageview's rollups check (see ingestEvents).
function firstSeenKeys(e) {
  const payload = parsePayload(e);
  const d = eventDateOf(e);
  const keys = [`v|${e.site_id}|${d}|${e.identity_hash}`, `s|${e.site_id}|${d}|${e.session_hash}`];
  if (payload.page_path) keys.push(`p|${e.site_id}|${d}|${payload.page_path}|${e.identity_hash}`);
  for (const [type, value] of rollupDimensions(e, payload)) keys.push(`d|${e.site_id}|${d}|${type}|${value}|${e.identity_hash}`);
  for (const [type, value] of rollupUtms(payload)) keys.push(`u|${e.site_id}|${d}|${type}|${value}|${e.identity_hash}`);
  return keys;
}

/**
 * Server-side sessionization (the tracker stores nothing on the device).
 * Returns the session_hash of this visitor's most recent event on the site if
 * it was within `idleMs`, else null (caller starts a new session). The visitor
 * hash rotates daily, so sessions also end at midnight UTC.
 */
async function findActiveSession(siteId, identityHash, idleMs = 30 * 60 * 1000) {
  const since = new Date(Date.now() - idleMs).toISOString().replace('T', ' ').split('.')[0];
  const result = await turso.execute({
    sql: `SELECT session_hash FROM pageviews
          WHERE site_id = ? AND identity_hash = ? AND timestamp >= ?
          ORDER BY timestamp DESC LIMIT 1`,
    args: [siteId, identityHash, since]
  });
  return result.rows.length > 0 ? result.rows[0].session_hash : null;
}

/**
 * Permanently erase everything stored for one site: raw events, every rollup,
 * usage counters, and its records in the key-value store (the site itself,
 * goals, funnels, alerts, webhooks, shares, annotations, errors, imports…).
 * Used when a soft-deleted site expires and when an account is erased
 * (GDPR Art. 17). Returns per-table counts.
 *
 * KV records are matched by the site ID in the key, or by "siteId":"<id>" in
 * the value (records keyed by their own ID). Site IDs are `site_` + 16 random
 * hex chars, so a substring match cannot hit another site.
 */
const SITE_TABLES = ['pageviews', 'daily_rollups', 'page_rollups', 'dimension_rollups', 'utm_rollups', 'monthly_usage', 'site_records'];

async function purgeSiteData(siteId) {
  if (typeof siteId !== 'string' || !/^site_[A-Za-z0-9_]+$/.test(siteId)) {
    throw new Error('purgeSiteData: invalid site id');
  }
  const results = await turso.batch(
    SITE_TABLES.map((t) => ({ sql: `DELETE FROM ${t} WHERE site_id = ?`, args: [siteId] })),
    'write'
  );
  const deleted = {};
  SITE_TABLES.forEach((t, i) => { deleted[t] = results[i].rowsAffected; });

  try {
    const kv = await turso.execute({
      sql: 'DELETE FROM kv_blobs WHERE instr(key, ?) > 0 OR instr(value, ?) > 0',
      args: [siteId, `"siteId":"${siteId}"`]
    });
    deleted.kv_blobs = kv.rowsAffected;
  } catch (e) {
    // No kv_blobs table: KV lives in Netlify Blobs, not this database.
    if (!/no such table/i.test(String(e?.message))) throw e;
    deleted.kv_blobs = 0;
  }
  return deleted;
}

/**
 * Delete raw events older than `cutoff` ("YYYY-MM-DD HH:MM:SS") for one site.
 * Rollup tables are untouched, so historical charts and totals survive.
 * With dryRun, only counts what would be deleted.
 */
async function purgeEventsBefore(siteId, cutoff, { dryRun = true } = {}) {
  if (dryRun) {
    const result = await turso.execute({
      sql: 'SELECT COUNT(*) AS n FROM pageviews WHERE site_id = ? AND timestamp < ?',
      args: [siteId, cutoff]
    });
    return { siteId, cutoff, dryRun: true, rows: Number(result.rows[0].n) };
  }
  // Chunked so a large backlog never holds the write lock (and blocks ingest)
  // for long.
  let rows = 0;
  for (;;) {
    const result = await turso.execute({
      sql: `DELETE FROM pageviews WHERE id IN (
              SELECT id FROM pageviews WHERE site_id = ? AND timestamp < ? LIMIT 5000)`,
      args: [siteId, cutoff]
    });
    rows += result.rowsAffected;
    if (result.rowsAffected < 5000) break;
  }
  return { siteId, cutoff, dryRun: false, rows };
}

// Distinct site IDs that have raw events stored (for retention sweeps).
async function listSitesWithEvents() {
  const result = await turso.execute('SELECT DISTINCT site_id FROM pageviews');
  return result.rows.map(r => r.site_id);
}

async function ingestEvents(tableName, events) {
  await Promise.all([ensureTrafficChannelColumn(), ensureCityLocationsTable()]);
  const eventsArray = Array.isArray(events) ? events : [events];
  const now = new Date();
  const date = now.toISOString().split('T')[0];

  // Prepare batch insert with denormalized fields
  const insertStatements = eventsArray.map(e => {
    // Parse payload once at write time
    const payload = parsePayload(e);

    return {
      sql: `INSERT INTO ${tableName} (
        timestamp, site_id, identity_hash, session_hash, event_type,
        page_path, referrer_domain, utm_source, utm_medium, utm_campaign, utm_content, utm_term, city,
        traffic_channel,
        context_device, context_browser, context_os, context_country, context_region,
        meta_is_bounce, meta_duration, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        e.timestamp,
        e.site_id,
        e.identity_hash,
        e.session_hash,
        e.event_type,
        // Denormalized fields - extracted from payload
        payload.page_path || null,
        payload.referrer_domain || null,
        payload.utm_source || null,
        payload.utm_medium || null,
        payload.utm_campaign || null,
        payload.utm_content || null,
        payload.utm_term || null,
        payload.city || null,
        e.event_type === 'pageview' ? channelOf(payload) : null,
        // Context
        e.context_device,
        e.context_browser,
        e.context_os,
        e.context_country,
        e.context_region,
        // Meta
        e.meta_is_bounce || 0,
        e.meta_duration || 0,
        // Original payload (for edge cases)
        typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload || {})
      ]
    };
  });

  // Update rollups for pageview events.
  //
  // The "first time seen today?" checks below run AFTER this batch's rows are
  // inserted (same batch() call), so a key appearing n times in the batch
  // already has n rows when its rollup runs. Count it on its first occurrence
  // in the batch only, and only if the DB holds exactly n rows (none from
  // earlier batches). The old `= 1` check never counted a visitor whose first
  // two pageviews of the day arrived in the same batch.
  const pageviewEvents = eventsArray.filter(e => e.event_type === 'pageview');
  const rollupStatements = [];

  const occurrences = new Map();
  for (const e of pageviewEvents) {
    for (const key of firstSeenKeys(e)) occurrences.set(key, (occurrences.get(key) || 0) + 1);
  }
  const counted = new Set();
  // SQL fragment adding 1 when `key` is new today, else 0; `countSql` counts the
  // key's rows for the day and takes `args`.
  function firstSeen(key, countSql, args) {
    if (counted.has(key)) return { sql: '0', args: [] };
    counted.add(key);
    return { sql: `CASE WHEN (${countSql}) = ? THEN 1 ELSE 0 END`, args: [...args, occurrences.get(key)] };
  }

  for (const e of pageviewEvents) {
    const payload = parsePayload(e);
    const eventDate = eventDateOf(e);
    const [dayStart, dayEnd] = dayBounds(eventDate);
    const today = `site_id = ? AND timestamp >= ? AND timestamp < ? AND event_type = 'pageview'`;
    const todayArgs = [e.site_id, dayStart, dayEnd];

    // Daily rollup upsert
    const visitor = firstSeen(`v|${e.site_id}|${eventDate}|${e.identity_hash}`,
      `SELECT COUNT(*) FROM pageviews WHERE ${today} AND identity_hash = ?`, [...todayArgs, e.identity_hash]);
    const session = firstSeen(`s|${e.site_id}|${eventDate}|${e.session_hash}`,
      `SELECT COUNT(*) FROM pageviews WHERE ${today} AND session_hash = ?`, [...todayArgs, e.session_hash]);
    rollupStatements.push({
      sql: `INSERT INTO daily_rollups (site_id, date, pageviews, unique_visitors, sessions, updated_at)
            VALUES (?, ?, 1, 1, 1, ?)
            ON CONFLICT(site_id, date) DO UPDATE SET
              pageviews = pageviews + 1,
              unique_visitors = unique_visitors + ${visitor.sql},
              sessions = sessions + ${session.sql},
              updated_at = ?`,
      args: [e.site_id, eventDate, now.toISOString(), ...visitor.args, ...session.args, now.toISOString()]
    });

    // Page rollup upsert
    if (payload.page_path) {
      const pageVisitor = firstSeen(`p|${e.site_id}|${eventDate}|${payload.page_path}|${e.identity_hash}`,
        `SELECT COUNT(*) FROM pageviews WHERE ${today} AND page_path = ? AND identity_hash = ?`,
        [...todayArgs, payload.page_path, e.identity_hash]);
      rollupStatements.push({
        sql: `INSERT INTO page_rollups (site_id, date, page_path, views, visitors)
              VALUES (?, ?, ?, 1, 1)
              ON CONFLICT(site_id, date, page_path) DO UPDATE SET
                views = views + 1,
                visitors = visitors + ${pageVisitor.sql}`,
        args: [e.site_id, eventDate, payload.page_path, ...pageVisitor.args]
      });
    }

    // Dimension rollups
    for (const [dimType, dimValue, col] of rollupDimensions(e, payload)) {
      const dimVisitor = firstSeen(`d|${e.site_id}|${eventDate}|${dimType}|${dimValue}|${e.identity_hash}`,
        `SELECT COUNT(*) FROM pageviews WHERE ${today} AND ${col} = ? AND identity_hash = ?`,
        [...todayArgs, dimValue, e.identity_hash]);
      rollupStatements.push({
        sql: `INSERT INTO dimension_rollups (site_id, date, dimension_type, dimension_value, views, visitors)
              VALUES (?, ?, ?, ?, 1, 1)
              ON CONFLICT(site_id, date, dimension_type, dimension_value) DO UPDATE SET
                views = views + 1,
                visitors = visitors + ${dimVisitor.sql}`,
        args: [e.site_id, eventDate, dimType, dimValue, ...dimVisitor.args]
      });
    }

    // UTM rollups
    for (const [utmType, utmValue, col] of rollupUtms(payload)) {
      const utmVisitor = firstSeen(`u|${e.site_id}|${eventDate}|${utmType}|${utmValue}|${e.identity_hash}`,
        `SELECT COUNT(*) FROM pageviews WHERE ${today} AND ${col} = ? AND identity_hash = ?`,
        [...todayArgs, utmValue, e.identity_hash]);
      rollupStatements.push({
        sql: `INSERT INTO utm_rollups (site_id, date, utm_type, utm_value, views, visitors)
              VALUES (?, ?, ?, ?, 1, 1)
              ON CONFLICT(site_id, date, utm_type, utm_value) DO UPDATE SET
                views = views + 1,
                visitors = visitors + ${utmVisitor.sql}`,
        args: [e.site_id, eventDate, utmType, utmValue, ...utmVisitor.args]
      });
    }
  }

  // Execute all in a single batch
  await turso.batch([...insertStatements, ...rollupStatements, ...cityLocationStatements(eventsArray)]);

  // High scores. A failure here must not lose the events, which are stored.
  const sessionsBySite = new Map();
  for (const e of eventsArray) {
    if (e.event_type !== 'pageview' && e.event_type !== 'engagement') continue;
    if (!sessionsBySite.has(e.site_id)) sessionsBySite.set(e.site_id, new Set());
    sessionsBySite.get(e.site_id).add(e.session_hash);
  }
  for (const [siteId, sessions] of sessionsBySite) {
    try {
      await updateSiteRecords(siteId, [...sessions], now);
    } catch (err) {
      console.warn('[records] update failed', siteId, err.message);
    }
  }

  // Invalidate cache for affected sites
  const affectedSites = [...new Set(eventsArray.map(e => e.site_id))];
  for (const siteId of affectedSites) {
    cache.invalidateSite(siteId).catch(() => {});
  }

  return { success: true, inserted: eventsArray.length };
}

/**
 * Get stats - OPTIMIZED
 * Reads from rollup tables instead of scanning raw pageviews
 *
 * Before: 17 queries scanning all rows
 * After: 5 queries reading pre-aggregated rollups
 */
/**
 * Number of custom events (everything that is not a pageview) for a site in
 * [startDate, endDate]. Used by goals on the "events" metric.
 */
async function countEvents(siteId, startDate, endDate) {
  const result = await turso.execute({
    sql: `SELECT COUNT(*) as n FROM pageviews
          WHERE site_id = ? AND event_type != 'pageview' AND timestamp >= ? AND timestamp <= ?`,
    args: [siteId, startDate, endDate]
  });
  return Number(result.rows[0]?.n || 0);
}

const CUSTOM_EVENT_GROUP_LIMIT = 500;

/**
 * Custom events in [startDate, endDate], grouped for reporting. Category, label
 * and value live in the payload's event_data, a JSON string written at ingest.
 * `prefix` limits this to names starting with it, so unrelated events can't push
 * a report's own events past the limit. `truncated` says whether any were cut.
 */
async function getCustomEvents(siteId, startDate, endDate, prefix = '') {
  const pattern = `${prefix.replace(/[\\%_]/g, '\\$&')}%`;
  const result = await turso.execute({
    sql: `WITH events AS (
            SELECT event_type AS name, identity_hash,
                   json_extract(payload, '$.event_data') AS event_data
            FROM pageviews
            WHERE site_id = ? AND timestamp >= ? AND timestamp <= ?
              AND event_type NOT IN ('pageview', 'engagement', 'heartbeat')
              AND event_type LIKE ? ESCAPE '\\'
          )
          SELECT name,
                 COALESCE(json_extract(event_data, '$.category'), '') AS category,
                 COALESCE(json_extract(event_data, '$.label'), '') AS label,
                 COUNT(*) AS count,
                 COUNT(DISTINCT identity_hash) AS visitors,
                 AVG(json_extract(event_data, '$.value')) AS avgValue,
                 MAX(json_extract(event_data, '$.value')) AS maxValue
          FROM events
          GROUP BY 1, 2, 3
          ORDER BY count DESC, name
          LIMIT ?`,
    args: [siteId, startDate, endDate, pattern, CUSTOM_EVENT_GROUP_LIMIT + 1]
  });
  const number = (v) => (v === null || v === undefined ? null : Number(v));
  const rows = normalizeRows(result.rows);
  return {
    truncated: rows.length > CUSTOM_EVENT_GROUP_LIMIT,
    events: rows.slice(0, CUSTOM_EVENT_GROUP_LIMIT).map((row) => ({
      name: row.name,
      category: row.category,
      label: row.label,
      count: Number(row.count),
      visitors: Number(row.visitors),
      avgValue: number(row.avgValue),
      maxValue: number(row.maxValue)
    }))
  };
}

async function getStats(siteId, startDate, endDate) {
  const [
    dailyStats,
    pageStats,
    dimensionStats,
    utmStats,
    sessionStats,
    pageFlowStats,
    engagementStats
  ] = await Promise.all([
    // 1. Daily rollups (already aggregated)
    turso.execute({
      sql: `SELECT date, pageviews, unique_visitors, sessions, bounces, total_duration
            FROM daily_rollups
            WHERE site_id = ? AND date >= ? AND date <= ?
            ORDER BY date DESC`,
      args: [siteId, startDate.split(' ')[0], endDate.split(' ')[0]]
    }),

    // 2. Page rollups (top pages, entries, exits)
    turso.execute({
      sql: `SELECT page_path, SUM(views) as views, SUM(visitors) as visitors,
                   SUM(entries) as entries, SUM(exits) as exits, SUM(total_duration) as duration
            FROM page_rollups
            WHERE site_id = ? AND date >= ? AND date <= ?
            GROUP BY page_path
            ORDER BY views DESC
            LIMIT 100`,
      args: [siteId, startDate.split(' ')[0], endDate.split(' ')[0]]
    }),

    // 3. All dimensions in one query
    turso.execute({
      sql: `SELECT dimension_type, dimension_value, SUM(views) as views, SUM(visitors) as visitors
            FROM dimension_rollups
            WHERE site_id = ? AND date >= ? AND date <= ?
            GROUP BY dimension_type, dimension_value
            ORDER BY dimension_type, visitors DESC, views DESC, dimension_value`,
      args: [siteId, startDate.split(' ')[0], endDate.split(' ')[0]]
    }),

    // 4. All UTM params in one query
    turso.execute({
      sql: `SELECT utm_type, utm_value, SUM(views) as views, SUM(visitors) as visitors
            FROM utm_rollups
            WHERE site_id = ? AND date >= ? AND date <= ?
            GROUP BY utm_type, utm_value
            ORDER BY utm_type, visitors DESC, views DESC, utm_value`,
      args: [siteId, startDate.split(' ')[0], endDate.split(' ')[0]]
    }),

    // 5. Sessions, bounces and visit duration, from raw events. A visit lasts
    // the longer of its summed engagement time (what the tracker measured)
    // and the span between its first and last pageview (covers visits whose
    // engagement events never arrived).
    turso.execute({
      sql: `WITH sess AS (
              SELECT session_hash, COUNT(*) AS pv_count,
                     (julianday(MAX(timestamp)) - julianday(MIN(timestamp))) * 86400 AS span
              FROM pageviews
              WHERE site_id = ? AND event_type = 'pageview'
                AND timestamp >= ? AND timestamp <= ?
              GROUP BY session_hash
            ),
            eng AS (
              SELECT session_hash, SUM(meta_duration) AS engaged
              FROM pageviews
              WHERE site_id = ? AND event_type = 'engagement'
                AND timestamp >= ? AND timestamp <= ?
              GROUP BY session_hash
            )
            SELECT COUNT(*) AS total_sessions,
                   SUM(CASE WHEN pv_count = 1 THEN 1 ELSE 0 END) AS bounced_sessions,
                   AVG(MAX(COALESCE(eng.engaged, 0), sess.span)) AS avg_duration
            FROM sess LEFT JOIN eng ON eng.session_hash = sess.session_hash`,
      args: [siteId, startDate, endDate, siteId, startDate, endDate]
    }),

    // 6. Entry and exit pages, from raw pageviews: a session's first pageview
    // is its entry, its last is its exit. `gap` is the time until the
    // session's next pageview, the fallback time-on-page when no engagement
    // event was recorded.
    turso.execute({
      sql: `WITH pv AS (
              SELECT identity_hash, page_path, timestamp,
                     ROW_NUMBER() OVER w AS pos,
                     COUNT(*) OVER (PARTITION BY session_hash) AS session_views,
                     (julianday(LEAD(timestamp) OVER w) - julianday(timestamp)) * 86400 AS gap
              FROM pageviews
              WHERE site_id = ? AND event_type = 'pageview'
                AND timestamp >= ? AND timestamp <= ? AND page_path IS NOT NULL
              WINDOW w AS (PARTITION BY session_hash ORDER BY timestamp, id)
            )
            SELECT page_path,
                   COUNT(*) AS views,
                   SUM(CASE WHEN pos = 1 THEN 1 ELSE 0 END) AS entries,
                   COUNT(DISTINCT CASE WHEN pos = 1 THEN identity_hash END) AS entry_visitors,
                   SUM(CASE WHEN pos = session_views THEN 1 ELSE 0 END) AS exits,
                   COUNT(DISTINCT CASE WHEN pos = session_views THEN identity_hash END) AS exit_visitors,
                   SUM(gap) AS gap_total,
                   COUNT(gap) AS gap_count
            FROM pv
            GROUP BY page_path`,
      args: [siteId, startDate, endDate]
    }),

    // 7. Time on page as measured by the tracker's engagement events.
    turso.execute({
      sql: `SELECT page_path, SUM(meta_duration) AS total, COUNT(*) AS n
            FROM pageviews
            WHERE site_id = ? AND event_type = 'engagement'
              AND timestamp >= ? AND timestamp <= ? AND page_path IS NOT NULL
            GROUP BY page_path`,
      args: [siteId, startDate, endDate]
    })
  ]);

  // Process results
  const daily = normalizeRows(dailyStats.rows);
  const pages = normalizeRows(pageStats.rows);
  const dimensions = normalizeRows(dimensionStats.rows);
  const utms = normalizeRows(utmStats.rows);
  const sessions = normalizeRows(sessionStats.rows)[0] || { total_sessions: 0, bounced_sessions: 0, avg_duration: 0 };
  const flow = normalizeRows(pageFlowStats.rows);

  // Average seconds on each page: the tracker's engagement time where it
  // reported any, else the time until the session's next pageview.
  const engagedByPage = new Map(normalizeRows(engagementStats.rows).map(r => [r.page_path, r]));
  const pageDuration = new Map(flow.map(p => {
    const engaged = engagedByPage.get(p.page_path);
    if (engaged && engaged.n > 0) return [p.page_path, Math.round(engaged.total / engaged.n)];
    return [p.page_path, p.gap_count > 0 ? Math.round(p.gap_total / p.gap_count) : 0];
  }));
  for (const [path, engaged] of engagedByPage) {
    if (!pageDuration.has(path) && engaged.n > 0) pageDuration.set(path, Math.round(engaged.total / engaged.n));
  }

  // Calculate totals from daily rollups
  const totals = daily.reduce((acc, day) => ({
    pageviews: acc.pageviews + (day.pageviews || 0),
    unique_visitors: acc.unique_visitors + (day.unique_visitors || 0),
    sessions: acc.sessions + (day.sessions || 0),
    bounces: acc.bounces + (day.bounces || 0),
    total_duration: acc.total_duration + (day.total_duration || 0)
  }), { pageviews: 0, unique_visitors: 0, sessions: 0, bounces: 0, total_duration: 0 });

  // Group dimensions by type
  const groupByType = (rows, typeField, valueField) => {
    const grouped = {};
    for (const row of rows) {
      const type = row[typeField];
      if (!grouped[type]) grouped[type] = [];
      grouped[type].push({
        name: row[valueField],
        views: row.views || 0,
        visitors: row.visitors || 0
      });
    }
    return grouped;
  };

  const dimensionsByType = groupByType(dimensions, 'dimension_type', 'dimension_value');
  const cities = await withCityLocations(dimensionsByType.city || []);
  const utmsByType = groupByType(utms, 'utm_type', 'utm_value');

  // Build response (same format as before for compatibility)
  const totalSessions = sessions.total_sessions || 0;
  const bouncedSessions = sessions.bounced_sessions || 0;

  return {
    summary: {
      pageviews: totals.pageviews,
      unique_visitors: totals.unique_visitors,
      sessions: totalSessions,
      bounce_rate: totalSessions > 0 ? Math.round((bouncedSessions / totalSessions) * 100) : 0,
      // Average visit (session) length in seconds.
      avg_duration: Math.round(sessions.avg_duration || 0),
      views_per_visit: totalSessions > 0 ? Math.round((totals.pageviews / totalSessions) * 10) / 10 : 0
    },
    daily,
    // New array format. `duration` is average seconds on the page.
    topPages: pages.map(p => ({
      name: p.page_path, views: p.views, visitors: p.visitors, duration: pageDuration.get(p.page_path) || 0
    })),
    // `views` = entrances (sessions that started on the page).
    entryPages: flow.filter(p => p.entries > 0)
      .sort((a, b) => b.entries - a.entries || a.page_path.localeCompare(b.page_path))
      .slice(0, 100)
      .map(p => ({
        name: p.page_path, views: p.entries, entries: p.entries, visitors: p.entry_visitors,
        duration: pageDuration.get(p.page_path) || 0
      })),
    // `views` = all pageviews of the page; exitRate = exits / views.
    exitPages: flow.filter(p => p.exits > 0)
      .sort((a, b) => b.exits - a.exits || a.page_path.localeCompare(b.page_path))
      .slice(0, 100)
      .map(p => ({
        name: p.page_path, views: p.views, exits: p.exits, visitors: p.exit_visitors,
        exitRate: Math.round((p.exits / p.views) * 1000) / 10,
        duration: pageDuration.get(p.page_path) || 0
      })),
    // Dimensions
    sources: dimensionsByType.referrer || [],
    channels: channelsWithDirect(dimensionsByType.channel || [], totals.unique_visitors),
    devicesList: dimensionsByType.device || [],
    browsersList: dimensionsByType.browser || [],
    operatingSystems: dimensionsByType.os || [],
    countriesList: dimensionsByType.country || [],
    regions: dimensionsByType.region || [],
    cities,
    // UTM
    utm: {
      sources: utmsByType.source || [],
      mediums: utmsByType.medium || [],
      campaigns: utmsByType.campaign || [],
      contents: utmsByType.content || [],
      terms: utmsByType.term || []
    },
    // Legacy object format (for backward compatibility)
    pages: Object.fromEntries(pages.slice(0, 10).map(p => [p.page_path, p.views])),
    referrers: Object.fromEntries((dimensionsByType.referrer || []).slice(0, 10).map(r => [r.name, r.views])),
    devices: Object.fromEntries((dimensionsByType.device || []).map(d => [d.name, d.visitors])),
    browsers: Object.fromEntries((dimensionsByType.browser || []).slice(0, 10).map(b => [b.name, b.visitors])),
    countries: Object.fromEntries((dimensionsByType.country || []).slice(0, 10).map(c => [c.name, c.visitors]))
  };
}

/**
 * Get realtime stats - OPTIMIZED
 * Uses denormalized columns, no JSON_EXTRACT
 */
async function getRealtime(siteId) {
  const now = new Date();
  const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
  const thirtyMinutesAgo = new Date(now.getTime() - 30 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString().replace('T', ' ').split('.')[0];

  // Single query for all realtime metrics
  const [activeResult, recentResult] = await Promise.all([
    turso.execute({
      sql: `SELECT
              SUM(CASE WHEN timestamp >= ? THEN 1 ELSE 0 END) as pageviews_5min,
              COUNT(DISTINCT CASE WHEN timestamp >= ? THEN identity_hash END) as active_5min,
              COUNT(DISTINCT CASE WHEN timestamp >= ? THEN identity_hash END) as visitors_30min,
              COUNT(DISTINCT CASE WHEN timestamp >= ? THEN identity_hash END) as visitors_today
            FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview' AND timestamp >= ?`,
      args: [fiveMinutesAgo, fiveMinutesAgo, thirtyMinutesAgo, todayStart, siteId, todayStart]
    }),
    // Recent pageviews - uses denormalized columns
    turso.execute({
      sql: `SELECT identity_hash as id, timestamp, page_path as page, referrer_domain as referrer,
                   context_country as country, context_device as device
            FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview'
            ORDER BY timestamp DESC LIMIT 20`,
      args: [siteId]
    })
  ]);

  const active = normalizeRows(activeResult.rows)[0] || {};
  const recent = normalizeRows(recentResult.rows);

  // Where each current visitor is: their latest pageview in the active
  // window, with how their visit has gone so far. No visitor hashes leave
  // the server.
  const nowResult = await turso.execute({
    sql: `WITH latest AS (
            SELECT identity_hash, session_hash, page_path, referrer_domain, context_country,
                   context_device, timestamp,
                   ROW_NUMBER() OVER (PARTITION BY identity_hash ORDER BY timestamp DESC, id DESC) AS rn
            FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview' AND timestamp >= ?
          )
          SELECT l.page_path AS page, l.referrer_domain AS referrer, l.context_country AS country,
                 l.context_device AS device, l.timestamp AS last_seen,
                 (SELECT MIN(timestamp) FROM pageviews s
                   WHERE s.session_hash = l.session_hash AND s.site_id = ? AND s.event_type = 'pageview') AS visit_start,
                 (SELECT COUNT(*) FROM pageviews s
                   WHERE s.session_hash = l.session_hash AND s.site_id = ? AND s.event_type = 'pageview') AS pages
          FROM latest l WHERE rn = 1
          ORDER BY l.timestamp DESC
          LIMIT 200`,
    args: [siteId, fiveMinutesAgo, siteId, siteId]
  });
  const onSiteNow = normalizeRows(nowResult.rows).map(v => ({
    page: v.page || '/',
    referrer: v.referrer || '',
    country: v.country || '',
    device: v.device || '',
    lastSeen: v.last_seen,
    visitStart: v.visit_start || v.last_seen,
    pages: Number(v.pages || 1)
  }));
  const byPage = new Map();
  for (const v of onSiteNow) byPage.set(v.page, (byPage.get(v.page) || 0) + 1);
  const activePages = [...byPage]
    .map(([page, visitors]) => ({ page, visitors }))
    .sort((a, b) => b.visitors - a.visitors || a.page.localeCompare(b.page));

  return {
    active_visitors: active.active_5min || 0,
    on_site_now: onSiteNow,
    active_pages: activePages,
    pageviews_last_5min: active.pageviews_5min || 0,
    last_30_minutes: active.visitors_30min || 0,
    today: active.visitors_today || 0,
    recent_pageviews: recent,
    visitors_per_minute: [],
    traffic_sources: []
  };
}

// A visitor counts as "current" for this long after their last pageview.
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;

function sqlTime(date) {
  return date.toISOString().replace('T', ' ').split('.')[0];
}

// Upsert that only replaces a record the new value beats.
const RECORD_UPSERT = `ON CONFLICT(site_id, record) DO UPDATE SET
  value = excluded.value, achieved_at = excluded.achieved_at, detail = excluded.detail
  WHERE excluded.value > site_records.value`;

// Per-session length and page count, for `sessionFilter` (SQL, with `args`).
// A visit lasts the longer of its summed engagement time and the span from
// its first to its last pageview — the same rule as getStats' avg duration.
function sessionTotalsSql(sessionFilter) {
  return `SELECT session_hash,
                 MAX(COALESCE(SUM(CASE WHEN event_type = 'engagement' THEN meta_duration END), 0),
                     COALESCE((julianday(MAX(CASE WHEN event_type = 'pageview' THEN timestamp END))
                             - julianday(MIN(CASE WHEN event_type = 'pageview' THEN timestamp END))) * 86400, 0)) AS duration,
                 SUM(CASE WHEN event_type = 'pageview' THEN 1 ELSE 0 END) AS pages,
                 MIN(CASE WHEN event_type = 'pageview' THEN timestamp END) AS started,
                 MAX(context_country) AS country
          FROM pageviews
          WHERE site_id = ? AND event_type IN ('pageview', 'engagement') AND ${sessionFilter}
          GROUP BY session_hash`;
}

function recordStatements(siteId, sessionFilter, filterArgs, achievedAt) {
  const detail = `json_object('pages', pages, 'duration', CAST(ROUND(duration) AS INTEGER), 'country', country, 'started', started)`;
  return [
    {
      sql: `INSERT INTO site_records (site_id, record, value, achieved_at, detail)
            SELECT ?, 'longest_visit', ROUND(duration), ${achievedAt === null ? 'started' : '?'}, ${detail}
            FROM (${sessionTotalsSql(sessionFilter)}) WHERE duration > 0 AND pages > 0
            ORDER BY duration DESC LIMIT 1
            ${RECORD_UPSERT}`,
      args: [siteId, ...(achievedAt === null ? [] : [achievedAt]), siteId, ...filterArgs]
    },
    {
      sql: `INSERT INTO site_records (site_id, record, value, achieved_at, detail)
            SELECT ?, 'most_pages_visit', pages, ${achievedAt === null ? 'started' : '?'}, ${detail}
            FROM (${sessionTotalsSql(sessionFilter)}) WHERE pages > 0
            ORDER BY pages DESC, duration DESC LIMIT 1
            ${RECORD_UPSERT}`,
      args: [siteId, ...(achievedAt === null ? [] : [achievedAt]), siteId, ...filterArgs]
    }
  ];
}

/**
 * Raise a site's records after an ingest: visitors on the site right now, and
 * the visits (`sessionHashes`) the ingested events belong to.
 */
async function updateSiteRecords(siteId, sessionHashes, now = new Date()) {
  const at = sqlTime(now);
  const statements = [{
    sql: `INSERT INTO site_records (site_id, record, value, achieved_at, detail)
          SELECT ?, 'peak_concurrent', n, ?, NULL FROM (
            SELECT COUNT(DISTINCT identity_hash) AS n FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview' AND timestamp >= ?
          ) WHERE n > 0
          ${RECORD_UPSERT}`,
    args: [siteId, at, siteId, sqlTime(new Date(now.getTime() - ACTIVE_WINDOW_MS))]
  }];
  if (sessionHashes.length > 0) {
    const placeholders = sessionHashes.map(() => '?').join(', ');
    statements.push(...recordStatements(siteId, `session_hash IN (${placeholders})`, sessionHashes, at));
  }
  await turso.batch(statements, 'write');
}

/**
 * Work a site's records out from all of its stored raw events, once (a
 * 'backfilled' row marks it done). Records set before then come from here;
 * later ones from updateSiteRecords. Peak concurrency is the most distinct
 * visitors with a pageview in any 5-minute window ending at a pageview.
 */
async function backfillSiteRecords(siteId) {
  const windowSeconds = ACTIVE_WINDOW_MS / 1000;
  await turso.batch([
    {
      sql: `INSERT INTO site_records (site_id, record, value, achieved_at, detail)
            SELECT ?, 'peak_concurrent', n, at, NULL FROM (
              SELECT a.timestamp AS at, COUNT(DISTINCT b.identity_hash) AS n
              FROM pageviews a
              JOIN pageviews b ON b.site_id = a.site_id AND b.event_type = 'pageview'
                AND b.timestamp >= datetime(a.timestamp, '-${windowSeconds} seconds') AND b.timestamp <= a.timestamp
              WHERE a.site_id = ? AND a.event_type = 'pageview'
              GROUP BY a.id
              ORDER BY n DESC, a.timestamp ASC LIMIT 1
            ) WHERE n > 0
            ${RECORD_UPSERT}`,
      args: [siteId, siteId]
    },
    ...recordStatements(siteId, '1 = 1', [], null),
    {
      sql: `INSERT OR IGNORE INTO site_records (site_id, record, value, achieved_at) VALUES (?, 'backfilled', 1, ?)`,
      args: [siteId, sqlTime(new Date())]
    }
  ], 'write');
}

/**
 * A site's all-time bests, for the dashboard. Best days come from the daily
 * rollups, which keep the full history.
 */
async function getSiteRecords(siteId) {
  const read = () => turso.execute({
    sql: `SELECT record, value, achieved_at, detail FROM site_records WHERE site_id = ?`,
    args: [siteId]
  });
  let rows = normalizeRows((await read()).rows);
  if (!rows.some(r => r.record === 'backfilled')) {
    await backfillSiteRecords(siteId);
    rows = normalizeRows((await read()).rows);
  }
  const [bestVisitors, bestPageviews] = await Promise.all([
    turso.execute({
      sql: `SELECT date, unique_visitors AS n FROM daily_rollups WHERE site_id = ? AND unique_visitors > 0
            ORDER BY unique_visitors DESC, date ASC LIMIT 1`,
      args: [siteId]
    }),
    turso.execute({
      sql: `SELECT date, pageviews AS n FROM daily_rollups WHERE site_id = ? AND pageviews > 0
            ORDER BY pageviews DESC, date ASC LIMIT 1`,
      args: [siteId]
    })
  ]);

  const record = (name) => {
    const row = rows.find(r => r.record === name);
    if (!row) return null;
    let detail = null;
    try { detail = row.detail ? JSON.parse(row.detail) : null; } catch { /* ignore */ }
    return { value: Number(row.value), at: row.achieved_at, ...(detail ? { detail } : {}) };
  };
  const day = (result) => {
    const row = normalizeRows(result.rows)[0];
    return row ? { value: Number(row.n), date: row.date } : null;
  };
  return {
    peakConcurrent: record('peak_concurrent'),
    longestVisit: record('longest_visit'),
    mostPagesVisit: record('most_pages_visit'),
    bestDayVisitors: day(bestVisitors),
    bestDayPageviews: day(bestPageviews)
  };
}

/**
 * Export data - uses denormalized columns
 */
async function exportData(siteId, startDate, endDate, type = 'pageviews', limit = 10000) {
  const queries = {
    pageviews: {
      sql: `SELECT timestamp, page_path, referrer_domain as referrer, context_device as device,
                   context_browser as browser, context_country as country, meta_duration as time_on_page
            FROM pageviews
            WHERE event_type = 'pageview' AND site_id = ? AND timestamp >= ? AND timestamp <= ?
            ORDER BY timestamp DESC LIMIT ?`,
      args: [siteId, startDate, endDate, limit]
    },
    summary: {
      sql: `SELECT date, pageviews, unique_visitors, sessions, bounces
            FROM daily_rollups
            WHERE site_id = ? AND date >= ? AND date <= ?
            ORDER BY date DESC`,
      args: [siteId, startDate.split(' ')[0], endDate.split(' ')[0]]
    }
  };

  const query = queries[type] || queries.pageviews;
  const result = await turso.execute(query);
  return normalizeRows(result.rows);
}

// === MIGRATION HELPER ===

/**
 * Migrate existing data to new schema
 * Run once to populate denormalized columns and rollups
 */
async function migrateExistingData(siteId = null) {
  console.log('[turso] Starting migration...');

  const whereClause = siteId ? 'WHERE site_id = ?' : '';
  const whereArgs = siteId ? [siteId] : [];

  // 1. Add new columns if they don't exist (safe to run multiple times)
  const newColumns = [
    'page_path TEXT',
    'referrer_domain TEXT',
    'utm_source TEXT',
    'utm_medium TEXT',
    'utm_campaign TEXT',
    'utm_content TEXT',
    'utm_term TEXT',
    'city TEXT'
  ];

  for (const col of newColumns) {
    const colName = col.split(' ')[0];
    try {
      await turso.execute(`ALTER TABLE pageviews ADD COLUMN ${col}`);
      console.log(`[turso] Added column: ${colName}`);
    } catch (e) {
      // Column likely already exists
    }
  }

  // 2. Populate denormalized columns from existing payload
  await turso.execute({
    sql: `UPDATE pageviews SET
      page_path = JSON_EXTRACT(payload, '$.page_path'),
      referrer_domain = JSON_EXTRACT(payload, '$.referrer_domain'),
      utm_source = JSON_EXTRACT(payload, '$.utm_source'),
      utm_medium = JSON_EXTRACT(payload, '$.utm_medium'),
      utm_campaign = JSON_EXTRACT(payload, '$.utm_campaign'),
      utm_content = JSON_EXTRACT(payload, '$.utm_content'),
      utm_term = JSON_EXTRACT(payload, '$.utm_term'),
      city = JSON_EXTRACT(payload, '$.city')
    ${whereClause}`,
    args: whereArgs
  });
  console.log('[turso] Updated denormalized columns');

  // 3. Rebuild rollup tables
  await rebuildRollups(siteId);

  console.log('[turso] Migration complete');
}

/**
 * Channel rows plus Direct: visitors with no channel (no referrer and no UTM
 * tag). Visitor counts are per-day uniques summed over the range, like
 * unique_visitors, so Direct is the remainder. A visitor who arrived two ways
 * in one day counts in both channels, so the remainder floors at 0.
 */
function channelsWithDirect(channelRows, uniqueVisitors) {
  const withChannel = channelRows.reduce((sum, c) => sum + (c.visitors || 0), 0);
  const direct = Math.max(0, (uniqueVisitors || 0) - withChannel);
  const rows = direct > 0 ? [...channelRows, { name: 'Direct', views: 0, visitors: direct }] : [...channelRows];
  return rows.sort((a, b) => b.visitors - a.visitors || a.name.localeCompare(b.name));
}

/**
 * Rebuild rollup tables from pageviews data
 */
async function rebuildRollups(siteId = null) {
  const whereClause = siteId ? 'AND site_id = ?' : '';
  const whereArgs = siteId ? [siteId] : [];

  // Clear existing rollups for this site
  if (siteId) {
    await turso.batch([
      { sql: `DELETE FROM daily_rollups WHERE site_id = ?`, args: [siteId] },
      { sql: `DELETE FROM page_rollups WHERE site_id = ?`, args: [siteId] },
      { sql: `DELETE FROM dimension_rollups WHERE site_id = ?`, args: [siteId] },
      { sql: `DELETE FROM utm_rollups WHERE site_id = ?`, args: [siteId] }
    ]);
  }

  // Rebuild daily rollups
  await turso.execute({
    sql: `INSERT INTO daily_rollups (site_id, date, pageviews, unique_visitors, sessions, updated_at)
    SELECT site_id, DATE(timestamp) as date,
           COUNT(*) as pageviews,
           COUNT(DISTINCT identity_hash) as unique_visitors,
           COUNT(DISTINCT session_hash) as sessions,
           datetime('now')
    FROM pageviews
    WHERE event_type = 'pageview' ${whereClause}
    GROUP BY site_id, DATE(timestamp)
    ON CONFLICT(site_id, date) DO UPDATE SET
      pageviews = excluded.pageviews,
      unique_visitors = excluded.unique_visitors,
      sessions = excluded.sessions,
      updated_at = excluded.updated_at`,
    args: [...whereArgs]
  });

  // Rebuild page rollups
  await turso.execute({
    sql: `INSERT INTO page_rollups (site_id, date, page_path, views, visitors)
    SELECT site_id, DATE(timestamp) as date, page_path,
           COUNT(*) as views,
           COUNT(DISTINCT identity_hash) as visitors
    FROM pageviews
    WHERE event_type = 'pageview' AND page_path IS NOT NULL ${whereClause}
    GROUP BY site_id, DATE(timestamp), page_path
    ON CONFLICT(site_id, date, page_path) DO UPDATE SET
      views = excluded.views,
      visitors = excluded.visitors`,
    args: [...whereArgs]
  });

  // Rebuild dimension rollups
  // Note: dimension/column names are hardcoded constants, not user input
  await backfillTrafficChannels(siteId);
  const dimensions = ['context_device:device', 'context_browser:browser', 'context_os:os',
                      'context_country:country', 'context_region:region', 'city:city', 'referrer_domain:referrer',
                      'traffic_channel:channel'];

  for (const dim of dimensions) {
    const [col, type] = dim.split(':');
    await turso.execute({
      sql: `INSERT INTO dimension_rollups (site_id, date, dimension_type, dimension_value, views, visitors)
      SELECT site_id, DATE(timestamp) as date, ?, ${col},
             COUNT(*) as views,
             COUNT(DISTINCT identity_hash) as visitors
      FROM pageviews
      WHERE event_type = 'pageview' AND ${col} IS NOT NULL AND ${col} != '' ${whereClause}
      GROUP BY site_id, DATE(timestamp), ${col}
      ON CONFLICT(site_id, date, dimension_type, dimension_value) DO UPDATE SET
        views = excluded.views,
        visitors = excluded.visitors`,
      args: [type, ...whereArgs]
    });
  }

  // Rebuild UTM rollups
  // Note: utm column/type names are hardcoded constants, not user input
  const utmFields = ['utm_source:source', 'utm_medium:medium', 'utm_campaign:campaign',
                     'utm_content:content', 'utm_term:term'];

  for (const utm of utmFields) {
    const [col, type] = utm.split(':');
    await turso.execute({
      sql: `INSERT INTO utm_rollups (site_id, date, utm_type, utm_value, views, visitors)
      SELECT site_id, DATE(timestamp) as date, ?, ${col},
             COUNT(*) as views,
             COUNT(DISTINCT identity_hash) as visitors
      FROM pageviews
      WHERE event_type = 'pageview' AND ${col} IS NOT NULL AND ${col} != '' ${whereClause}
      GROUP BY site_id, DATE(timestamp), ${col}
      ON CONFLICT(site_id, date, utm_type, utm_value) DO UPDATE SET
        views = excluded.views,
        visitors = excluded.visitors`,
      args: [type, ...whereArgs]
    });
  }

  console.log('[turso] Rollups rebuilt');
}

/**
 * Fill pageviews.traffic_channel for stored pageviews that have a referrer or
 * UTM tag but no channel yet (stored before channels existed). Classifies each
 * distinct (referrer, utm_source, utm_medium) once. Returns rows updated.
 */
async function backfillTrafficChannels(siteId = null) {
  await ensureTrafficChannelColumn();
  const siteClause = siteId ? 'AND site_id = ?' : '';
  const siteArgs = siteId ? [siteId] : [];
  const pending = `event_type = 'pageview' AND traffic_channel IS NULL
    AND (COALESCE(referrer_domain, '') != '' OR COALESCE(utm_source, '') != '' OR COALESCE(utm_medium, '') != '')`;

  const combos = await turso.execute({
    sql: `SELECT DISTINCT referrer_domain, utm_source, utm_medium FROM pageviews WHERE ${pending} ${siteClause}`,
    args: siteArgs
  });
  const updates = [];
  for (const row of combos.rows) {
    const channel = classifyChannel({ referrer: row.referrer_domain, utmSource: row.utm_source, utmMedium: row.utm_medium });
    if (!channel) continue;
    updates.push({
      sql: `UPDATE pageviews SET traffic_channel = ?
            WHERE ${pending} ${siteClause}
              AND referrer_domain IS ? AND utm_source IS ? AND utm_medium IS ?`,
      args: [channel, ...siteArgs, row.referrer_domain, row.utm_source, row.utm_medium]
    });
  }
  let rows = 0;
  for (let i = 0; i < updates.length; i += 200) {
    const results = await turso.batch(updates.slice(i, i + 200), 'write');
    rows += results.reduce((sum, r) => sum + r.rowsAffected, 0);
  }
  return rows;
}

/**
 * Rebuild the 'channel' dimension rollups for one site, day by day.
 *
 * A day whose raw pageviews are all still stored (raw count >= the daily
 * rollup's pageviews) is rebuilt from pageviews.traffic_channel, which uses
 * referrer and UTM tags. A day whose raw events were purged by retention (or
 * imported as rollups only) falls back to classifying that day's referrer
 * rollups: no UTM data, and a visitor seen via two referrers of the same
 * channel counts twice, as the dashboard's old client-side channels did.
 *
 * Other rollups are untouched. With dryRun, returns the plan without writing.
 */
async function rebuildChannelRollups(siteId, { dryRun = true } = {}) {
  if (!siteId) throw new Error('rebuildChannelRollups: siteId required');
  if (!dryRun) await backfillTrafficChannels(siteId);

  const [daily, raw, rawChannels, referrers] = await Promise.all([
    turso.execute({ sql: 'SELECT date, pageviews FROM daily_rollups WHERE site_id = ?', args: [siteId] }),
    turso.execute({
      sql: `SELECT DATE(timestamp) AS date, COUNT(*) AS n FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview' GROUP BY DATE(timestamp)`,
      args: [siteId]
    }),
    // In a dry run traffic_channel may not be filled yet: classify in JS.
    turso.execute({
      sql: `SELECT DATE(timestamp) AS date, referrer_domain, utm_source, utm_medium, identity_hash, COUNT(*) AS views
            FROM pageviews
            WHERE site_id = ? AND event_type = 'pageview'
              AND (COALESCE(referrer_domain, '') != '' OR COALESCE(utm_source, '') != '' OR COALESCE(utm_medium, '') != '')
            GROUP BY 1, 2, 3, 4, 5`,
      args: [siteId]
    }),
    turso.execute({
      sql: `SELECT date, dimension_value AS referrer, views, visitors FROM dimension_rollups
            WHERE site_id = ? AND dimension_type = 'referrer'`,
      args: [siteId]
    })
  ]);

  const rawCount = new Map(raw.rows.map(r => [r.date, Number(r.n)]));
  const rollupCount = new Map(daily.rows.map(r => [r.date, Number(r.pageviews)]));
  const allDates = new Set([...rawCount.keys(), ...rollupCount.keys()]);
  const fromRaw = new Set([...allDates].filter(d => (rawCount.get(d) || 0) > 0 && (rawCount.get(d) || 0) >= (rollupCount.get(d) || 0)));

  // date|channel -> { views, visitors }
  const totals = new Map();
  const add = (date, channel, views, visitors) => {
    const key = `${date}|${channel}`;
    const t = totals.get(key) || { date, channel, views: 0, visitors: 0 };
    t.views += views;
    t.visitors += visitors;
    totals.set(key, t);
  };

  const seen = new Set();
  for (const r of rawChannels.rows) {
    if (!fromRaw.has(r.date)) continue;
    const channel = classifyChannel({ referrer: r.referrer_domain, utmSource: r.utm_source, utmMedium: r.utm_medium });
    if (!channel) continue;
    const visitorKey = `${r.date}|${channel}|${r.identity_hash}`;
    add(r.date, channel, Number(r.views), seen.has(visitorKey) ? 0 : 1);
    seen.add(visitorKey);
  }
  for (const r of referrers.rows) {
    if (fromRaw.has(r.date)) continue;
    const channel = classifyChannel({ referrer: r.referrer });
    if (channel) add(r.date, channel, Number(r.views) || 0, Number(r.visitors) || 0);
  }

  const rows = [...totals.values()].sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel));
  const plan = {
    siteId,
    daysFromRaw: fromRaw.size,
    daysFromReferrers: [...allDates].filter(d => !fromRaw.has(d)).length,
    rows: rows.length,
    visitorsByChannel: rows.reduce((acc, r) => ({ ...acc, [r.channel]: (acc[r.channel] || 0) + r.visitors }), {})
  };
  if (dryRun) return { ...plan, dryRun: true };

  await turso.batch([
    { sql: `DELETE FROM dimension_rollups WHERE site_id = ? AND dimension_type = 'channel'`, args: [siteId] },
    ...rows.map(r => ({
      sql: `INSERT INTO dimension_rollups (site_id, date, dimension_type, dimension_value, views, visitors)
            VALUES (?, ?, 'channel', ?, ?, ?)`,
      args: [siteId, r.date, r.channel, r.views, r.visitors]
    }))
  ], 'write');
  cache.invalidateSite(siteId).catch(() => {});
  return { ...plan, dryRun: false };
}

// Debug functions (unchanged)
async function debugGetCount(siteId) {
  const result = await turso.execute({
    sql: `SELECT COUNT(*) as count, MAX(timestamp) as latest FROM pageviews WHERE site_id = ?`,
    args: [siteId]
  });
  return normalizeRows(result.rows)[0] || { count: 0, latest: null };
}

async function debugGetRecent(siteId, limit = 5) {
  const result = await turso.execute({
    sql: `SELECT * FROM pageviews WHERE site_id = ? ORDER BY timestamp DESC LIMIT ?`,
    args: [siteId, limit]
  });
  return normalizeRows(result.rows);
}

// ============================================
// TEAM FUNCTIONS (unchanged - already efficient)
// ============================================

async function createTeam(name, ownerId, ownerEmail, plan = 'free') {
  const teamId = 'team_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
  const memberId = 'member_' + Date.now();
  const now = new Date().toISOString();

  await turso.batch([
    { sql: `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES (?, ?, ?, ?, ?)`, args: [teamId, name, ownerId, plan, now] },
    { sql: `INSERT INTO team_members (id, team_id, user_id, email, role, joined_at, status) VALUES (?, ?, ?, ?, 'admin', ?, 'active')`, args: [memberId, teamId, ownerId, ownerEmail, now] }
  ]);

  return { id: teamId, name, ownerId, plan, createdAt: now };
}

async function getTeam(teamId) {
  const result = await turso.execute({ sql: `SELECT * FROM teams WHERE id = ?`, args: [teamId] });
  return normalizeRows(result.rows)[0] || null;
}

async function getTeamsForUser(userId) {
  const result = await turso.execute({
    sql: `SELECT DISTINCT t.*, tm.role as user_role FROM teams t
          JOIN team_members tm ON t.id = tm.team_id
          WHERE tm.user_id = ? AND tm.status = 'active' ORDER BY t.created_at DESC`,
    args: [userId]
  });
  return normalizeRows(result.rows);
}

async function updateTeam(teamId, updates) {
  const ALLOWED_COLUMNS = ['name', 'plan', 'status', 'stripe_customer_id', 'stripe_subscription_id', 'monthly_limit'];
  const fields = [];
  const args = [];
  for (const [key, value] of Object.entries(updates)) {
    const snakeKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
    if (!ALLOWED_COLUMNS.includes(snakeKey)) {
      console.warn(`[turso] updateTeam: rejected invalid column "${snakeKey}"`);
      continue;
    }
    fields.push(`${snakeKey} = ?`);
    args.push(value);
  }
  if (fields.length === 0) return;
  fields.push('updated_at = ?');
  args.push(new Date().toISOString());
  args.push(teamId);
  await turso.execute({ sql: `UPDATE teams SET ${fields.join(', ')} WHERE id = ?`, args });
}

async function deleteTeam(teamId) {
  await turso.batch([
    { sql: `DELETE FROM team_members WHERE team_id = ?`, args: [teamId] },
    { sql: `DELETE FROM monthly_usage WHERE team_id = ?`, args: [teamId] },
    { sql: `DELETE FROM teams WHERE id = ?`, args: [teamId] }
  ]);
}

async function inviteTeamMember(teamId, email, role, invitedBy) {
  const memberId = 'member_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
  const now = new Date().toISOString();
  await turso.execute({
    sql: `INSERT INTO team_members (id, team_id, user_id, email, role, invited_by, invited_at, status) VALUES (?, ?, '', ?, ?, ?, ?, 'pending')`,
    args: [memberId, teamId, email, role, invitedBy, now]
  });
  return { id: memberId, teamId, email, role, status: 'pending', invitedAt: now };
}

async function acceptTeamInvitation(email, userId) {
  await turso.execute({
    sql: `UPDATE team_members SET user_id = ?, status = 'active', joined_at = ? WHERE email = ? AND status = 'pending'`,
    args: [userId, new Date().toISOString(), email]
  });
}

async function getTeamMembers(teamId) {
  const result = await turso.execute({ sql: `SELECT * FROM team_members WHERE team_id = ? ORDER BY joined_at ASC`, args: [teamId] });
  return normalizeRows(result.rows);
}

async function getPendingInvitations(email) {
  const result = await turso.execute({
    sql: `SELECT tm.*, t.name as team_name FROM team_members tm JOIN teams t ON tm.team_id = t.id WHERE tm.email = ? AND tm.status = 'pending'`,
    args: [email]
  });
  return normalizeRows(result.rows);
}

async function updateTeamMemberRole(memberId, role) {
  await turso.execute({ sql: `UPDATE team_members SET role = ? WHERE id = ?`, args: [role, memberId] });
}

async function removeTeamMember(memberId) {
  await turso.execute({ sql: `DELETE FROM team_members WHERE id = ?`, args: [memberId] });
}

async function isTeamAdmin(teamId, userId) {
  const result = await turso.execute({
    sql: `SELECT role FROM team_members WHERE team_id = ? AND user_id = ? AND status = 'active'`,
    args: [teamId, userId]
  });
  return normalizeRows(result.rows)[0]?.role === 'admin';
}

async function isTeamMember(teamId, userId) {
  const result = await turso.execute({
    sql: `SELECT id FROM team_members WHERE team_id = ? AND user_id = ? AND status = 'active'`,
    args: [teamId, userId]
  });
  return result.rows.length > 0;
}

// Usage functions
function getCurrentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

async function incrementUsage(teamId, siteId, type = 'pageview') {
  return incrementUsageBatch(teamId, siteId, type, 1);
}

async function incrementUsageBatch(teamId, siteId, type = 'pageview', count = 1) {
  if (count <= 0) return;
  const month = getCurrentMonth();
  const now = new Date().toISOString();
  const column = type === 'pageview' ? 'pageviews' : type === 'visitor' ? 'unique_visitors' : 'events';

  await turso.execute({
    sql: `INSERT INTO monthly_usage (team_id, site_id, month, ${column}, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(team_id, site_id, month) DO UPDATE SET ${column} = ${column} + ?, updated_at = ?`,
    args: [teamId, siteId, month, count, now, count, now]
  });
}

// Event types that never count as billable "events" on the monthly quota:
// pageviews are metered separately, and engagement/heartbeat beacons are sent
// automatically alongside pageviews. Keep in step with usage-metrics backfill.
const UNMETERED_EVENT_TYPES = ['pageview', 'engagement', 'heartbeat'];

function isMeteredEvent(eventType) {
  return !UNMETERED_EVENT_TYPES.includes(eventType);
}

/**
 * Rebuild monthly_usage pageviews/events for one month from the pageviews
 * table, which holds every event actually stored. Fixes counters that were
 * over-metered. resolveOwner(siteId) returns the owner's user id (the team_id
 * column); sites it can't resolve are left untouched and listed as skipped.
 */
async function recountMonthlyUsage(resolveOwner, month = null) {
  const targetMonth = month || getCurrentMonth();
  const [year, monthNum] = targetMonth.split('-').map(Number);
  const start = `${targetMonth}-01`;
  const end = `${year + (monthNum === 12 ? 1 : 0)}-${String(monthNum === 12 ? 1 : monthNum + 1).padStart(2, '0')}-01`;
  const unmetered = UNMETERED_EVENT_TYPES.map(() => '?').join(', ');

  const result = await turso.execute({
    sql: `SELECT site_id,
            SUM(CASE WHEN event_type = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
            SUM(CASE WHEN event_type NOT IN (${unmetered}) THEN 1 ELSE 0 END) AS events
          FROM pageviews WHERE timestamp >= ? AND timestamp < ?
          GROUP BY site_id`,
    args: [...UNMETERED_EVENT_TYPES, start, end]
  });

  const now = new Date().toISOString();
  const updated = [];
  const skipped = [];
  for (const row of normalizeRows(result.rows)) {
    const teamId = await resolveOwner(row.site_id);
    if (!teamId) { skipped.push(row.site_id); continue; }
    const pageviews = row.pageviews || 0;
    const events = row.events || 0;
    await turso.execute({
      sql: `INSERT INTO monthly_usage (team_id, site_id, month, pageviews, events, updated_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(team_id, site_id, month) DO UPDATE SET pageviews = ?, events = ?, updated_at = ?`,
      args: [teamId, row.site_id, targetMonth, pageviews, events, now, pageviews, events, now]
    });
    updated.push({ siteId: row.site_id, teamId, pageviews, events });
  }
  return { month: targetMonth, updated, skipped };
}

async function getTeamUsage(teamId, month = null) {
  const targetMonth = month || getCurrentMonth();
  const result = await turso.execute({
    sql: `SELECT SUM(pageviews) as total_pageviews, SUM(unique_visitors) as total_visitors, SUM(events) as total_events
          FROM monthly_usage WHERE team_id = ? AND month = ?`,
    args: [teamId, targetMonth]
  });
  const row = normalizeRows(result.rows)[0];
  return { month: targetMonth, pageviews: row?.total_pageviews || 0, visitors: row?.total_visitors || 0, events: row?.total_events || 0 };
}

async function getTeamUsageBySite(teamId, month = null) {
  const targetMonth = month || getCurrentMonth();
  const result = await turso.execute({
    sql: `SELECT site_id, pageviews, unique_visitors, events, updated_at FROM monthly_usage WHERE team_id = ? AND month = ? ORDER BY pageviews DESC`,
    args: [teamId, targetMonth]
  });
  return normalizeRows(result.rows);
}

async function getTeamUsageHistory(teamId, months = 6) {
  const result = await turso.execute({
    sql: `SELECT month, SUM(pageviews) as total_pageviews, SUM(unique_visitors) as total_visitors, SUM(events) as total_events
          FROM monthly_usage WHERE team_id = ? GROUP BY month ORDER BY month DESC LIMIT ?`,
    args: [teamId, months]
  });
  return normalizeRows(result.rows);
}

async function checkUsageLimit(teamId, limit) {
  const usage = await getTeamUsage(teamId);
  // Every stored event counts toward the plan limit, not just pageviews —
  // otherwise custom/telemetry events grow the DB without bound for free.
  const used = usage.pageviews + usage.events;
  return {
    isWithinLimit: used < limit,
    currentUsage: used,
    limit,
    percentUsed: limit > 0 ? Math.round((used / limit) * 100) : 0,
    remaining: Math.max(0, limit - used)
  };
}

async function getActualUsageFromPageviews(siteIds, month = null) {
  if (!siteIds || siteIds.length === 0) return { month: getCurrentMonth(), pageviews: 0, visitors: 0 };

  const targetMonth = month || getCurrentMonth();
  const startDate = `${targetMonth}-01`;
  const [year, monthNum] = targetMonth.split('-').map(Number);
  const endDate = new Date(year, monthNum, 0).toISOString().split('T')[0];

  // Use daily_rollups instead of scanning pageviews!
  const placeholders = siteIds.map(() => '?').join(', ');
  const result = await turso.execute({
    sql: `SELECT SUM(pageviews) as total_pageviews, SUM(unique_visitors) as unique_visitors
          FROM daily_rollups WHERE site_id IN (${placeholders}) AND date >= ? AND date <= ?`,
    args: [...siteIds, startDate, endDate]
  });

  const row = normalizeRows(result.rows)[0];
  return { month: targetMonth, pageviews: row?.total_pageviews || 0, visitors: row?.unique_visitors || 0 };
}

async function getUsageLimitHitDate(siteIds, limit, month = null) {
  if (!siteIds || siteIds.length === 0 || !limit) return null;

  const targetMonth = month || getCurrentMonth();
  const startDate = `${targetMonth}-01`;
  const [year, monthNum] = targetMonth.split('-').map(Number);
  const endDate = new Date(year, monthNum, 0).toISOString().split('T')[0];
  const placeholders = siteIds.map(() => '?').join(', ');

  // Use daily_rollups instead of pageviews!
  const result = await turso.execute({
    sql: `SELECT date, SUM(pageviews) as daily_count FROM daily_rollups
          WHERE site_id IN (${placeholders}) AND date >= ? AND date <= ?
          GROUP BY date ORDER BY date ASC`,
    args: [...siteIds, startDate, endDate]
  });

  let cumulative = 0;
  for (const row of normalizeRows(result.rows)) {
    cumulative += row.daily_count || 0;
    if (cumulative >= limit) return row.date;
  }
  return null;
}

// === CACHED WRAPPERS ===
// Export cached versions when Redis is configured, otherwise use direct functions

const getStatsCached = cache.cachedGetStats(getStats);
const getRealtimeCached = cache.cachedGetRealtime(getRealtime);

export {
  turso,
  initSchema,
  ingestEvents,
  findActiveSession,
  purgeEventsBefore,
  backfillTrafficChannels,
  rebuildChannelRollups,
  purgeSiteData,
  listSitesWithEvents,
  getStatsCached as getStats,
  countEvents,
  getCustomEvents,
  getRealtimeCached as getRealtime,
  getSiteRecords,
  updateSiteRecords,
  backfillSiteRecords,
  exportData,
  debugGetCount,
  debugGetRecent,
  // Migration
  migrateExistingData,
  rebuildRollups,
  // Teams
  createTeam,
  getTeam,
  getTeamsForUser,
  updateTeam,
  deleteTeam,
  inviteTeamMember,
  acceptTeamInvitation,
  getTeamMembers,
  getPendingInvitations,
  updateTeamMemberRole,
  removeTeamMember,
  isTeamAdmin,
  isTeamMember,
  // Usage
  getCurrentMonth,
  incrementUsage,
  incrementUsageBatch,
  isMeteredEvent,
  recountMonthlyUsage,
  getTeamUsage,
  getTeamUsageBySite,
  getTeamUsageHistory,
  checkUsageLimit,
  getActualUsageFromPageviews,
  getUsageLimitHitDate
};
