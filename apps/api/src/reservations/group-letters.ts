import { randomBytes } from 'node:crypto';
import { Body, Controller, Delete, Get, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { DocumentsService } from '../documents/documents.service.js';
import { PAGE_NOT_FOUND, fmtAmt, type Brand } from '../documents/render.js';
import { render } from '../messages/templates.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { GroupBillService } from './group-bill.js';
import { GroupsService } from './groups.js';
import { ReservationsService } from './reservations.service.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/**
 * Phase 2, D10 slice 3 (19.24): group letters. Each branch has its own wording for three letters (the group confirmation, the request for the rooming
 * list, and the letter that goes with the group's invoices), starting from the standard wording below. A letter made for a group is filled in from
 * the group as it is then and kept as it was made, so the group can be sent exactly what was printed. It prints in the branch's own look, opens from a
 * private link, and goes out by WhatsApp or e-mail with its text.
 */
export const LETTER_KINDS = ['CONFIRMATION', 'ROOMING_LIST', 'INVOICE'] as const;
export type LetterKind = (typeof LETTER_KINDS)[number];
export const LETTER_TITLES: Record<LetterKind, string> = { CONFIRMATION: 'Group confirmation', ROOMING_LIST: 'Rooming list request', INVOICE: 'Group invoice letter' };
const COMMON = ['recipient_name', 'group_name', 'group_code', 'company_name', 'property_name', 'manager_name', 'property_contact', 'arrival_date', 'departure_date', 'cutoff_date', 'status', 'details'] as const;
/** The placeholders each letter may use. `{{details}}` is where the rooms, dates and amounts go; without it they follow the text. */
export const LETTER_VARIABLES: Record<LetterKind, readonly string[]> = {
  CONFIRMATION: [...COMMON, 'room_nights', 'wash_schedule'],
  ROOMING_LIST: [...COMMON, 'room_nights', 'names_received', 'rooms_to_name', 'wash_schedule'],
  INVOICE: [...COMMON, 'bill_number', 'currency', 'invoiced_total', 'paid_total', 'balance_due'],
};
const SIGN = `Warm regards,
{{manager_name}}
{{property_name}}`;
const STANDARD: Record<LetterKind, { subject: string; body: string }> = {
  CONFIRMATION: {
    subject: 'Group confirmation {{group_code}}: {{group_name}} at {{property_name}}',
    body: `Dear {{recipient_name}},

Thank you for choosing {{property_name}} for {{group_name}}. We are pleased to confirm the rooms below for your group, from {{arrival_date}} to {{departure_date}}.

{{details}}

Please send us your guests' names by {{cutoff_date}}. Rooms not named by then go back on sale.
Before that, part of the rooms not yet named go back on sale on these dates: {{wash_schedule}}.

If you would like any change, please reply to this letter.
You can also call us at {{property_contact}}.

${SIGN}`,
  },
  ROOMING_LIST: {
    subject: 'Rooming list for {{group_name}} ({{group_code}}): please reply by {{cutoff_date}}',
    body: `Dear {{recipient_name}},

We look forward to welcoming {{group_name}} to {{property_name}} from {{arrival_date}} to {{departure_date}}.

To prepare your rooms, please send us the rooming list: each guest's full name and room type, and their arrival and departure dates if they differ from the group's.

{{details}}

So far we have the names for {{names_received}} booking(s); {{rooms_to_name}} room-night(s) are still to be named.
Please send the list by {{cutoff_date}}. Rooms not named by then go back on sale.
Before that, part of the rooms not yet named go back on sale on these dates: {{wash_schedule}}.

${SIGN}`,
  },
  INVOICE: {
    subject: 'Invoices for {{group_name}} ({{group_code}}) from {{property_name}}',
    body: `Dear {{recipient_name}},

Thank you for staying with us at {{property_name}}. Below is the account of {{group_name}}, group bill {{bill_number}}, with the tax invoices made out for the group.

{{details}}

The balance due is {{currency}} {{balance_due}}. Please quote {{group_code}} with your payment.
For any question about this account, please reply to this letter or call us at {{property_contact}}.

${SIGN}`,
  },
};
export const standardLetter = (k: LetterKind) => STANDARD[k];
const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;
export function unknownLetterVariables(kind: LetterKind, text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!).filter((v) => !LETTER_VARIABLES[kind].includes(v)))];
}

const longDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const day = (d: string) => longDate.format(new Date(`${d.slice(0, 10)}T00:00:00Z`));
const dayShort = (d: string) => shortDate.format(new Date(`${d.slice(0, 10)}T00:00:00Z`));
const num = (n: number) => n.toLocaleString('en-US');

/** What the printed letter shows. Kept with the letter, so it prints as it was made. */
export interface LetterData {
  title: string; number: string; date: string; meta: Array<[string, string]>;
  before: string[]; after: string[];                                    // the letter's paragraphs before and after the rooms, dates and amounts
  table: { head: string[]; rows: string[][]; right: number[]; empty: string }; totals: Array<[string, string, boolean?]>; notes: string[];
}
const MARK = '\u0001details\u0001';
const paragraphs = (t: string) => t.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** The letter as a self-contained page in the branch's own look. Every value is escaped; the only script is the print button, with the response's nonce. */
export function renderLetter(b: Brand, d: LetterData, nonce: string): string {
  const para = (p: string) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`;
  const right = new Set(d.table.right);
  const table = `<table><thead><tr>${d.table.head.map((h, i) => `<th${right.has(i) ? ' class="r"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${d.table.rows.length ? d.table.rows.map((r) => `<tr>${r.map((c, i) => `<td${right.has(i) ? ' class="r"' : ''}>${esc(c)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${d.table.head.length}" class="muted">${esc(d.table.empty)}</td></tr>`}</tbody></table>`;
  const totals = d.totals.length ? `<table class="sum">${d.totals.map(([k, v, g]) => `<tr${g ? ' class="grand"' : ''}><td>${esc(k)}</td><td class="r">${esc(v)}</td></tr>`).join('')}</table>` : '';
  const where = [b.address, b.city].filter(Boolean).join(', ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(d.title)} ${esc(d.number)} — ${esc(b.name)}</title>
<style>
@page { size: A4; margin: 16mm; }
:root { --brand: ${esc(b.color)}; }
body { font: 14px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1d2a30; max-width: 760px; margin: 0 auto; padding: 16px; background: #fff; }
header { display: flex; gap: 16px; align-items: center; justify-content: space-between; border-bottom: 3px solid var(--brand); padding-bottom: 12px; margin-bottom: 16px; }
.id { display: flex; gap: 12px; align-items: center; } .id img { max-height: 56px; max-width: 120px; object-fit: contain; } .id strong { font-size: 18px; }
.muted { color: #5d6b72; } .doc { text-align: right; } .doc h1 { margin: 0; font-size: 20px; letter-spacing: .04em; color: var(--brand); }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 6px 24px; margin-bottom: 18px; } .meta .k { display: block; font-size: 12px; color: #5d6b72; }
table { width: 100%; border-collapse: collapse; margin: 10px 0; } th, td { text-align: left; padding: 6px; border-bottom: 1px solid #dcd7cb; vertical-align: top; } th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #5d6b72; }
.r { text-align: right; font-variant-numeric: tabular-nums; } .sum { width: 340px; margin-inline-start: auto; } .sum td { border: 0; } .sum tr.grand td { border-top: 2px solid var(--brand); font-weight: 700; font-size: 16px; }
.notes { margin-top: 12px; font-size: 12px; color: #5d6b72; } footer { margin-top: 24px; padding-top: 10px; border-top: 1px solid #dcd7cb; font-size: 12px; color: #5d6b72; text-align: center; }
button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 1px solid var(--brand); background: var(--brand); color: #fff; cursor: pointer; } .noprint { text-align: center; margin: 16px 0; }
@media print { .noprint { display: none; } body { padding: 0; } }
</style></head><body>
<header><div class="id">${b.logoUrl ? `<img src="${esc(b.logoUrl)}" alt="">` : ''}<div><strong>${esc(b.name)}</strong>${where ? `<div class="muted">${esc(where)}</div>` : ''}${b.phone ? `<div class="muted">${esc(b.phone)}</div>` : ''}</div></div>
<div class="doc"><h1>${esc(d.title)}</h1><div>${esc(d.number)}</div><div class="muted">${esc(d.date)}</div></div></header>
<div class="meta">${d.meta.map(([k, v]) => `<div><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}</div>
${d.before.map(para).join('')}${table}${totals}${d.after.map(para).join('')}
${d.notes.length ? `<div class="notes">${d.notes.map(para).join('')}</div>` : ''}
<div class="noprint"><button id="p" type="button">Print or save as PDF</button></div>
<footer>${b.footer ? `${esc(b.footer)}<br>` : ''}${esc(b.name)}</footer>
<script nonce="${esc(nonce)}">document.getElementById('p').addEventListener('click', function () { window.print(); });</script>
</body></html>`;
}

export const SaveTemplate = z.object({ subject: z.string().trim().min(1).max(200).regex(/^[^\r\n]*$/, 'The subject is one line'), body: z.string().trim().min(10).max(4000) }).strict();
export const MakeLetter = z.object({ kind: z.enum(LETTER_KINDS) }).strict();
const kindOf = (k: string): LetterKind => { if (!(LETTER_KINDS as readonly string[]).includes(k)) throw err(404, 'NOT_FOUND', 'No such letter'); return k as LetterKind; };
const TOKEN = /^[0-9a-f]{32}-[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const toUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const number = (seq: number) => `GL-${String(seq).padStart(4, '0')}`;

@Injectable()
export class GroupLettersService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(DocumentsService) private readonly docs: DocumentsService,
    @Inject(GroupsService) private readonly groups: GroupsService, @Inject(GroupBillService) private readonly bills: GroupBillService, @Inject(ReservationsService) private readonly res: ReservationsService,
  ) {}

  /** The branch's three letters: its own wording, or the standard one, with the placeholders each may use. */
  templates(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const mine = new Map((await trx.selectFrom('group_letter_template').selectAll().where('property_id', '=', propertyId).execute()).map((t) => [t.kind, t]));
      return { items: LETTER_KINDS.map((k) => { const m = mine.get(k); const d = STANDARD[k];
        return { kind: k, title: LETTER_TITLES[k], subject: m?.subject ?? d.subject, body: m?.body ?? d.body, custom: !!m, variables: LETTER_VARIABLES[k], defaultSubject: d.subject, defaultBody: d.body, updatedAt: m?.updated_at ?? null }; }) };
    });
  }
  async saveTemplate(propertyId: string, kind: LetterKind, i: z.infer<typeof SaveTemplate>) {
    const bad = unknownLetterVariables(kind, `${i.body}\n${i.subject}`);
    if (bad.length) throw err(422, 'UNKNOWN_PLACEHOLDER', `This letter cannot use ${bad.map((b) => `{{${b}}}`).join(', ')}. Available: ${LETTER_VARIABLES[kind].map((v) => `{{${v}}}`).join(' ')}`);
    await this.tdb.tx(async (trx) => {
      const actor = currentTenant().actorId ?? null;
      await trx.insertInto('group_letter_template').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, kind, subject: i.subject, body: i.body, updated_by: actor })
        .onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'kind']).doUpdateSet({ subject: i.subject, body: i.body, updated_by: actor, updated_at: new Date() as never })).execute();
      await this.audit.record(trx, { action: 'group_letter_template.save', resourceType: 'group_letter_template', resourceId: kind, propertyId, after: { kind } });
    });
    return (await this.templates(propertyId)).items.find((x) => x.kind === kind)!;
  }
  async resetTemplate(propertyId: string, kind: LetterKind) {
    await this.tdb.tx(async (trx) => {
      const r = await trx.deleteFrom('group_letter_template').where('property_id', '=', propertyId).where('kind', '=', kind).executeTakeFirst();
      if (Number(r.numDeletedRows) > 0) await this.audit.record(trx, { action: 'group_letter_template.reset', resourceType: 'group_letter_template', resourceId: kind, propertyId, after: { kind } });
    });
  }

  /**
   * Makes a letter for the group from the branch's wording and the group as it is now. A confirmation or rooming-list request is for a group that is
   * open and not lost; the invoice letter needs the group's bill, and the right to see bills.
   */
  async make(propertyId: string, groupId: string, userId: string, kind: LetterKind) {
    if (kind === 'INVOICE') await this.res.requirePermission(userId, 'folio.view', propertyId);
    const g = await this.groups.get(propertyId, groupId);
    if (kind !== 'INVOICE' && (g.status !== 'OPEN' || g.blockStatus?.lost)) throw err(409, 'GROUP_CLOSED', g.status !== 'OPEN' ? 'This group is cancelled' : 'This group was lost');
    let bill: Awaited<ReturnType<GroupBillService['view']>> | null = null, inv: Awaited<ReturnType<GroupBillService['invoiceList']>> | null = null;
    if (kind === 'INVOICE') {
      bill = await this.bills.view(propertyId, groupId);
      if (!bill.folio) throw err(409, 'NO_GROUP_BILL', 'This group has no group bill yet. Open the group bill first.');
      inv = await this.bills.invoiceList(propertyId, groupId);
    }
    return this.tdb.tx(async (trx) => {
      const [p, actor, co, stored] = await Promise.all([
        trx.selectFrom('property').select(['name', 'city', 'currency', 'business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow(),
        trx.selectFrom('staff_user').select('full_name').where('id', '=', userId).executeTakeFirst(),
        g.companyId ? trx.selectFrom('company').select(['name']).where('id', '=', g.companyId).executeTakeFirst() : undefined,
        trx.selectFrom('group_letter_template').select(['subject', 'body']).where('property_id', '=', propertyId).where('kind', '=', kind).executeTakeFirst(),
      ]);
      const brand = await this.docs.brand(trx, propertyId);
      const tpl = stored ?? STANDARD[kind];
      const live = g.blocks.filter((b) => !b.releasedAt || b.pickedNights > 0);
      const arrival = live.map((b) => b.arrival).sort()[0] ?? null, departure = live.map((b) => b.departure).sort().reverse()[0] ?? null;
      const washes = g.wash.filter((w) => !w.doneAt).map((w) => `${day(w.on)} (${w.pct}%)`).join('; ');
      const vars: Record<string, string | null> = {
        recipient_name: g.contactName, group_name: g.name, group_code: g.code, company_name: co?.name ?? null, property_name: p.city ? `${p.name}, ${p.city}` : p.name,
        manager_name: actor?.full_name ?? null, property_contact: brand.phone, arrival_date: arrival ? day(arrival) : null, departure_date: departure ? day(departure) : null,
        cutoff_date: day(g.cutoffDate), status: g.blockStatus?.name ?? null,
      };
      let table: LetterData['table'], totals: LetterData['totals'] = [], lines: string[], notes: string[] = [];
      if (kind === 'CONFIRMATION') {
        const rows = live.filter((b) => !b.releasedAt);
        table = { head: ['Room type', 'Arrives', 'Leaves', 'Rooms', 'Room-nights', 'Rate a night'], right: [3, 4, 5], empty: 'No rooms are held for the group now.',
          rows: rows.map((b) => [b.roomType, dayShort(b.arrival), dayShort(b.departure), num(b.rooms), num(b.roomNights), b.rate ? fmtAmt(b.rate) : 'Our rate of the day']) };
        const nights = rows.reduce((a, b) => a + b.roomNights, 0);
        totals = [['Room-nights held', num(nights), true]];
        lines = rows.map((b) => `${b.roomType}: ${dayShort(b.arrival)} to ${dayShort(b.departure)}, ${num(b.rooms)} room(s), ${num(b.roomNights)} room-night(s)${b.rate ? `, ${fmtAmt(b.rate)} a night` : ''}`);
        Object.assign(vars, { room_nights: num(nights), wash_schedule: washes || null });
        if (!g.holdsRooms) notes = [`This group is ${g.blockStatus?.name ?? 'not holding rooms'}: the rooms are not yet held for it.`];
      } else if (kind === 'ROOMING_LIST') {
        const rows = live.filter((b) => !b.releasedAt);
        table = { head: ['Room type', 'Arrives', 'Leaves', 'Room-nights', 'Named', 'Still to name'], right: [3, 4, 5], empty: 'No rooms are held for the group now.',
          rows: rows.map((b) => [b.roomType, dayShort(b.arrival), dayShort(b.departure), num(b.roomNights), num(b.pickedNights), num(b.waitingNights)]) };
        const held = rows.reduce((a, b) => a + b.roomNights, 0), named = rows.reduce((a, b) => a + b.pickedNights, 0), waiting = rows.reduce((a, b) => a + b.waitingNights, 0);
        totals = [['Room-nights held', num(held)], ['Named', num(named)], ['Still to name', num(waiting), true]];
        lines = rows.map((b) => `${b.roomType}: ${dayShort(b.arrival)} to ${dayShort(b.departure)}, ${num(b.roomNights)} room-night(s), ${num(b.waitingNights)} still to name`);
        const bookings = g.reservations.filter((r) => !['CANCELLED', 'NO_SHOW'].includes(r.status)).length;
        Object.assign(vars, { room_nights: num(held), names_received: num(bookings), rooms_to_name: num(waiting), wash_schedule: washes || null });
      } else {
        const cur = p.currency; const live2 = inv!.items.filter((x) => x.docType === 'TAX_INVOICE' && !x.credited);
        const paid = bill!.payments.filter((x) => x.status === 'CAPTURED').reduce((a, x) => a + (x.kind === 'REFUND' ? -1 : 1) * Math.round(Number(x.amount) * 100), 0);
        const money = (a: string) => fmtAmt({ amount: a, currency: cur });
        table = { head: ['Tax invoice', 'Guest', 'Date', `Total (${cur})`], right: [3], empty: 'No tax invoices have been made out yet.',
          rows: live2.map((x) => [x.number, `${x.guest} (${x.confirmationNo})`, dayShort(x.issueDate), money(x.total).replace(`${cur} `, '')]) };
        totals = [['Invoiced', money(inv!.invoicedTotal)], ['Moved onto the group bill', money(bill!.folio!.moved)], ['Payments received', money((paid / 100).toFixed(2))], ['Balance due', money(bill!.folio!.balance), true]];
        lines = [...live2.map((x) => `Tax invoice ${x.number}: ${x.guest}, ${money(x.total)}`), `Payments received: ${money((paid / 100).toFixed(2))}`, `Balance due: ${money(bill!.folio!.balance)}`];
        Object.assign(vars, { bill_number: bill!.folio!.folioNo, currency: cur, invoiced_total: fmtAmt({ amount: inv!.invoicedTotal, currency: cur }).replace(`${cur} `, ''), paid_total: fmtAmt({ amount: (paid / 100).toFixed(2), currency: cur }).replace(`${cur} `, ''),
          balance_due: fmtAmt({ amount: bill!.folio!.balance, currency: cur }).replace(`${cur} `, '') });
        notes = ['This letter is not a tax invoice. The tax invoices are the numbered documents listed in it.'];
      }
      const withMark = render(tpl.body, { ...vars, details: MARK });
      const [head, tail] = withMark.includes(MARK) ? [withMark.slice(0, withMark.indexOf(MARK)), withMark.slice(withMark.indexOf(MARK) + MARK.length)] : [withMark, ''];
      const text = render(tpl.body, { ...vars, details: lines.join('\n') || table.empty });
      const subject = (render(tpl.subject, vars) || `${LETTER_TITLES[kind]} ${g.code}`).slice(0, 200);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${currentTenant().tenantId + ':group_letter'}, 0))`.execute(trx);
      const seq = Number((await trx.selectFrom('group_letter').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const data: LetterData = { title: LETTER_TITLES[kind], number: number(seq), date: day(String(p.business_date)),
        meta: ([['To', g.contactName], ['Company', co?.name ?? null], ['Group', `${g.name} (${g.code})`], ['Status', kind === 'INVOICE' ? null : g.blockStatus?.name ?? null]] as Array<[string, string | null]>).filter((x): x is [string, string] => !!x[1]),
        before: paragraphs(head), after: paragraphs(tail), table, totals, notes };
      const row = await trx.insertInto('group_letter').values({ tenant_id: currentTenant().tenantId, seq, property_id: propertyId, group_id: groupId, kind, subject, text: text.slice(0, 8000), data: JSON.stringify(data), created_by: userId } as never)
        .returning(['id', 'created_at']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'group.letter', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { letterId: row.id, number: data.number, kind } });
      return { id: row.id, number: data.number, kind, subject, text, createdAt: row.created_at };
    });
  }

  private async letter(trx: Trx, propertyId: string, groupId: string, letterId: string) {
    const l = await trx.selectFrom('group_letter').selectAll().where('id', '=', letterId).where('group_id', '=', groupId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!l) throw err(404, 'NOT_FOUND', 'No such letter'); return l;
  }
  private async page(trx: Trx, propertyId: string, data: unknown, nonce: string) { return renderLetter(await this.docs.brand(trx, propertyId), (typeof data === 'string' ? JSON.parse(data) : data) as LetterData, nonce); }
  async html(propertyId: string, groupId: string, letterId: string, nonce: string) { return this.tdb.tx(async (trx) => this.page(trx, propertyId, (await this.letter(trx, propertyId, groupId, letterId)).data, nonce)); }

  /** Makes (or reuses) the letter's private link, and writes the message that sends it: the letter's text with the link. */
  async message(propertyId: string, groupId: string, letterId: string, userId: string, origin?: string, channel: 'WHATSAPP' | 'EMAIL' = 'WHATSAPP') {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const l = await this.letter(trx, propertyId, groupId, letterId);
      if (l.kind === 'INVOICE') await this.res.requirePermission(userId, 'folio.view', propertyId);
      await trx.insertInto('document_link').values({ tenant_id: tenantId, property_id: propertyId, kind: 'GROUP_LETTER', ref_id: l.id, token: `${tenantId.replace(/-/g, '')}-${randomBytes(16).toString('hex')}`, created_by: userId } as never)
        .onConflict((oc) => oc.columns(['tenant_id', 'kind', 'ref_id']).where('revoked_at', 'is', null).doNothing()).execute();
      const link = await trx.selectFrom('document_link').select(['token']).where('kind', '=', 'GROUP_LETTER').where('ref_id', '=', l.id).where('revoked_at', 'is', null).executeTakeFirstOrThrow();
      const url = `${(origin ?? process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '')}/v1/guest/group-letters/${link.token}`;
      const g = await trx.selectFrom('reservation_group').select(['contact_name', 'contact_phone', 'contact_email']).where('id', '=', groupId).executeTakeFirstOrThrow();
      return { text: `${l.text}\n\nView or print the letter: ${url}`, subject: channel === 'EMAIL' ? l.subject : null, phone: g.contact_phone, email: g.contact_email, recipient: g.contact_name, url };
    });
  }

  /** What the group opens from its private link: the letter as it was made. */
  async htmlByToken(token: string, nonce: string): Promise<string | null> {
    if (!TOKEN.test(token) || !UUID.test(toUuid(token.slice(0, 32)))) return null;
    return runWithTenant({ tenantId: toUuid(token.slice(0, 32)) }, () => this.tdb.tx(async (trx) => {
      const l = await trx.selectFrom('document_link').selectAll().where('token', '=', token).where('kind', '=', 'GROUP_LETTER').where('revoked_at', 'is', null).executeTakeFirst();
      if (!l) return null;
      const letter = await trx.selectFrom('group_letter').select(['id', 'data', 'property_id']).where('id', '=', l.ref_id).executeTakeFirst();
      if (!letter) return null;
      await trx.updateTable('document_link').set({ views: sql`views + 1`, last_viewed_at: sql`now()` } as never).where('id', '=', l.id).execute();
      await trx.updateTable('group_letter').set({ views: sql`views + 1`, viewed_at: sql`now()` } as never).where('id', '=', letter.id).execute();
      return this.page(trx, letter.property_id, letter.data, nonce);
    }));
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const nonce = () => randomBytes(16).toString('base64');
const page = (reply: FastifyReply, html: string, status = 200, n = '') => reply.status(status).type('text/html; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer')
  .header('Content-Security-Policy', `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${n}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`).send(html);

@Controller('v1/properties/:propertyId')
export class GroupLettersController {
  constructor(@Inject(GroupLettersService) private readonly svc: GroupLettersService) {}
  @Get('group-letter-templates') @RequirePermission('reservation.view', P)
  templates(@Param('propertyId', uuid()) p: string) { return this.svc.templates(p); }
  /** A branch's own wording of a letter. Its placeholders must be ones the letter offers. */
  @Put('group-letter-templates/:kind') @RequirePermission('property.manage', P)
  save(@Param('propertyId', uuid()) p: string, @Param('kind') k: string, @Body() b: unknown) { return this.svc.saveTemplate(p, kindOf(k), parse(SaveTemplate, b)); }
  /** Back to the standard wording. */
  @Delete('group-letter-templates/:kind') @RequirePermission('property.manage', P) @HttpCode(204)
  async reset(@Param('propertyId', uuid()) p: string, @Param('kind') k: string) { await this.svc.resetTemplate(p, kindOf(k)); }

  @Post('groups/:id/letters') @RequirePermission('reservation.modify', P)
  make(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.make(p, id, me(), parse(MakeLetter, b).kind); }
  @Get('groups/:id/letters/:letterId/page') @RequirePermission('reservation.view', P)
  async preview(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Param('letterId', uuid()) l: string, @Res() reply: FastifyReply) { const n = nonce(); return page(reply, await this.svc.html(p, id, l, n), 200, n); }
  /** The message that sends the letter, with its private link. */
  @Post('groups/:id/letters/:letterId/message') @RequirePermission('reservation.modify', P) @HttpCode(200)
  message(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Param('letterId', uuid()) l: string, @Query('channel') channel?: string, @Headers('origin') origin?: string) {
    return this.svc.message(p, id, l, me(), origin, channel === 'EMAIL' ? 'EMAIL' : 'WHATSAPP');
  }
}

/** What the group opens from its private link. */
@Controller('v1/guest/group-letters')
export class GuestGroupLetterController {
  constructor(@Inject(GroupLettersService) private readonly svc: GroupLettersService) {}
  @Public() @Get(':token')
  async open(@Param('token') token: string, @Res() reply: FastifyReply) { const n = nonce(); const html = await this.svc.htmlByToken(token, n); return html ? page(reply, html, 200, n) : page(reply, PAGE_NOT_FOUND, 404, n); }
}
