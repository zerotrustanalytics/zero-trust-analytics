// Country codes (ISO 3166-1 alpha-2, as the tracker stores them) as names
// and flags. English names, so server and client renders agree.

const regionNames =
  typeof Intl !== 'undefined' && 'DisplayNames' in Intl
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null

const CODE = /^[A-Za-z]{2}$/

export function countryName(code: string | null | undefined): string {
  if (!code) return 'Unknown'
  if (!CODE.test(code)) return code
  try {
    return regionNames?.of(code.toUpperCase()) || code.toUpperCase()
  } catch {
    return code.toUpperCase()
  }
}

// Short forms people expect after a city; everything else uses the full name.
const SHORT_COUNTRY: Record<string, string> = { US: 'USA', GB: 'UK', AE: 'UAE' }

/**
 * A stored city label ("Rocklin, CA, US") for display ("Rocklin, CA, USA"):
 * the trailing country code becomes a name. Older bare city names pass through.
 */
export function cityName(label: string | null | undefined): string {
  if (!label) return 'Unknown'
  const parts = label.split(', ')
  const last = parts[parts.length - 1]
  if (parts.length < 2 || !CODE.test(last)) return label
  parts[parts.length - 1] = SHORT_COUNTRY[last.toUpperCase()] || countryName(last)
  return parts.join(', ')
}

/** The flag emoji for a country code ('' when it isn't one). */
export function countryFlag(code: string | null | undefined): string {
  if (!code || !CODE.test(code)) return ''
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1f1e6 + c.charCodeAt(0) - 65))
}
