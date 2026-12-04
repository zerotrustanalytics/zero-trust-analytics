import { describe, it, expect } from 'vitest'
import {
  matchesHost,
  sourceDisplay,
  buildTrafficSources,
} from '@/lib/traffic-sources'

describe('matchesHost', () => {
  it('matches domain tokens only on the host or a subdomain', () => {
    expect(matchesHost('t.co', 't.co')).toBe(true)
    expect(matchesHost('reddit.com', 't.co')).toBe(false)
    expect(matchesHost('microsoft.com', 't.co')).toBe(false)
    expect(matchesHost('www.x.com', 'x.com')).toBe(true)
    expect(matchesHost('box.com', 'x.com')).toBe(false)
  })

  it('matches brand tokens on a whole hostname label', () => {
    expect(matchesHost('www.google.co.uk', 'google')).toBe(true)
    expect(matchesHost('googleblog.example', 'google')).toBe(false)
    expect(matchesHost('taskade.com', 'ask.com')).toBe(false)
  })
})

describe('sourceDisplay', () => {
  it('names services and leaves other hosts as-is', () => {
    expect(sourceDisplay('www.google.de').name).toBe('Google')
    expect(sourceDisplay('t.co').name).toBe('Twitter')
    expect(sourceDisplay('reddit.com').name).toBe('Reddit')
    expect(sourceDisplay('microsoft.com').name).toBe('microsoft.com')
    expect(sourceDisplay('news.ycombinator.com').name).toBe('Hacker News')
  })

  it('names AI assistants, even on a search engine domain', () => {
    expect(sourceDisplay('gemini.google.com').name).toBe('Gemini')
    expect(sourceDisplay('chatgpt.com').name).toBe('ChatGPT')
    expect(sourceDisplay('www.perplexity.ai').name).toBe('Perplexity')
    expect(sourceDisplay('com.google.android.googlequicksearchbox').name).toBe('Google')
  })

  it('merges app referrers into their service', () => {
    expect(sourceDisplay('com.reddit.frontpage').name).toBe('Reddit')
  })
})

// Shaped like the production dashboard: 1764 unique visitors, 1088 referred.
const sources = [
  { name: 'www.google.com', visitors: 600, views: 900 },
  { name: 'github.com', visitors: 152, views: 200 },
  { name: 't.co', visitors: 105, views: 150 },
  { name: 'www.google.co.uk', visitors: 85, views: 100 },
  { name: 'www.bing.com', visitors: 34, views: 40 },
  { name: 'chatgpt.com', visitors: 4, views: 5 },
  { name: 'news.example.org', visitors: 22, views: 30 },
  { name: 'duckduckgo.com', visitors: 57, views: 60 },
  { name: 'www.reddit.com', visitors: 29, views: 35 },
]
const uniqueVisitors = 1764

describe('buildTrafficSources', () => {
  it('merges hosts of the same service and sorts Direct in by visitors', () => {
    const rows = buildTrafficSources(sources, uniqueVisitors)
    expect(rows.slice(0, 3).map(r => [r.name, r.visitors])).toEqual([
      ['Google', 685],
      ['Direct', 676],
      ['github.com', 152],
    ])
    expect(rows.filter(r => r.name === 'Google')).toHaveLength(1)
  })

  it('adds no Direct row when referrers cover every visitor', () => {
    const rows = buildTrafficSources([{ name: 'github.com', visitors: 10, views: 10 }], 5)
    expect(rows.map(r => r.name)).toEqual(['github.com'])
  })
})
