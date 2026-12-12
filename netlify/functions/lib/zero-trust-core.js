/**
 * ZERO TRUST CORE
 * ================
 * Reusable zero-trust primitives for any ZT product.
 *
 * Products using this:
 * - ZT Analytics (visitor tracking)
 * - ZT Voting (ballot verification)
 * - ZT Forms (anonymous submissions)
 * - ZT Surveys (anonymous feedback)
 */

import crypto from 'crypto';

// Daily salt rotates at midnight UTC
function getDailySalt(secret) {
  const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  return crypto.createHmac('sha256', secret).update(today).digest('hex');
}

/**
 * Generate an unlinkable identity hash
 * - Same person = same hash within a day
 * - Different day = different hash (unlinkable)
 * - No way to reverse to original IP/UA
 *
 * @param {string} ip - IP address (never stored)
 * @param {string} userAgent - User agent (never stored)
 * @param {string} secret - Server-side secret
 * @returns {string} - 64-char hex hash
 */
function createIdentityHash(ip, userAgent, secret) {
  const salt = getDailySalt(secret);
  const input = `${ip}|${userAgent}|${salt}`;
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Generate a session hash
 * - Unique per session
 * - Not linkable to identity
 *
 * @returns {string} - 32-char hex hash
 */
function createSessionHash() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Parse device info from User-Agent
 * Returns only categorical data, not fingerprinting details
 *
 * @param {string} userAgent
 * @returns {object} - { device, browser, os }
 */
function parseContext(userAgent) {
  const ua = userAgent || '';

  // Device type (categorical only)
  let device = 'desktop';
  if (/Mobile|Android|iPhone|iPad/i.test(ua)) {
    device = /iPad|Tablet/i.test(ua) ? 'tablet' : 'mobile';
  }

  // Browser (name only, no version fingerprinting)
  let browser = 'other';
  if (/Firefox/i.test(ua)) browser = 'firefox';
  else if (/Edg/i.test(ua)) browser = 'edge';
  else if (/Chrome/i.test(ua)) browser = 'chrome';
  else if (/Safari/i.test(ua)) browser = 'safari';
  else if (/Opera|OPR/i.test(ua)) browser = 'opera';

  // OS (name only)
  let os = 'other';
  if (/Windows/i.test(ua)) os = 'windows';
  else if (/Mac OS/i.test(ua)) os = 'macos';
  else if (/Linux/i.test(ua)) os = 'linux';
  else if (/Android/i.test(ua)) os = 'android';
  else if (/iOS|iPhone|iPad/i.test(ua)) os = 'ios';

  return { device, browser, os };
}

/**
 * Extract geo data from request headers (Netlify/Cloudflare)
 * Uses edge-provided geo, never does IP lookup
 *
 * @param {object} headers - Request headers
 * @returns {object} - { country, region, regionCode, city, latitude, longitude }
 */
function parseGeo(headers) {
  return {
    country: headers['x-country'] || headers['cf-ipcountry'] || 'unknown',
    region: headers['x-nf-client-connection-region'] || headers['cf-region'] || 'unknown',
    regionCode: headers['x-region-code'] || headers['cf-region-code'] || '',
    city: headers['x-city'] || headers['cf-ipcity'] || '',
    latitude: coordinate(headers['x-latitude'] || headers['cf-iplatitude'], 90),
    longitude: coordinate(headers['x-longitude'] || headers['cf-iplongitude'], 180)
  };
}

// One decimal place (~11 km): enough to place a city on a world map, too
// coarse to point at anyone.
const COORDINATE_PRECISION = 10;

function coordinate(value, limit) {
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  return Math.round(n * COORDINATE_PRECISION) / COORDINATE_PRECISION;
}

/**
 * Where a city label sits on the map, or null. Stored per city (not per
 * visit) in city_locations, so it says nothing about who visited.
 *
 * @param {object} geo - parseGeo() result
 * @returns {{label: string, lat: number, lon: number} | null}
 */
function cityPoint(geo) {
  const label = cityLabel(geo);
  if (!label || geo.latitude === null || geo.longitude === null) return null;
  return { label, lat: geo.latitude, lon: geo.longitude };
}

// Region codes worth showing next to a city ("CA", "ON", "ENG"); numeric
// subdivision codes ("13" = Tokyo) read worse than the region's name.
const READABLE_REGION_CODE = /^[A-Z]{1,3}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;

/**
 * A city's label for the Cities table: "Rocklin, CA, US". Bare city names
 * are ambiguous (Portland, OR vs ME), so the region and country go with it.
 *
 * @param {object} geo - parseGeo() result
 * @returns {string} - '' when the city is unknown
 */
function cityLabel({ city, region, regionCode, country } = {}) {
  if (!city) return '';
  const regionPart = READABLE_REGION_CODE.test(regionCode || '')
    ? regionCode
    : (region && region !== 'unknown' && region !== city ? region : '');
  const countryPart = COUNTRY_CODE.test(country || '') ? country : '';
  return [city, regionPart, countryPart].filter(Boolean).join(', ');
}

/**
 * Create a ZT event record ready for storage
 * This is the canonical format for all ZT products
 *
 * @param {object} params
 * @returns {object} - Record ready for storage
 */
function createZTRecord({
  siteId,
  ip,
  userAgent,
  headers,
  secret,
  eventType = 'pageview',
  payload = {},
  meta = {}
}) {
  const context = parseContext(userAgent);
  const geo = parseGeo(headers);

  // Add city to payload for city-level analytics (not stored as separate column)
  const enrichedPayload = {
    ...payload,
    city: cityLabel(geo)
  };

  return {
    timestamp: new Date().toISOString().replace('T', ' ').split('.')[0],
    site_id: siteId,
    identity_hash: createIdentityHash(ip, userAgent, secret),
    session_hash: payload.sessionId || createSessionHash(),
    event_type: eventType,
    payload: JSON.stringify(enrichedPayload),
    context_device: context.device,
    context_browser: context.browser,
    context_os: context.os,
    context_country: geo.country,
    context_region: geo.region,
    meta_is_bounce: meta.isBounce ? 1 : 0,
    meta_duration: meta.duration || 0,
    // Not a pageviews column: ingestEvents files it under city_locations.
    city_point: cityPoint(geo)
  };
}

/**
 * Validate that a record contains no PII
 * Use this before storage as a safety check
 *
 * @param {object} record
 * @returns {boolean}
 */
const PII_PATTERNS = [
  { name: 'IPv4', pattern: /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g },
  { name: 'IPv6', pattern: /\b(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}\b/g }, // Full IPv6 only
  { name: 'Email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
  { name: 'Phone', pattern: /\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g },
];

/**
 * Redact PII-looking substrings from a single client-supplied field.
 * Applied to every field at ingest so a stray email or phone number in a URL
 * path costs one redacted segment rather than the whole event.
 *
 * @param {string} value
 * @returns {string}
 */
function scrubPII(value) {
  let out = String(value);
  for (const { pattern } of PII_PATTERNS) {
    out = out.replace(pattern, '[redacted]');
  }
  return out;
}

/**
 * Whether a browser Origin belongs to a registered site domain: exact match,
 * www variant, or any subdomain (app.example.com for example.com).
 *
 * @param {string|null} origin - Origin request header
 * @param {string} siteDomain - Domain the site was registered with
 * @returns {boolean}
 */
function originMatchesDomain(origin, siteDomain) {
  if (!origin || !siteDomain) return false;
  try {
    const originHost = new URL(origin).hostname.toLowerCase();
    // Compare hostnames only: the origin's port is dropped by URL.hostname, so
    // drop any port on the registered domain too (e.g. localhost:3000).
    const siteHost = siteDomain.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    const bareSite = siteHost.replace(/^www\./, '');
    return originHost === siteHost ||
           originHost === bareSite ||
           originHost.endsWith(`.${bareSite}`);
  } catch {
    return false;
  }
}

function validateNoPII(record) {
  const recordStr = JSON.stringify(record);
  for (const { name, pattern } of PII_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(recordStr)) {
      console.error(`PII pattern matched: ${name}`);
      return false;
    }
  }
  return true;
}

export {
  createIdentityHash,
  createSessionHash,
  parseContext,
  parseGeo,
  cityLabel,
  cityPoint,
  createZTRecord,
  scrubPII,
  originMatchesDomain,
  validateNoPII,
  getDailySalt
};
