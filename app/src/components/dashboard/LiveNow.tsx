'use client'

import { useState } from 'react'
import { countryFlag, countryName } from '@/lib/countries'

export interface OnSiteVisitor {
  page: string
  referrer: string
  country: string
  device: string
  lastSeen: string
  visitStart: string
  pages: number
}

export interface SiteRecord {
  value: number
  at?: string
  date?: string
  detail?: { pages?: number; duration?: number; country?: string | null; started?: string }
}

export interface SiteRecords {
  peakConcurrent: SiteRecord | null
  longestVisit: SiteRecord | null
  mostPagesVisit: SiteRecord | null
  bestDayVisitors: SiteRecord | null
  bestDayPageviews: SiteRecord | null
}

export interface LiveData {
  activeVisitors: number
  onSiteNow?: OnSiteVisitor[]
  activePages?: { page: string; visitors: number }[]
  records?: SiteRecords | null
  timestamp?: string
}

// Stored times are UTC "YYYY-MM-DD HH:MM:SS".
export function parseUtc(ts: string): Date {
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts.replace(' ', 'T') + 'Z')
}

export function formatLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  return `${m}m ${s % 60}s`
}

const VISITORS_SHOWN = 8

export function LiveNow({ data }: { data: LiveData }) {
  const [showAll, setShowAll] = useState(false)
  const visitors = data.onSiteNow || []
  const pages = data.activePages || []
  const now = data.timestamp ? parseUtc(data.timestamp).getTime() : 0
  const busiest = pages[0]?.visitors || 1
  const shown = showAll ? visitors : visitors.slice(0, VISITORS_SHOWN)

  return (
    <section aria-labelledby="live-now-heading" className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-5">
      <div className="flex items-center gap-2 mb-4">
        <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
          {data.activeVisitors > 0 && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>}
          <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${data.activeVisitors > 0 ? 'bg-green-500' : 'bg-gray-300 dark:bg-gray-600'}`}></span>
        </span>
        <h2 id="live-now-heading" className="text-sm font-semibold">Right now</h2>
        <span className="text-sm text-muted-foreground">
          {data.activeVisitors} visitor{data.activeVisitors !== 1 ? 's' : ''} in the last 5 minutes
        </span>
      </div>

      {visitors.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nobody is on the site right now. This updates every 30 seconds.</p>
      ) : (
        <div className="grid md:grid-cols-2 gap-6">
          <div>
            <h3 className="text-xs font-medium text-muted-foreground mb-2">Pages they&apos;re on</h3>
            <ul className="space-y-1.5">
              {pages.map(p => (
                <li key={p.page} className="relative text-sm">
                  <div
                    className="absolute inset-y-0 left-0 rounded bg-green-500/10"
                    style={{ width: `${(p.visitors / busiest) * 100}%` }}
                    aria-hidden="true"
                  />
                  <div className="relative flex items-center justify-between gap-3 px-2 py-1">
                    <span className="truncate text-primary" title={p.page}>{p.page}</span>
                    <span className="font-medium tabular-nums">{p.visitors}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-medium text-muted-foreground mb-2">Who&apos;s here</h3>
            <ul className="divide-y divide-gray-100 dark:divide-gray-700/50">
              {shown.map((v, i) => {
                const onSite = now ? (now - parseUtc(v.visitStart).getTime()) / 1000 : 0
                return (
                  <li key={i} className="py-2 flex items-start gap-3 text-sm">
                    <span className="w-6 text-center text-base leading-5" aria-hidden="true">{countryFlag(v.country) || '·'}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate"><span className="text-primary">{v.page}</span></p>
                      <p className="text-xs text-muted-foreground truncate">
                        {countryName(v.country)}
                        {' · '}{v.pages} page{v.pages !== 1 ? 's' : ''}
                        {onSite >= 1 && <> · {formatLength(onSite)} on site</>}
                        {v.referrer ? <> · from {v.referrer}</> : null}
                        {v.device ? <> · {v.device}</> : null}
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>
            {visitors.length > VISITORS_SHOWN && (
              <button
                onClick={() => setShowAll(s => !s)}
                className="mt-2 text-xs text-primary hover:underline"
              >
                {showAll ? 'Show fewer' : `Show all ${visitors.length}`}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

function formatDay(date: string): string {
  return parseUtc(`${date} 12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

function formatWhen(ts: string): string {
  return parseUtc(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export function SiteRecordsCard({ records, activeVisitors }: { records: SiteRecords; activeVisitors: number }) {
  const peak = records.peakConcurrent
  const peakNow = !!peak && activeVisitors > 0 && activeVisitors >= peak.value
  const rows: { label: string; value: string; note?: string; highlight?: boolean }[] = []

  if (peak) rows.push({
    label: 'Most visitors at once',
    value: peak.value.toLocaleString(),
    note: peakNow ? 'Happening now!' : peak.at ? formatWhen(peak.at) : undefined,
    highlight: peakNow
  })
  if (records.longestVisit) {
    const d = records.longestVisit.detail
    rows.push({
      label: 'Longest visit',
      value: formatLength(records.longestVisit.value),
      note: [
        d?.country ? `${countryFlag(d.country)} ${countryName(d.country)}`.trim() : null,
        d?.pages ? `${d.pages} page${d.pages !== 1 ? 's' : ''}` : null,
        records.longestVisit.at ? formatDay(records.longestVisit.at.split(' ')[0]) : null
      ].filter(Boolean).join(' · ')
    })
  }
  if (records.mostPagesVisit) rows.push({
    label: 'Most pages in one visit',
    value: records.mostPagesVisit.value.toLocaleString(),
    note: records.mostPagesVisit.at ? formatDay(records.mostPagesVisit.at.split(' ')[0]) : undefined
  })
  if (records.bestDayVisitors?.date) rows.push({
    label: 'Best day (visitors)',
    value: records.bestDayVisitors.value.toLocaleString(),
    note: formatDay(records.bestDayVisitors.date)
  })
  if (records.bestDayPageviews?.date) rows.push({
    label: 'Best day (page views)',
    value: records.bestDayPageviews.value.toLocaleString(),
    note: formatDay(records.bestDayPageviews.date)
  })

  return (
    <section aria-labelledby="records-heading" className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-5">
      <h2 id="records-heading" className="text-sm font-semibold mb-1">Records</h2>
      <p className="text-xs text-muted-foreground mb-3">All-time bests for this site.</p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No records yet. They appear once visitors arrive.</p>
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-gray-700/50">
          {rows.map(r => (
            <li key={r.label} className="py-2 flex items-baseline justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm">{r.label}</p>
                {r.note && (
                  <p className={`text-xs truncate ${r.highlight ? 'text-green-600 dark:text-green-400 font-medium' : 'text-muted-foreground'}`}>
                    {r.note}
                  </p>
                )}
              </div>
              <span className="text-lg font-bold tabular-nums shrink-0">{r.value}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
