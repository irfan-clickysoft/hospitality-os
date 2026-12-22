/**
 * What a closed drawer's count says about a cash payment somebody wants to cancel. `now` is counted less expected, `after` the same without the payment.
 * 'fits': without it the drawer is exactly right, so the cash was never there. 'doubt': without it the drawer is further out than before, so the cash probably was.
 */
export function cancelReading(now: string, after: string): 'fits' | 'doubt' | null {
  const a = Math.abs(Number(after)), n = Math.abs(Number(now));
  return a === 0 ? 'fits' : a > n ? 'doubt' : null;
}
