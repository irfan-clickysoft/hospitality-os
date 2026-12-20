import { describe, expect, it } from 'vitest';
import { isSensitiveKey, redact } from '../src/audit/redact.js';

// The audit log keeps how a record was before and after each change. It must mask secrets, tokens, card and identity numbers,
// and keep everything else readable: the old rule matched "pan" inside "occupancy" and "company" and hid those too.
describe('what the audit log masks', () => {
  it('keeps occupancy, companies and other ordinary fields readable', () => {
    for (const k of ['baseOccupancy', 'maxOccupancy', 'max_occupancy', 'occupancyPct', 'occupancy_bp', 'occupants', 'Occupant', 'company', 'companyId', 'companyIds', 'company_ids',
      'companyName', 'defaultCompanyId', 'billedToCompany', 'NON_COMPANY_ACCOUNT', 'scorecard', 'japan', 'span', 'spanish', 'panel', 'cardinal', 'mealPlan', 'idType', 'id', 'guestId', 'number']) {
      expect(isSensitiveKey(k), k).toBe(false);
    }
  });

  it('masks passwords, secrets, tokens, authorization, card numbers and identity numbers, however the name is written', () => {
    for (const k of ['password', 'password_hash', 'passwordHash', 'passwordhash', 'currentPassword', 'newPassword', 'passwords', 'secret', 'clientSecret', 'secret_enc', 'secretBase32',
      'token', 'apiToken', 'access_token', 'refresh_token', 'csrfToken', 'tokenhash', 'token_hash', 'tokens', 'Authorization', 'authorization', 'x-api-token',
      'pan', 'PAN', 'panNumber', 'card', 'cardNumber', 'cardLast4', 'card_last4', 'CARD_SLIP', 'cvv', 'CVV',
      'cnic', 'CNIC', 'guestCnic', 'cnicno', 'passport', 'passportNo', 'PASSPORT_BIO_COPY', 'idNumber', 'IDNumber', 'id_number', 'id_number_sealed', 'idNo', 'idnumber']) {
      expect(isSensitiveKey(k), k).toBe(true);
    }
  });

  it('a rate plan and a room type keep their companies and occupancy in the trail, while a secret inside a readable field is still masked', () => {
    const out = redact({ code: 'CORP', audience: 'CORPORATE', companyIds: ['a1', 'b2'], baseOccupancy: 2, maxOccupancy: 4, company: { name: 'Acme', contact: { password: 'x', apiToken: 't' } } });
    expect(out).toEqual({ code: 'CORP', audience: 'CORPORATE', companyIds: ['a1', 'b2'], baseOccupancy: 2, maxOccupancy: 4, company: { name: 'Acme', contact: { password: '[REDACTED]', apiToken: '[REDACTED]' } } });
  });

  it('an identity number never reaches the trail, nested or not', () => {
    const out = JSON.stringify(redact({ guests: [{ fullName: 'Ali Raza', idType: 'CNIC', idNumber: '35202-1234567-1' }], cnic: '42101-1234567-1' }));
    expect(out).not.toMatch(/1234567/);
    expect(out).toContain('Ali Raza');
  });
});
