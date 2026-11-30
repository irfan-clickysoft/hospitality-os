/** The group statement as a self-contained printable HTML page (print to PDF from the browser). It is a statement of account, not a tax invoice: the tax invoices are the numbered ones it lists. Every dynamic value is escaped. */
const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const money = (a: string): string => { const neg = a.startsWith('-'); const [w = '0', f = '00'] = a.replace('-', '').split('.'); return `${neg ? '−' : ''}${w.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`; };
const METHOD: Record<string, string> = { CASH: 'Cash', CARD_SLIP: 'Card', WALLET: 'Wallet', BANK_TRANSFER: 'Bank transfer' };

export interface GroupStatement {
  issuer: { name: string; ntn: string | null; strn: string | null; address: string | null; property: string }; currency: string; date: string;
  group: { code: string; name: string; contact: string; phone: string | null }; billTo: { name: string; ntn?: string | null; strn?: string | null; address?: string | null };
  folioNo: string | null; balance: string;
  members: Array<{ confirmationNo: string; guest: string; owes: string }>; transfers: Array<{ confirmationNo: string; guest: string; amount: string }>;
  payments: Array<{ receiptNo: string | null; method: string; kind: string; amount: string }>; invoices: Array<{ number: string; confirmationNo: string; guest: string; total: string }>; invoicedTotal: string;
}
export function renderGroupStatementHtml(v: GroupStatement): string {
  const moved = new Map<string, number>(); for (const t of v.transfers) moved.set(t.confirmationNo, (moved.get(t.confirmationNo) ?? 0) + Math.round(Number(t.amount) * 100));
  const totalMoved = [...moved.values()].reduce((a, b) => a + b, 0);
  const rows = v.members.map((m) => `<tr><td>${esc(m.guest)}<br><span class="muted">${esc(m.confirmationNo)}</span></td><td class="r">${money(((moved.get(m.confirmationNo) ?? 0) / 100).toFixed(2))}</td><td class="r">${money(m.owes)}</td></tr>`).join('');
  const inv = v.invoices.map((i) => `<tr><td>${esc(i.number)}</td><td>${esc(i.guest)} <span class="muted">${esc(i.confirmationNo)}</span></td><td class="r">${money(i.total)}</td></tr>`).join('');
  const pays = v.payments.map((p) => `<tr><td>${esc(p.receiptNo ?? '')}</td><td>${esc(METHOD[p.method] ?? p.method)}${p.kind === 'REFUND' ? ' (refund)' : ''}</td><td class="r">${p.kind === 'REFUND' ? '−' : ''}${money(p.amount)}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Group statement ${esc(v.group.code)}</title>
<style>
@page { size: A4; margin: 16mm; } body { font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1d2a30; max-width: 820px; margin: 0 auto; padding: 16px; }
h1 { font-size: 22px; margin: 0; letter-spacing: .04em; } h2 { font-size: 14px; margin: 18px 0 4px; } .head { display: flex; justify-content: space-between; gap: 24px; border-bottom: 2px solid #1d2a30; padding-bottom: 10px; margin-bottom: 14px; }
.muted { color: #5d6b72; } table { width: 100%; border-collapse: collapse; margin: 6px 0; } th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid #dcd7cb; vertical-align: top; } th { font-size: 11px; text-transform: uppercase; color: #5d6b72; } .r { text-align: right; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; } .totals { margin-inline-start: auto; width: 340px; } .totals td { border: 0; } .totals tr.grand td { border-top: 2px solid #1d2a30; font-weight: 800; font-size: 15px; }
footer { margin-top: 24px; font-size: 11px; color: #5d6b72; } @media print { body { padding: 0; } }
</style></head><body>
<div class="head"><div><h1>GROUP STATEMENT</h1><div class="muted">${esc(v.group.code)} · ${esc(v.date)}${v.folioNo ? ` · Bill ${esc(v.folioNo)}` : ''}</div><div class="muted">This is a statement of account. The tax invoices are the numbered documents listed below.</div></div>
<div><strong>${esc(v.issuer.name)}</strong><br>${esc(v.issuer.property)}<br>${v.issuer.address ? esc(v.issuer.address) + '<br>' : ''}${v.issuer.ntn ? `NTN ${esc(v.issuer.ntn)}` : ''}${v.issuer.strn ? ` · STRN ${esc(v.issuer.strn)}` : ''}</div></div>
<div class="two"><div><div class="muted">Billed to</div><strong>${esc(v.billTo.name)}</strong>${v.billTo.address ? `<br>${esc(v.billTo.address)}` : ''}${v.billTo.ntn ? `<br>NTN ${esc(v.billTo.ntn)}` : ''}${v.billTo.strn ? `<br>STRN ${esc(v.billTo.strn)}` : ''}</div>
<div><div class="muted">Group</div><strong>${esc(v.group.name)}</strong><br>Contact: ${esc(v.group.contact)}${v.group.phone ? ` · ${esc(v.group.phone)}` : ''}</div></div>
<h2>Guests</h2><table><thead><tr><th>Guest</th><th class="r">Moved to the group bill (${esc(v.currency)})</th><th class="r">Still on own bill</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="muted">No guests.</td></tr>'}</tbody></table>
${inv ? `<h2>Tax invoices made out to the group</h2><table><thead><tr><th>Number</th><th>Guest</th><th class="r">Total (${esc(v.currency)})</th></tr></thead><tbody>${inv}</tbody><tfoot><tr><td colspan="2"><strong>Total invoiced</strong></td><td class="r"><strong>${money(v.invoicedTotal)}</strong></td></tr></tfoot></table>` : ''}
${pays ? `<h2>Payments received from the group</h2><table><thead><tr><th>Receipt</th><th>Method</th><th class="r">Amount (${esc(v.currency)})</th></tr></thead><tbody>${pays}</tbody></table>` : ''}
<table class="totals"><tr><td>Moved onto the group bill</td><td class="r">${money((totalMoved / 100).toFixed(2))}</td></tr><tr class="grand"><td>The group still owes (${esc(v.currency)})</td><td class="r">${money(v.balance)}</td></tr></table>
<footer>Computer-generated statement as of ${esc(v.date)}. Amounts in ${esc(v.currency)}.</footer></body></html>`;
}
