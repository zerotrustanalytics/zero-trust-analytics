/**
 * TRAFFIC CHANNELS
 * ================
 * The marketing channel of a pageview, from its referrer and UTM tags
 * together. Classified at ingest and stored in pageviews.traffic_channel, then
 * rolled up as the 'channel' dimension.
 *
 * Only pageviews that carry acquisition data (a referrer or a UTM tag) get a
 * channel. The tracker drops same-site referrers, so those are the landing
 * pageviews; later pages of the visit carry neither and get null. "Direct" is
 * not stored: it is unique visitors minus visitors with a channel, the same
 * way the dashboard derives Direct from referrers.
 *
 * Matching (matchesHost): a token containing a dot is a domain and matches the
 * value itself or a subdomain ("t.co" matches "t.co", not "reddit.com"); a
 * token without a dot is a brand and matches one whole dot-separated label
 * ("google" matches "www.google.co.uk" and utm_source "Google", but "ask"
 * would not match "taskade.com").
 */

export const SEARCH_ENGINES = ['google', 'bing', 'yahoo', 'duckduckgo', 'baidu', 'yandex', 'ecosia', 'ask.com', 'startpage', 'kagi', 'search.brave.com'];

export const SOCIAL_NETWORKS = ['facebook', 'fb.com', 'fb.me', 'twitter', 't.co', 'x.com', 'linkedin', 'lnkd.in', 'instagram', 'pinterest', 'reddit', 'tiktok', 'youtube', 'snapchat', 'tumblr', 'whatsapp', 'telegram', 'discord', 'mastodon', 'threads', 'bsky.app'];

export const AI_PLATFORMS = ['chatgpt', 'openai', 'perplexity', 'claude', 'anthropic', 'bard', 'gemini', 'copilot', 'deepseek', 'you.com', 'phind', 'poe.com'];

export const EMAIL_SERVICES = ['mail', 'email', 'newsletter', 'mailchimp', 'sendgrid', 'constantcontact', 'hubspot', 'klaviyo', 'campaign-archive'];

const PAID_SEARCH_MEDIUMS = ['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'paid-search'];
const PAID_SOCIAL_MEDIUMS = ['paid_social', 'paidsocial', 'social_paid', 'paid-social'];
const SOCIAL_MEDIUMS = ['social', 'social-network', 'social_network', 'social-media', 'social_media', 'sm'];
const ORGANIC_MEDIUMS = ['organic'];
const EMAIL_MEDIUMS = ['email', 'e-mail', 'e_mail', 'newsletter'];
const DISPLAY_MEDIUMS = ['display', 'banner', 'cpm'];
const AFFILIATE_MEDIUMS = ['affiliate', 'affiliates'];
const REFERRAL_MEDIUMS = ['referral'];

export const CHANNELS = ['AI', 'Paid Search', 'Paid Social', 'Organic Search', 'Organic Social', 'Email', 'Display', 'Affiliates', 'Referral'];

function clean(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : '';
}

export function matchesHost(value, token) {
  const v = clean(value);
  if (!v) return false;
  if (token.includes('.')) return v === token || v.endsWith('.' + token);
  return v.split('.').includes(token);
}

function matchesAny(value, tokens) {
  return tokens.some(token => matchesHost(value, token));
}

/**
 * Channel for one pageview, or null when it carries no acquisition data
 * (direct traffic, or a later page of the visit).
 *
 * utm_medium, when set, decides paid/email/display/affiliate. Otherwise the
 * named source (utm_source, else the referrer host) decides: AI, search,
 * social, email, else Referral. AI wins whenever either value names an AI
 * platform, since ChatGPT and others tag links with utm_source but often send
 * no referrer.
 */
export function classifyChannel({ referrer, utmSource, utmMedium } = {}) {
  const ref = clean(referrer);
  const src = clean(utmSource);
  const med = clean(utmMedium);
  if (!ref && !src && !med) return null;

  const named = [src, ref].filter(Boolean);
  const isAny = (tokens) => named.some(v => matchesAny(v, tokens));

  if (isAny(AI_PLATFORMS)) return 'AI';

  const isSocial = isAny(SOCIAL_NETWORKS);
  if (PAID_SOCIAL_MEDIUMS.includes(med) || (isSocial && PAID_SEARCH_MEDIUMS.includes(med))) return 'Paid Social';
  if (PAID_SEARCH_MEDIUMS.includes(med)) return 'Paid Search';
  if (EMAIL_MEDIUMS.includes(med)) return 'Email';
  if (DISPLAY_MEDIUMS.includes(med)) return 'Display';
  if (AFFILIATE_MEDIUMS.includes(med)) return 'Affiliates';
  if (SOCIAL_MEDIUMS.includes(med)) return 'Organic Social';
  if (ORGANIC_MEDIUMS.includes(med) && isAny(SEARCH_ENGINES)) return 'Organic Search';
  if (REFERRAL_MEDIUMS.includes(med)) return 'Referral';

  if (isAny(SEARCH_ENGINES)) return 'Organic Search';
  if (isSocial) return 'Organic Social';
  if (isAny(EMAIL_SERVICES)) return 'Email';
  if (named.some(v => v.includes('affiliate'))) return 'Affiliates';
  return 'Referral';
}
