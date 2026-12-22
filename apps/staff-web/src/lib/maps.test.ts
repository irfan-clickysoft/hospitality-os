import { describe, expect, it } from 'vitest';
import { canShowMap, coordinates, mapEmbedUrl, mapLink, placeText } from './maps.js';

describe('where a branch is on the map', () => {
  it('reads the coordinates out of the links people copy from Google Maps', () => {
    expect(coordinates('https://www.google.com/maps/place/Sunset/@33.7,73.1,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d33.6844!4d73.0479')).toEqual({ lat: 33.6844, lng: 73.0479 });
    expect(coordinates('https://maps.google.com/?q=33.6844,73.0479')).toEqual({ lat: 33.6844, lng: 73.0479 });
    expect(coordinates('https://www.google.com/maps/search/?api=1&query=33.6844%2C73.0479')).toEqual({ lat: 33.6844, lng: 73.0479 });
    expect(coordinates('https://www.google.com/maps/@-33.86,151.2,15z')).toEqual({ lat: -33.86, lng: 151.2 });
  });
  it('finds none in a short link, a name, or numbers that are not a place', () => {
    expect(coordinates('https://maps.app.goo.gl/AbC123')).toBeNull(); expect(coordinates('https://www.google.com/maps?q=Sunset+BnB')).toBeNull();
    expect(coordinates('https://maps.google.com/?q=133.6,73.0')).toBeNull(); expect(coordinates(null)).toBeNull(); expect(coordinates('100%')).toBeNull();
  });
  it('searches by name and address when the link has no coordinates, and does not say the city twice', () => {
    const p = { name: 'Sunset BnB Boulevard', address: 'House 12, Street 4,\nF-7, Islamabad', city: 'Islamabad', mapsUrl: 'https://maps.app.goo.gl/AbC123' };
    expect(placeText(p)).toBe('Sunset BnB Boulevard, House 12, Street 4, F-7, Islamabad');
    expect(new URL(mapEmbedUrl(p)).searchParams.get('q')).toBe('Sunset BnB Boulevard, House 12, Street 4, F-7, Islamabad'); expect(mapEmbedUrl(p)).toContain('output=embed');
    expect(mapLink(p)).toBe('https://maps.app.goo.gl/AbC123');
  });
  it('shows no map with only a name to go on, and offers a search when there is an address but no link', () => {
    expect(canShowMap({ name: 'Sunset', mapsUrl: 'https://maps.app.goo.gl/x' })).toBe(false); expect(canShowMap({ name: 'Sunset', address: 'House 12' })).toBe(true);
    expect(mapLink({ name: 'Sunset' })).toBeNull(); expect(mapLink({ name: 'Sunset', address: 'House 12' })).toContain('query=Sunset%2C+House+12');
  });
});
