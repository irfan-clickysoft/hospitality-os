import type { CancellationRule, DepositRule, NoShowRule } from './types.js';

/** Plain English sentences for a rate plan's rules, to be read or spoken to a guest (the voice agent, a public page). Amounts are in minor units; percentages in basis points. */
const amount = (minor: number, currency: string) => `${currency} ${(minor / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const fee = (type: 'NIGHTS' | 'PERCENT' | 'FIXED', value: number, currency: string) =>
  type === 'NIGHTS' ? (value === 1 ? "1 night's charge" : `${value} nights' charge`) : type === 'PERCENT' ? `${value / 100}% of the stay` : amount(value, currency);

export function policyWords(p: { cancellationRule: CancellationRule | null; noShowRule: NoShowRule | null; depositRule: DepositRule | null }, currency: string) {
  const c = p.cancellationRule, n = p.noShowRule, d = p.depositRule;
  return {
    cancellation: c ? (c.freeUntilHoursBefore > 0 ? `Free cancellation until ${c.freeUntilHoursBefore} hours before arrival; after that the charge is ${fee(c.feeType, c.feeValue, currency)}.` : `Free cancellation until check-in time on the day of arrival; after that the charge is ${fee(c.feeType, c.feeValue, currency)}.`) : 'Cancellation is free.',
    noShow: n ? `If the guest does not arrive, the charge is ${fee(n.feeType, n.feeValue, currency)}.` : 'There is no charge for not arriving.',
    deposit: d ? `A deposit of ${fee(d.type, d.value, currency)} guarantees the booking${d.dueWithinHours ? `, payable within ${d.dueWithinHours} hours of booking` : ''}.` : 'No deposit is needed to book.',
  };
}

/** The same rules in Urdu, for a guest who books in Urdu (their emails, the booking page). Amounts stay in Latin digits, as on the page. Wants checking by a native speaker. */
const feeUr = (type: 'NIGHTS' | 'PERCENT' | 'FIXED', value: number, currency: string) =>
  type === 'NIGHTS' ? (value === 1 ? 'ایک رات کا کرایہ' : `${value} راتوں کا کرایہ`) : type === 'PERCENT' ? `قیام کی رقم کا ${value / 100}%` : amount(value, currency);

export function policyWordsUr(p: { cancellationRule: CancellationRule | null; noShowRule: NoShowRule | null; depositRule: DepositRule | null }, currency: string) {
  const c = p.cancellationRule, n = p.noShowRule, d = p.depositRule;
  return {
    cancellation: c ? (c.freeUntilHoursBefore > 0 ? `آمد سے ${c.freeUntilHoursBefore} گھنٹے پہلے تک منسوخی مفت ہے؛ اس کے بعد ${feeUr(c.feeType, c.feeValue, currency)} لیا جاتا ہے۔` : `منسوخی پر ${feeUr(c.feeType, c.feeValue, currency)} لیا جاتا ہے۔`) : 'منسوخی مفت ہے۔',
    noShow: n ? `اگر مہمان نہ آئیں تو ${feeUr(n.feeType, n.feeValue, currency)} لیا جاتا ہے۔` : 'نہ آنے پر کوئی چارج نہیں۔',
    deposit: d ? `${feeUr(d.type, d.value, currency)} کی پیشگی رقم بُکنگ کی ضمانت ہے${d.dueWithinHours ? `، جو بُکنگ کے ${d.dueWithinHours} گھنٹوں کے اندر ادا کرنی ہے` : ''}۔` : 'بُکنگ کے لیے کوئی پیشگی رقم درکار نہیں۔',
  };
}
