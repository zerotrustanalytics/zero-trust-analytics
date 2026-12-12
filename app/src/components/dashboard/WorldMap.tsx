'use client'

import { useMemo, useState } from 'react'
import { geoEqualEarth, geoPath } from 'd3-geo'
import { feature } from 'topojson-client'
import type { Topology, GeometryCollection } from 'topojson-specification'
import type { Feature, FeatureCollection, Geometry } from 'geojson'
import isoCountries from 'i18n-iso-countries'
import world from 'world-atlas/countries-110m.json'
import { cityName, countryName } from '@/lib/countries'

// World outlines ship with the app (world-atlas, public domain Natural Earth
// data): drawing the map makes no request to a third-party tile server.

const WIDTH = 960
const HEIGHT = 430
const ANTARCTICA = '010' // ISO numeric; left off: it costs a fifth of the height
const MIN_SHADE = 15 // % of the accent mixed into the least-visited country
const MIN_RADIUS = 3
const MAX_RADIUS = 22

export interface MapCountry { name: string; visitors: number }
export interface MapCity { name: string; visitors: number; lat?: number; lon?: number }

interface Props {
  mode: 'countries' | 'cities'
  countries: MapCountry[]
  cities: MapCity[]
}

interface Hover { label: string; visitors: number }

const topology = world as unknown as Topology<{ countries: GeometryCollection }>
const shapes = (feature(topology, topology.objects.countries) as FeatureCollection<Geometry>).features
  .filter(shape => String(shape.id) !== ANTARCTICA)
const projection = geoEqualEarth().fitSize([WIDTH, HEIGHT], { type: 'FeatureCollection', features: shapes })
const draw = geoPath(projection)

// Share of the busiest place, on a square-root scale so small places still show.
const scale = (visitors: number, max: number) => Math.sqrt(visitors / (max || 1))

const plural = (n: number) => `${n.toLocaleString()} visitor${n === 1 ? '' : 's'}`

export function WorldMap({ mode, countries, cities }: Props) {
  const [hover, setHover] = useState<Hover | null>(null)

  // world-atlas ids are ISO 3166-1 numeric; the tracker stores alpha-2.
  const byNumeric = useMemo(() => {
    const map = new Map<string, MapCountry>()
    for (const c of countries) {
      const numeric = isoCountries.alpha2ToNumeric(c.name)
      if (numeric) map.set(numeric, c)
    }
    return map
  }, [countries])
  const maxCountry = Math.max(0, ...countries.map(c => c.visitors))

  // Biggest first, so smaller places are drawn on top and stay hoverable.
  const points = useMemo(() => cities
    .filter((c): c is Required<MapCity> => typeof c.lat === 'number' && typeof c.lon === 'number')
    .map(c => ({ ...c, xy: projection([c.lon, c.lat]) }))
    .filter(c => c.xy)
    .sort((a, b) => b.visitors - a.visitors), [cities])
  const maxCity = Math.max(0, ...points.map(p => p.visitors))
  const unplaced = mode === 'cities' ? cities.length - points.length : 0

  const summary = mode === 'countries'
    ? `World map shading ${countries.length} countries by visitors`
    : `World map with ${points.length} cities sized by visitors`

  return (
    <div className="relative mx-auto mb-4 max-w-3xl">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="w-full h-auto" role="img" aria-label={summary}>
        <defs>
          <radialGradient id="zta-map-glow">
            <stop offset="0%" style={{ stopColor: 'var(--tomato)', stopOpacity: 0.85 }} />
            <stop offset="60%" style={{ stopColor: 'var(--tomato)', stopOpacity: 0.35 }} />
            <stop offset="100%" style={{ stopColor: 'var(--tomato)', stopOpacity: 0 }} />
          </radialGradient>
        </defs>
        {shapes.map((shape: Feature<Geometry>, i) => {
          const hit = mode === 'countries' ? byNumeric.get(String(shape.id)) : undefined
          const fill = hit
            ? `color-mix(in srgb, var(--c-cur) ${MIN_SHADE + (100 - MIN_SHADE) * scale(hit.visitors, maxCountry)}%, var(--card))`
            : 'var(--card)'
          return (
            <path
              key={String(shape.id ?? i)}
              d={draw(shape) || ''}
              style={{ fill, stroke: 'var(--line)', strokeWidth: 0.5 }}
              onMouseEnter={hit ? () => setHover({ label: countryName(hit.name), visitors: hit.visitors }) : undefined}
              onMouseLeave={hit ? () => setHover(null) : undefined}
            >
              {hit && <title>{`${countryName(hit.name)}: ${plural(hit.visitors)}`}</title>}
            </path>
          )
        })}
        {mode === 'cities' && points.map(p => {
          const r = MIN_RADIUS + (MAX_RADIUS - MIN_RADIUS) * scale(p.visitors, maxCity)
          const [x, y] = p.xy as [number, number]
          return (
            <g
              key={p.name}
              onMouseEnter={() => setHover({ label: cityName(p.name), visitors: p.visitors })}
              onMouseLeave={() => setHover(null)}
            >
              <title>{`${cityName(p.name)}: ${plural(p.visitors)}`}</title>
              <circle cx={x} cy={y} r={r * 1.8} fill="url(#zta-map-glow)" />
              <circle cx={x} cy={y} r={Math.max(2, r / 4)} style={{ fill: 'var(--tomato-dk)' }} />
            </g>
          )
        })}
      </svg>

      {hover && (
        <div
          className="pointer-events-none absolute left-3 top-3 rounded-lg px-3 py-1.5 text-xs"
          style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
        >
          <span className="font-medium">{hover.label}</span> · {plural(hover.visitors)}
        </div>
      )}

      <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
        {mode === 'countries' ? (
          <span className="inline-flex items-center gap-2">
            Fewer
            <span
              className="inline-block h-2 w-24 rounded-full"
              style={{ background: `linear-gradient(to right, color-mix(in srgb, var(--c-cur) ${MIN_SHADE}%, var(--card)), var(--c-cur))` }}
            />
            More
          </span>
        ) : (
          <span>Circle size = visitors</span>
        )}
        {unplaced > 0 && <span>{unplaced} {unplaced === 1 ? 'city' : 'cities'} recorded before map support aren&apos;t shown</span>}
      </div>
    </div>
  )
}
