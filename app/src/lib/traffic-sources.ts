// Traffic source naming for the site dashboard's Sources tab.
//
// Sources come from the stats API as referrer hostnames (e.g. "www.google.com").
// Visitors with no referrer are "Direct": unique visitors minus referred visitors.
// Marketing channels are classified server-side (netlify/functions/lib/channels.js)
// and arrive as stats.channels.
//
// Matching rule (matchesHost): a token containing a dot is a domain and matches
// the host itself or any subdomain ("t.co" matches "t.co", not "reddit.com");
// a token without a dot is a brand and matches one whole hostname label
// ("google" matches "www.google.co.uk", "ask" does not match "taskade.com").

export const DIRECT = 'Direct'

export interface SourceRow {
  name: string
  visitors: number
  views: number
}

function normalizeHost(value: string): string {
  return (value || '').trim().toLowerCase().replace(/\.$/, '')
}

export function matchesHost(host: string, token: string): boolean {
  const h = normalizeHost(host)
  if (!h) return false
  if (token.includes('.')) return h === token || h.endsWith('.' + token)
  return h.split('.').includes(token)
}

function matchesAny(host: string, tokens: string[]): boolean {
  return tokens.some(token => matchesHost(host, token))
}

export function isDirect(source: string): boolean {
  const s = normalizeHost(source)
  return s === '' || s === 'direct' || s === '(direct)'
}

// AI assistants by name. Checked before search engines: some live on a search
// engine's domain (gemini.google.com, copilot.microsoft.com), and the Channels
// tab counts them as AI (netlify/functions/lib/channels.js).
const AI_SOURCES: [string, string[]][] = [
  ['ChatGPT', ['chatgpt', 'openai']],
  ['Gemini', ['gemini', 'bard']],
  ['Perplexity', ['perplexity']],
  ['Claude', ['claude', 'anthropic']],
  ['Copilot', ['copilot']],
  ['DeepSeek', ['deepseek']],
  ['You.com', ['you.com']],
  ['Phind', ['phind']],
  ['Poe', ['poe.com']],
]

// Display name and icon key for a referrer host. Hosts of the same service
// (google.com, www.google.co.uk) share a name so they can be merged.
export function sourceDisplay(referrer: string): { name: string; iconKey: string } {
  if (isDirect(referrer)) return { name: DIRECT, iconKey: 'direct' }
  const ai = AI_SOURCES.find(([, tokens]) => matchesAny(referrer, tokens))
  if (ai) return { name: ai[0], iconKey: 'direct' }
  if (matchesHost(referrer, 'google')) return { name: 'Google', iconKey: 'google' }
  if (matchesAny(referrer, ['twitter', 't.co', 'x.com'])) return { name: 'Twitter', iconKey: 'twitter' }
  if (matchesAny(referrer, ['facebook', 'fb.com', 'fb.me'])) return { name: 'Facebook', iconKey: 'facebook' }
  if (matchesAny(referrer, ['linkedin', 'lnkd.in'])) return { name: 'LinkedIn', iconKey: 'linkedin' }
  if (matchesHost(referrer, 'reddit')) return { name: 'Reddit', iconKey: 'reddit' }
  if (matchesHost(referrer, 'news.ycombinator.com')) return { name: 'Hacker News', iconKey: 'hackernews' }
  return { name: referrer, iconKey: 'direct' }
}

// Referrer rows plus a Direct row for visitors without a referrer.
export function withDirect(sources: SourceRow[], uniqueVisitors: number): SourceRow[] {
  const referred = sources.reduce((sum, s) => sum + (s.visitors || 0), 0)
  const direct = Math.max(0, (uniqueVisitors || 0) - referred)
  return direct > 0 ? [{ name: DIRECT, visitors: direct, views: 0 }, ...sources] : [...sources]
}

// Sources by display name, merged and sorted by visitors (largest first).
export function buildTrafficSources(sources: SourceRow[], uniqueVisitors: number) {
  const merged = new Map<string, { name: string; iconKey: string; visitors: number; views: number }>()
  for (const row of withDirect(sources, uniqueVisitors)) {
    const { name, iconKey } = sourceDisplay(row.name)
    const entry = merged.get(name) || { name, iconKey, visitors: 0, views: 0 }
    entry.visitors += row.visitors || 0
    entry.views += row.views || 0
    merged.set(name, entry)
  }
  return Array.from(merged.values()).sort((a, b) => b.visitors - a.visitors || a.name.localeCompare(b.name))
}
