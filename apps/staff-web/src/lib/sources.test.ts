import { describe, expect, it } from 'vitest';
import { sourceName } from '../i18n/index.js';
import { channelOf, orderSources, type BookingSource } from './sources.js';

const own = (code: string, name: string, nameUr: string | null = null): BookingSource => ({ code, name, nameUr, builtIn: false, ota: code.startsWith('OTA_'), reportsAs: code.startsWith('OTA_') ? 'OTA_OTHER' : 'OTHER', active: true, canSwitchOff: true });
describe('booking sources on screen', () => {
  const list = [own('OTA_EXPEDIA', 'Expedia', 'ایکسپیڈیا'), own('DIRECT_INSTAGRAM', 'Instagram')];
  it('puts the business\'s own sources beside those of their kind, and has the built-in ones before the list is loaded', () => {
    expect(orderSources(list)).toEqual(['PHONE', 'WHATSAPP', 'WEBSITE', 'DIRECT_INSTAGRAM', 'CORPORATE', 'TRAVEL_AGENT', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_EXPEDIA', 'OTA_OTHER', 'WALK_IN', 'CRS', 'OTHER']);
    expect(orderSources([])).toHaveLength(12);
  });
  it('names a source in the language on screen, and never shows a bare code', () => {
    expect(sourceName('en', 'OTA_EXPEDIA', list)).toBe('Expedia'); expect(sourceName('ur', 'OTA_EXPEDIA', list)).toBe('ایکسپیڈیا'); expect(sourceName('ur', 'DIRECT_INSTAGRAM', list)).toBe('Instagram');
    expect(sourceName('en', 'OTA_HOTEL_BEDS', [])).toBe('Hotel beds');
  });
  it('prices every source on the right channel', () => {
    expect(['OTA_EXPEDIA', 'DIRECT_INSTAGRAM', 'PHONE', 'CORPORATE', 'TRAVEL_AGENT', 'WEBSITE'].map(channelOf)).toEqual(['OTA', 'DIRECT', 'PHONE', 'CORPORATE', 'AGENT', 'DIRECT']);
  });
});
