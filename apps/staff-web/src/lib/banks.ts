/**
 * What a guest in Pakistan can have sent a transfer from. The names are what the hotel's staff read on the slip and on the transfer waiting for approval,
 * so they are kept as the banks write them, in both languages. Anything not listed is typed in by the guest.
 */
export const WALLETS = ['Easypaisa', 'JazzCash', 'PayFast', 'NayaPay', 'SadaPay', 'UPaisa', 'Zindigi'] as const;
export const BANKS = [
  'Al Baraka Bank', 'Allied Bank (ABL)', 'Askari Bank', 'Bank AL Habib', 'Bank Alfalah', 'Bank Makramah (formerly Summit Bank)', 'Bank of Khyber (BOK)', 'Bank of Punjab (BOP)', 'BankIslami',
  'Dubai Islamic Bank', 'Faysal Bank', 'First Women Bank', 'Habib Bank (HBL)', 'Habib Metropolitan Bank (HabibMetro)', 'JS Bank', 'Khushhali Microfinance Bank', 'Mashreq Bank', 'MCB Bank',
  'MCB Islamic Bank', 'Meezan Bank', 'Mobilink Bank', 'National Bank of Pakistan (NBP)', 'Samba Bank', 'Sindh Bank', 'Soneri Bank', 'Standard Chartered Bank', 'U Bank', 'United Bank (UBL)',
  'Zarai Taraqiati Bank (ZTBL)',
] as const;
/** The choice that opens a field for the name of a bank or app that is not listed. */
export const OTHER_BANK = 'OTHER';

/** The name to send with the slip: the one picked, or the one typed for "another bank". Empty when nothing was picked, null when "another bank" was picked and not named. */
export function sentFrom(picked: string, typed: string): string | null {
  if (picked !== OTHER_BANK) return picked;
  const name = typed.trim().replace(/\s+/g, ' ');
  return name.length >= 2 ? name : null;
}
