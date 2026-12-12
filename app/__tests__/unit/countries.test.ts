import { describe, expect, it } from 'vitest'
import { cityName } from '@/lib/countries'

describe('cityName', () => {
  it('shortens well-known countries', () => {
    expect(cityName('Rocklin, CA, US')).toBe('Rocklin, CA, USA')
    expect(cityName('London, ENG, GB')).toBe('London, ENG, UK')
  })

  it('names other countries in full', () => {
    expect(cityName('Toronto, ON, CA')).toBe('Toronto, ON, Canada')
  })

  it('passes older bare city names through', () => {
    expect(cityName('Rocklin')).toBe('Rocklin')
    expect(cityName('')).toBe('Unknown')
  })
})
