/** The monthly commission statement as a printable page, to set beside an OTA's or agent's own invoice. Every dynamic value is escaped. */
const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const money = (a: string): string => { const neg = a.startsWith('-'); const [w = '0', f = '00'] = a.replace('-', '').split('.'); return `${neg ? '−' : ''}${w.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`; };

export interface CommissionStatement {
  issuer: { name: string; property: string }; currency: string; month: string; generated: string;
  sections: Array<{
    source: string; agent?: { id: string; name: string; iataCode: string | null } | null; label: string; stays: number; base: string; commission: string; settled: string; owed: string;
    rows: Array<{ earnedOn?: 'STAY' | 'FEE'; confirmationNo: string; guest: string; arrival: string; checkout: string; base: string; pct: number; rate: string; amount: string; status: string; settledOn: string | null; reference: string | null }>;
    settlements: Array<{ reference: string; how: string; settledOn: string; accrued: string; paid: string; difference: string }>;
  }>;
  total: { stays: number; commission: string; settled: string; owed: string };
}
export function renderCommissionStatementHtml(v: CommissionStatement): string {
  const sec = v.sections.map((s) => `<h2>${esc(s.label)}</h2>
<table><thead><tr><th>Booking</th><th>Guest</th><th>Stay</th><th class="r">Charge (before tax)</th><th class="r">Rate</th><th class="r">Commission</th><th>Status</th></tr></thead><tbody>${s.rows.map((r) => `<tr><td>${esc(r.confirmationNo)}</td><td>${esc(r.guest)}</td><td>${r.earnedOn === 'FEE' ? `Cancellation or no-show fee, charged by ${esc(r.checkout)}` : `${esc(r.arrival)} → ${esc(r.checkout)}`}</td><td class="r">${money(r.base)}</td><td class="r">${esc(r.rate)}</td><td class="r">${money(r.amount)}</td><td>${r.status === 'SETTLED' ? `Settled${r.settledOn ? ` ${esc(r.settledOn)}` : ''}${r.reference ? ` · ${esc(r.reference)}` : ''}` : 'Not yet settled'}</td></tr>`).join('')}</tbody>
<tfoot><tr><td colspan="3"><strong>${s.stays} stay(s)</strong></td><td class="r"><strong>${money(s.base)}</strong></td><td></td><td class="r"><strong>${money(s.commission)}</strong></td><td></td></tr></tfoot></table>
<table class="totals"><tr><td>Commission this month</td><td class="r">${money(s.commission)}</td></tr><tr><td>Settled</td><td class="r">${money(s.settled)}</td></tr><tr class="grand"><td>Still owed / to be kept by them</td><td class="r">${money(s.owed)}</td></tr></table>
${s.settlements.length ? `<table><thead><tr><th>Settlement</th><th>How</th><th>Date</th><th class="r">Accrued</th><th class="r">Paid / kept</th><th class="r">Difference</th></tr></thead><tbody>${s.settlements.map((x) => `<tr><td>${esc(x.reference)}</td><td>${x.how === 'PAID' ? 'Paid against their invoice' : 'Kept by them'}</td><td>${esc(x.settledOn)}</td><td class="r">${money(x.accrued)}</td><td class="r">${money(x.paid)}</td><td class="r">${money(x.difference)}</td></tr>`).join('')}</tbody></table>` : ''}`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Commission statement ${esc(v.month)}</title>
<style>
@page { size: A4 landscape; margin: 14mm; } body { font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1d2a30; max-width: 1000px; margin: 0 auto; padding: 16px; }
h1 { font-size: 22px; margin: 0; letter-spacing: .04em; } h2 { font-size: 15px; margin: 22px 0 4px; } .head { display: flex; justify-content: space-between; gap: 24px; border-bottom: 2px solid #1d2a30; padding-bottom: 10px; margin-bottom: 8px; }
.muted { color: #5d6b72; } table { width: 100%; border-collapse: collapse; margin: 6px 0; } th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid #dcd7cb; vertical-align: top; } th { font-size: 11px; text-transform: uppercase; color: #5d6b72; } .r { text-align: right; }
.totals { margin-inline-start: auto; width: 360px; } .totals td { border: 0; } .totals tr.grand td { border-top: 2px solid #1d2a30; font-weight: 800; }
footer { margin-top: 24px; font-size: 11px; color: #5d6b72; } @media print { body { padding: 0; } }
</style></head><body>
<div class="head"><div><h1>COMMISSION STATEMENT</h1><div class="muted">${esc(v.month)} · stays checked out in the month · amounts in ${esc(v.currency)}</div></div><div><strong>${esc(v.issuer.name)}</strong><br>${esc(v.issuer.property)}</div></div>
${sec || '<p class="muted">No commission for this month.</p>'}
<table class="totals"><tr><td>All sources: commission</td><td class="r">${money(v.total.commission)}</td></tr><tr><td>Settled</td><td class="r">${money(v.total.settled)}</td></tr><tr class="grand"><td>Still owed / to be kept by them</td><td class="r">${money(v.total.owed)}</td></tr></table>
<footer>Computer-generated statement on ${esc(v.generated)}. Commission is worked out on the room charge before tax, at the rate in force on each stay's arrival date. An agent's commission follows the terms agreed when the agent was put on the booking.</footer></body></html>`;
}
