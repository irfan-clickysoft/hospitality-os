/** A hotel account as staff and guests recognise it: the bank and the last four digits, kept as one unit so right-to-left Urdu does not put the digits first. */
export interface AccountTag { name?: string; bankName: string | null; last4: string | null; title?: string | null }
export const accountText = (a: AccountTag): string => `${a.bankName ?? a.name ?? ''}${a.last4 ? ` ••••${a.last4}` : ''}`;
export function AccountName({ a }: { a: AccountTag }) {
  return <bdi className="acct-name">{accountText(a)}{a.title ? <span className="muted"> · {a.title}</span> : null}</bdi>;
}
