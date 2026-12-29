/**
 * The lines of a guest's statement, worked out from the bill's postings. The bill only ever adds entries: a discount, the tax that came off with it and a correction are entries of their own, below zero.
 * To the guest they are not payments, so each is taken off the charge it belongs to: a room of 10,000 with 2,000 off reads 8,000, as it comes to on the invoice. What was taken back in full is left out, as it
 * is there. Payments hold only what was paid or passed to somebody else to pay; money given back is taken off them. Charges less payments is always the balance of the bill.
 */
export interface StatementPosting {
  id: string; posting_type: string; txn_code: string; description: string | null; amount_minor: string; business_date: string; source_type: string; source_ref: string | null;
  parent_posting_id: string | null; reverses_posting_id: string | null; tax_code: string | null;
}
export interface StatementLine { date: string; description: string; charge: bigint | null; payment: bigint | null; /** the price before the discount, when there was one */ before: bigint | null; off: bigint; shortStay: boolean }

const PAID = new Set(['PAYMENT', 'DEPOSIT_RECEIVED', 'REFUND']);
export function statementLines(postings: StatementPosting[]): { lines: StatementLine[]; charges: bigint; payments: bigint } {
  const byId = new Map(postings.map((p) => [p.id, p]));
  /** The entry a correction is about; any other entry is about itself. */
  const origin = (p: StatementPosting): StatementPosting => { let x = p; for (let k = 0; k < 20 && x.reverses_posting_id; k++) { const o = byId.get(x.reverses_posting_id); if (!o) break; x = o; } return x; };
  const night = (p: StatementPosting) => ((p.source_type === 'ROOM_NIGHT' || p.source_type === 'ROOM_SHARE') && p.source_ref ? p.source_ref : null);   // a sharer's part of a night (D4) is a night on their bill
  const nights = new Map<string, StatementPosting[]>(); for (const p of postings) { const k = night(p); if (k && p.posting_type === 'CHARGE') nights.set(k, [...(nights.get(k) ?? []), p]); }
  /** The charge a discount was given on: the one it names, or the room of its night. */
  const charged = (d: StatementPosting) => (d.parent_posting_id ? byId.get(d.parent_posting_id) : undefined) ?? nights.get(night(d) ?? '')?.[0];

  type Row = { first: StatementPosting; group: string; tax: boolean; gross: bigint; off: bigint; shortStay: boolean };
  const rows = new Map<string, Row>();
  const row = (first: StatementPosting, tax?: { group: string }) => {
    const k = tax ? `${tax.group}|${first.tax_code ?? first.txn_code}` : first.id; const had = rows.get(k); if (had) return had;
    const made: Row = { first, group: tax?.group ?? night(first) ?? first.id, tax: !!tax, gross: 0n, off: 0n, shortStay: false }; rows.set(k, made); return made;
  };
  for (const p of postings) {
    const o = origin(p), m = BigInt(p.amount_minor);
    if (o.posting_type === 'DISCOUNT') {
      const c = charged(o); const r = row(c ?? o);
      if (c) { r.off -= m; if (o.description?.startsWith('Short stay')) r.shortStay = true; } else r.gross += m;
    } else if (o.posting_type === 'TAX') {                                    // one line for each tax of a charge, or of a night
      const on = o.parent_posting_id ? byId.get(o.parent_posting_id) : undefined; const c = on?.posting_type === 'DISCOUNT' ? charged(on) ?? on : on;
      row(o, { group: (c && (night(c) ?? c.id)) ?? o.id }).gross += m;
    } else row(o).gross += m;
  }
  // a discount on a whole night can be more than its room alone: what is left comes off its extras
  for (const cs of nights.values()) { const rs = cs.map((c) => rows.get(c.id)).filter((r): r is Row => !!r); for (let k = 0; k + 1 < rs.length; k++) { const over = rs[k]!.off - rs[k]!.gross; if (over > 0n && rs[k]!.off > 0n) { rs[k]!.off -= over; rs[k + 1]!.off += over; rs[k + 1]!.shortStay ||= rs[k]!.shortStay; } } }

  let charges = 0n, payments = 0n; const lines: StatementLine[] = [];
  const groups = new Map<string, Row[]>(); for (const r of rows.values()) groups.set(r.group, [...(groups.get(r.group) ?? []), r]);
  for (const r of [...groups.values()].flatMap((g) => [...g.filter((x) => !x.tax), ...g.filter((x) => x.tax)])) {      // what was charged, then its tax
    if (r.gross === 0n && r.off === 0n) continue;                             // taken back in full
    const net = r.gross - r.off; const f = r.first; const paid = PAID.has(f.posting_type) || f.txn_code.startsWith('GROUP_TRANSFER') || f.txn_code.startsWith('BRANCH_TRANSFER');
    if (paid) payments -= net; else charges += net;
    lines.push({ date: f.business_date, description: f.description ?? f.txn_code, charge: paid ? null : net, payment: paid ? -net : null, before: r.off !== 0n ? r.gross : null, off: r.off, shortStay: r.shortStay });
  }
  return { lines, charges, payments };
}
