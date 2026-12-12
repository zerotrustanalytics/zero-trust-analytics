import { describe, it, expect } from '@jest/globals';
import { cityLabel, parseGeo } from '../../netlify/functions/lib/zero-trust-core.js';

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
