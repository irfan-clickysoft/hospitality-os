import { Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { readUpload } from '../common/upload.js';
import { RequirePermission } from '../authz/decorators.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService } from '../media/media.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { branchesOf } from './cash-place.js';
import { FinanceScope } from './scope.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const MAX_PER_OWNER = 10;
type Owner = 'VOUCHER' | 'REQUEST' | 'BOOK_ENTRY' | 'PETTY_ENTRY' | 'AR_RECEIPT';
/** A petty cash entry is a book entry kept by the branch: its bills are stored the same way and added by whoever keeps the petty cash. */
const DB_TYPE = (t: Owner) => (t === 'PETTY_ENTRY' ? 'BOOK_ENTRY' : t);
/** Who may see an owner's papers, and who may add or take them away. */
const PERM: Record<Owner, { view: string; edit: string }> = { VOUCHER: { view: 'finance.view', edit: 'finance.prepare' }, REQUEST: { view: 'finance.view', edit: 'finance.prepare' }, BOOK_ENTRY: { view: 'books.view', edit: 'books.record' }, PETTY_ENTRY: { view: 'books.view', edit: 'pettycash.keep' }, AR_RECEIPT: { view: 'ar.receipt', edit: 'ar.receipt' } };
const notYours = (type: Owner) => (type === 'AR_RECEIPT' ? err(403, 'PERMISSION_DENIED', 'Only those who record or confirm company payments see their papers.') : err(403, 'BRANCH_NOT_ALLOWED', 'You do not have this permission for that branch.'));
const RESOURCE: Record<Owner, string> = { VOUCHER: 'voucher', REQUEST: 'expense_request', BOOK_ENTRY: 'book_entry', PETTY_ENTRY: 'book_entry', AR_RECEIPT: 'ar_receipt' };

/** Copies of invoices and receipts kept with a voucher (a bill, a payment, any entry) or an expense request. Stored on the server's private disk folder and opened only through a route that checks the branch. */
@Injectable()
export class AttachmentsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(MediaService) private readonly media: MediaService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}

  /** The branches an owner touches, and whether it is finished (a posted voucher, a billed request) — which stops papers being taken away. */
  private async ownerInfo(trx: Trx, type: Owner, id: string): Promise<{ branches: Array<string | null>; locked: boolean }> {
    if (type === 'VOUCHER') {
      const v = await trx.selectFrom('voucher').select(['id', 'status']).where('id', '=', id).executeTakeFirst(); if (!v) throw err(404, 'NOT_FOUND', 'No such voucher');
      const lines = await trx.selectFrom('voucher_line').select('property_id').where('voucher_id', '=', id).execute();
      return { branches: lines.map((l) => l.property_id), locked: v.status === 'POSTED' };
    }
    if (type === 'BOOK_ENTRY' || type === 'PETTY_ENTRY') {
      const e = await trx.selectFrom('book_entry as e').leftJoin('petty_claim as c', (j) => j.onRef('c.id', '=', 'e.petty_claim_id').onRef('c.tenant_id', '=', 'e.tenant_id'))
        .select(['e.property_id', 'e.cash_account_id', 'e.voided_at', 'e.book', 'c.status as claim']).where('e.id', '=', id).executeTakeFirst();
      if (!e || (e.book === 'PETTY') !== (type === 'PETTY_ENTRY')) throw err(404, 'NOT_FOUND', 'No such entry');
      // once a petty cash summary is sent, its bills are what the approver is looking at: they stay until it is sent back
      const of = e.cash_account_id ? await branchesOf(trx, e.cash_account_id) : null;                    // a cash account's papers belong to the branches that hand their cash over there
      return { branches: of ? (of.length ? of : [null]) : [e.property_id], locked: !!e.voided_at || e.claim === 'SUBMITTED' || e.claim === 'APPROVED' };
    }
    if (type === 'AR_RECEIPT') {
      // a company's payment belongs to no branch: whoever may see (or record) company payments may see (or add) its papers
      const r = await trx.selectFrom('ar_receipt').select('status').where('id', '=', id).executeTakeFirst(); if (!r) throw err(404, 'NOT_FOUND', 'No such payment');
      return { branches: [], locked: r.status !== 'PENDING_VERIFICATION' };
    }
    const r = await trx.selectFrom('expense_request').select(['property_id', 'status']).where('id', '=', id).executeTakeFirst(); if (!r) throw err(404, 'NOT_FOUND', 'No such request');
    return { branches: [r.property_id], locked: r.status === 'BILLED' || r.status === 'REJECTED' || r.status === 'CANCELLED' };
  }
  private async mayView(type: Owner, info: { branches: Array<string | null> }) {
    // a company's payment is in no branch, so no branch check stops anyone: its cheques and slips show account numbers and signatures, for those who record or confirm payments only
    if (type === 'AR_RECEIPT') { for (const p of ['ar.receipt', 'ar.verify']) { const sc = await this.scope.of(p); if (sc.all || sc.ids.length) return true; } return false; }
    const sc = await this.scope.of(PERM[type].view); return sc.all || info.branches.every((b) => this.scope.allows(sc, b));
  }
  private dto(a: { id: string; original_name: string; content_type: string; size_bytes: string | number | bigint; uploaded_by: string; uploaded_at: Date | string }) {
    return { id: a.id, name: a.original_name, contentType: a.content_type, sizeBytes: Number(a.size_bytes), uploadedBy: a.uploaded_by, uploadedAt: a.uploaded_at };
  }
  async list(type: Owner, id: string) {
    return this.tdb.tx(async (trx) => {
      const info = await this.ownerInfo(trx, type, id); if (!(await this.mayView(type, info))) throw notYours(type);
      const rows = await trx.selectFrom('finance_attachment').selectAll().where('owner_type', '=', DB_TYPE(type)).where('owner_id', '=', id).where('removed_at', 'is', null).orderBy('uploaded_at').execute();
      return { items: rows.map((r) => this.dto(r)), locked: info.locked };
    });
  }
  async add(userId: string, type: Owner, id: string, name: string, data: Buffer) {
    const stored = await this.media.storePrivate(data);
    try {
      return await this.tdb.tx(async (trx) => {
        const info = await this.ownerInfo(trx, type, id); await this.scope.assert(PERM[type].edit, info.branches);
        // a company's payment is checked against its papers: once it is confirmed or turned down, nothing is added to what the checker saw
        if (type === 'AR_RECEIPT' && info.locked) throw err(409, 'ATTACHMENT_LOCKED', 'This payment is already decided, so its papers cannot change');
        const n = Number((await trx.selectFrom('finance_attachment').select((e) => e.fn.countAll().as('n')).where('owner_type', '=', DB_TYPE(type)).where('owner_id', '=', id).where('removed_at', 'is', null).executeTakeFirst())?.n ?? 0);
        if (n >= MAX_PER_OWNER) throw err(409, 'ATTACHMENT_LIMIT', `At most ${MAX_PER_OWNER} files can be kept with one entry`);
        const r = await trx.insertInto('finance_attachment').values({ tenant_id: currentTenant().tenantId, owner_type: DB_TYPE(type), owner_id: id, file_name: stored.fileName, original_name: name.slice(0, 200) || 'file', content_type: stored.contentType, size_bytes: String(stored.size), uploaded_by: userId } as never).returning('id').executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'finance.attachment.add', resourceType: RESOURCE[type], resourceId: id, after: { attachmentId: r.id, name, size: stored.size } });
        return { id: r.id };
      });
    } catch (e) { await this.media.removePrivate(stored.fileName); throw e; }
  }
  async open(type: Owner, id: string, attId: string) {
    const a = await this.tdb.tx(async (trx) => {
      const info = await this.ownerInfo(trx, type, id); if (!(await this.mayView(type, info))) throw notYours(type);
      const row = await trx.selectFrom('finance_attachment').select(['file_name', 'original_name']).where('id', '=', attId).where('owner_type', '=', DB_TYPE(type)).where('owner_id', '=', id).where('removed_at', 'is', null).executeTakeFirst();
      if (!row) throw err(404, 'NOT_FOUND', 'No such file'); return row;
    });
    return { ...(await this.media.openPrivate(a.file_name)), name: a.original_name };
  }
  /** A paper can be taken away only while the entry is still being prepared; once it is posted (or billed) it stays as evidence. */
  async remove(userId: string, type: Owner, id: string, attId: string) {
    const gone = await this.tdb.tx(async (trx) => {
      const info = await this.ownerInfo(trx, type, id); await this.scope.assert(PERM[type].edit, info.branches);
      if (info.locked) throw err(409, 'ATTACHMENT_LOCKED', 'This entry is finished, so its papers stay as evidence');
      const row = await trx.selectFrom('finance_attachment').select(['file_name']).where('id', '=', attId).where('owner_type', '=', DB_TYPE(type)).where('owner_id', '=', id).where('removed_at', 'is', null).executeTakeFirst(); if (!row) throw err(404, 'NOT_FOUND', 'No such file');
      await trx.updateTable('finance_attachment').set({ removed_at: new Date().toISOString(), removed_by: userId } as never).where('id', '=', attId).execute();
      await this.audit.record(trx, { action: 'finance.attachment.remove', resourceType: RESOURCE[type], resourceId: id, after: { attachmentId: attId } });
      return row.file_name;
    });
    await this.media.removePrivate(gone);
    return { removed: true };
  }
}

/** The one file of an upload, read no further than the most a kept paper may be. */
export const file = async (req: FastifyRequest) => { const { name, data } = await readUpload(req); return { name, data }; };
const uuid = () => new ParseUUIDPipe();

/** Sends a kept file inline, never cached, and never read as anything but what it is. */
export function sendFile(f: { type: string; name: string; stream: () => NodeJS.ReadableStream }, reply: FastifyReply) {
  reply.header('Content-Type', f.type).header('Content-Disposition', `inline; filename="${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
  return new StreamableFile(f.stream() as never);
}

@Controller('v1/finance')
export class AttachmentsController {
  constructor(@Inject(AttachmentsService) private readonly svc: AttachmentsService) {}
  private me() { return currentTenant().actorId!; }
  private send(f: Awaited<ReturnType<AttachmentsService['open']>>, reply: FastifyReply) { return sendFile(f, reply); }
  @Get('vouchers/:id/files') @RequirePermission('finance.view', ANY) listV(@Param('id', uuid()) id: string) { return this.svc.list('VOUCHER', id); }
  @Post('vouchers/:id/files') @RequirePermission('finance.prepare', ANY) async addV(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await file(req); return this.svc.add(this.me(), 'VOUCHER', id, f.name, f.data); }
  @Get('vouchers/:id/files/:fid') @RequirePermission('finance.view', ANY) async getV(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) { return this.send(await this.svc.open('VOUCHER', id, fid), reply); }
  @Delete('vouchers/:id/files/:fid') @HttpCode(200) @RequirePermission('finance.prepare', ANY) delV(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.remove(this.me(), 'VOUCHER', id, fid); }
  @Get('requests/:id/files') @RequirePermission('finance.view', ANY) listR(@Param('id', uuid()) id: string) { return this.svc.list('REQUEST', id); }
  @Post('requests/:id/files') @RequirePermission('finance.prepare', ANY) async addR(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await file(req); return this.svc.add(this.me(), 'REQUEST', id, f.name, f.data); }
  @Get('requests/:id/files/:fid') @RequirePermission('finance.view', ANY) async getR(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) { return this.send(await this.svc.open('REQUEST', id, fid), reply); }
  @Delete('requests/:id/files/:fid') @HttpCode(200) @RequirePermission('finance.prepare', ANY) delR(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.remove(this.me(), 'REQUEST', id, fid); }
}

/** The bills kept with a Bank Book, Cash Book or petty cash entry. */
@Controller('v1/books')
export class BookFilesController {
  constructor(@Inject(AttachmentsService) private readonly svc: AttachmentsService) {}
  private me() { return currentTenant().actorId!; }
  @Get('entries/:id/files') @RequirePermission('books.view', ANY) list(@Param('id', uuid()) id: string) { return this.svc.list('BOOK_ENTRY', id); }
  @Post('entries/:id/files') @RequirePermission('books.record', ANY) async add(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await file(req); return this.svc.add(this.me(), 'BOOK_ENTRY', id, f.name, f.data); }
  @Get('entries/:id/files/:fid') @RequirePermission('books.view', ANY) async get(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) { return sendFile(await this.svc.open('BOOK_ENTRY', id, fid), reply); }
  @Delete('entries/:id/files/:fid') @HttpCode(200) @RequirePermission('books.record', ANY) del(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.remove(this.me(), 'BOOK_ENTRY', id, fid); }
}

/** The bills kept with a petty cash entry. */
@Controller('v1/petty')
export class PettyFilesController {
  constructor(@Inject(AttachmentsService) private readonly svc: AttachmentsService) {}
  private me() { return currentTenant().actorId!; }
  @Get('entries/:id/files') @RequirePermission('books.view', ANY) list(@Param('id', uuid()) id: string) { return this.svc.list('PETTY_ENTRY', id); }
  @Post('entries/:id/files') @RequirePermission('pettycash.keep', ANY) async add(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await file(req); return this.svc.add(this.me(), 'PETTY_ENTRY', id, f.name, f.data); }
  @Get('entries/:id/files/:fid') @RequirePermission('books.view', ANY) async get(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) { return sendFile(await this.svc.open('PETTY_ENTRY', id, fid), reply); }
  @Delete('entries/:id/files/:fid') @HttpCode(200) @RequirePermission('pettycash.keep', ANY) del(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.remove(this.me(), 'PETTY_ENTRY', id, fid); }
}

/** The picture of a company's cheque or pay order, the bank's deposit slip, or the proof of a transfer. */
@Controller('v1/ar/receipts')
export class CompanyPaymentFilesController {
  constructor(@Inject(AttachmentsService) private readonly svc: AttachmentsService) {}
  private me() { return currentTenant().actorId!; }
  @Get(':id/files') @RequirePermission('company.view', ANY) list(@Param('id', uuid()) id: string) { return this.svc.list('AR_RECEIPT', id); }
  @Post(':id/files') @RequirePermission('ar.receipt', ANY) async add(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await file(req); return this.svc.add(this.me(), 'AR_RECEIPT', id, f.name, f.data); }
  @Get(':id/files/:fid') @RequirePermission('company.view', ANY) async get(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) { return sendFile(await this.svc.open('AR_RECEIPT', id, fid), reply); }
  @Delete(':id/files/:fid') @HttpCode(200) @RequirePermission('ar.receipt', ANY) del(@Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.remove(this.me(), 'AR_RECEIPT', id, fid); }
}
