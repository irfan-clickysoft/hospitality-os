/**
 * Which fields the audit log masks: secrets, tokens, card numbers and identity numbers. A field is judged by the words in its name
 * (split at underscores, dashes and camelCase), so "companyIds", "baseOccupancy" and "scorecard" stay readable while "cardLast4",
 * "idNumber", "id_number_sealed" and "apiToken" are masked. Matching a whole word matters for the short ones: "pan" is in "occupancy"
 * and "company", and "card" is in "scorecard".
 */
const SECRET_WORDS = new Set(['password', 'passwords', 'passwd', 'secret', 'secrets', 'token', 'tokens', 'cnic', 'passport', 'passports', 'card', 'cards', 'cvv', 'pan', 'authorization', 'idnumber', 'idno']);
/** Long enough not to begin an everyday word, so a name written as one word ("passwordhash", "tokenhash") is still masked. */
const SECRET_STARTS = ['password', 'passwd', 'secret', 'token', 'cnic', 'passport', 'authorization', 'cvv'];

const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether a field with this name holds something the audit log must not keep. */
export function isSensitiveKey(key: string): boolean {
  const w = words(key);
  return w.some((x, i) => SECRET_WORDS.has(x) || SECRET_STARTS.some((s) => x.startsWith(s)) || (x === 'id' && (w[i + 1] === 'number' || w[i + 1] === 'no')));
}

/** Deep-copies a value for the audit log, masking sensitive keys so credentials and identity numbers never reach the trail. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '[TRUNCATED]';
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? '[REDACTED]' : typeof v === 'bigint' ? v.toString() : redact(v, depth + 1);
  }
  return out;
}
