import { describe, it, expect } from '@jest/globals';
import { cityLabel, cityPoint, parseGeo } from '../../netlify/functions/lib/zero-trust-core.js';

describe('cityLabel', () => {
  it('joins city, region code and country', () => {
    expect(cityLabel({ city: 'Rocklin', region: 'California', regionCode: 'CA', country: 'US' }))
      .toBe('Rocklin, CA, US');
  });

  it('uses the region name when the code is numeric', () => {
    expect(cityLabel({ city: 'Shibuya', region: 'Tokyo', regionCode: '13', country: 'JP' }))
      .toBe('Shibuya, Tokyo, JP');
  });

  it('skips unknown or duplicate parts', () => {
    expect(cityLabel({ city: 'Singapore', region: 'Singapore', regionCode: '', country: 'SG' }))
      .toBe('Singapore, SG');
    expect(cityLabel({ city: 'Rocklin', region: 'unknown', regionCode: '', country: 'unknown' }))
      .toBe('Rocklin');
    expect(cityLabel({ city: '', region: 'California', regionCode: 'CA', country: 'US' })).toBe('');
  });

  it('reads the region code from tracker headers', () => {
    const geo = parseGeo({ 'x-country': 'US', 'x-nf-client-connection-region': 'California', 'x-region-code': 'CA', 'x-city': 'Rocklin' });
    expect(cityLabel(geo)).toBe('Rocklin, CA, US');
  });
});

describe('cityPoint', () => {
  const base = { 'x-country': 'US', 'x-region-code': 'CA', 'x-city': 'Rocklin' };

  it('rounds coordinates to one decimal place', () => {
    expect(cityPoint(parseGeo({ ...base, 'x-latitude': '38.79071', 'x-longitude': '-121.23578' })))
      .toEqual({ label: 'Rocklin, CA, US', lat: 38.8, lon: -121.2 });
  });

  it('is null without a city or valid coordinates', () => {
    expect(cityPoint(parseGeo({ ...base, 'x-latitude': '', 'x-longitude': '' }))).toBeNull();
    expect(cityPoint(parseGeo({ ...base, 'x-latitude': '95', 'x-longitude': '10' }))).toBeNull();
    expect(cityPoint(parseGeo({ ...base, 'x-city': '', 'x-latitude': '38.8', 'x-longitude': '-121.2' }))).toBeNull();
  });
});
