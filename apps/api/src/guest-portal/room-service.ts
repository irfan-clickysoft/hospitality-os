import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { TenantDb } from '../db/tenant-db.js';
import { FnbService } from '../fnb/fnb.service.js';
import { MenuLine } from '../fnb/schemas.js';
import { MenuService } from '../menu/menu.service.js';
import { uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/** What a guest sends to order: the room (only when more than one room on the booking is checked in), a note for the kitchen, and the dishes. */
export const GuestOrderBody = z.object({ reservationRoomId: uuid.optional(), note: z.string().trim().max(300).nullish(), lines: z.array(MenuLine).min(1).max(20) });

type StaffView = Awaited<ReturnType<FnbService['view']>>;
type Card = Awaited<ReturnType<MenuService['tree']>>['menus'][number]['categories'][number]['items'][number];

/** An order as the guest sees it: what was ordered, where it is, and what it costs. Not the kitchen's notes, who took it, or why staff cancelled it. */
const guestOrder = (v: StaffView) => ({
  id: v.id, number: v.number, status: v.status, room: v.room, total: v.total, createdAt: v.createdAt, readyAt: v.readyAt, deliveredAt: v.deliveredAt, note: v.note,
  placedByYou: v.source === 'GUEST', canCancel: v.source === 'GUEST' && v.status === 'NEW',
  lines: v.lines.map((l) => ({ id: l.id, name: l.name, variant: l.variant, modifiers: ((l.modifiers ?? []) as Array<{ name: string }>).map((m) => m.name), removed: l.removed, quantity: l.quantity, total: l.total, note: l.note })),
});
/** A dish on the listing, without stock counts or the order it is kept in. */
const card = (c: Card) => ({
  id: c.id, name: c.name, nameUr: c.nameUr, shortDescription: c.shortDescription, price: c.price, discountedPrice: c.discountedPrice, serves: c.serves, servingSize: c.servingSize,
  prepMinMinutes: c.prepMinMinutes, prepMaxMinutes: c.prepMaxMinutes, dietary: c.dietary, spiceLevel: c.spiceLevel, allergensContain: c.allergensContain,
  orderable: c.orderable, unavailableReason: c.unavailableReason, image: c.image, variants: c.variants, hasModifiers: c.hasModifiers,
});

/**
 * Room service on the guest's own booking link. While someone on the booking is checked in, the guest sees the menus of the outlets the hotel has opened to guests,
 * orders to their room, and follows the order; the kitchen gets it like any other order, and it goes on the bill when it is delivered.
 */
@Injectable()
export class GuestRoomService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FnbService) private readonly fnb: FnbService, @Inject(MenuService) private readonly menus: MenuService) {}

  /** The booking's rooms that are in the house now, the outlets open to guests, and whether the bill can still take charges. */
  private async state(trx: Trx, reservationId: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'property_id']).where('id', '=', reservationId).executeTakeFirstOrThrow();
    const [rooms, outlets, folio] = await Promise.all([
      sql<{ id: string; room: string }>`SELECT l.id, rm.number AS room FROM reservation_room l JOIN room_assignment a ON a.assignment_ref = l.id AND a.status = 'IN_HOUSE' JOIN room rm ON rm.id = a.room_id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.reservation_id = ${reservationId} AND l.status = 'CHECKED_IN' ORDER BY l.line_no`.execute(trx),
      trx.selectFrom('outlet').select(['id', 'name']).where('property_id', '=', r.property_id).where('guest_orders', '=', true).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('name').execute(),
      trx.selectFrom('folio').select('status').where('reservation_id', '=', reservationId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst(),
    ]);
    return { propertyId: r.property_id, rooms: rooms.rows.map((x) => ({ id: x.id, roomNumber: x.room })), outlets, billOpen: !folio || folio.status === 'OPEN' };
  }
  private mustOrder(st: Awaited<ReturnType<GuestRoomService['state']>>) {
    if (!st.outlets.length) throw new NotFoundException({ code: 'NO_ROOM_SERVICE', message: 'Room service is not offered here. Please call the front desk.' });
    if (!st.rooms.length) throw fail(409, 'NOT_IN_HOUSE', 'You can order to your room once you have checked in.');
    if (!st.billOpen) throw fail(409, 'BILL_CLOSED', 'Your bill is closed. Please call the front desk.');
  }
  private async list(trx: Trx, reservationId: string) {
    // what the kitchen still has to have approved, or was refused, is between the staff: the guest sees it once it is theirs
    const rows = await trx.selectFrom('fnb_order').selectAll().where('reservation_id', '=', reservationId).where((w) => w.or([w('approval', 'is', null), w('approval', '=', 'APPROVED')])).orderBy('created_at', 'desc').limit(30).execute();
    const out = []; for (const o of rows) out.push(guestOrder(await this.fnb.view(trx, o)));
    return out;
  }

  /** For the booking page: nothing when the hotel offers no room service here and nothing was ordered; else whether the guest can order now, and their orders. */
  async forPage(trx: Trx, reservationId: string) {
    const st = await this.state(trx, reservationId);
    const orders = await this.list(trx, reservationId);
    if (!st.outlets.length && !orders.length) return null;
    return { offered: st.outlets.length > 0, canOrder: st.outlets.length > 0 && st.rooms.length > 0 && st.billOpen, orders };
  }

  async orders(reservationId: string) { return this.tdb.tx(async (trx) => ({ items: await this.list(trx, reservationId) })); }

  /** The menus a guest can order from now, dish by dish, with the rooms the food can go to. */
  async menu(reservationId: string) {
    const st = await this.tdb.tx((trx) => this.state(trx, reservationId));
    this.mustOrder(st);
    let currency = 'PKR'; const outlets = [];
    for (const o of st.outlets) {
      const tr = await this.menus.tree(st.propertyId, o.id, false); currency = tr.currency;
      const menus = tr.menus.map((m) => ({ id: m.id, name: m.name, availableFrom: m.availableFrom, availableTo: m.availableTo,
        categories: m.categories.map((c) => ({ id: c.id, name: c.name, nameUr: c.nameUr, description: c.description, items: c.items.map(card) })).filter((c) => c.items.length) })).filter((m) => m.categories.length);
      if (menus.length) outlets.push({ id: tr.outlet.id, name: tr.outlet.name, kind: tr.outlet.kind, description: tr.outlet.description, openingNote: tr.outlet.openingNote, menus });
    }
    return { currency, rooms: st.rooms, outlets };
  }

  /** One dish with its sizes and choices, for the guest to pick before adding it. */
  async item(reservationId: string, itemId: string) {
    const st = await this.tdb.tx((trx) => this.state(trx, reservationId));
    this.mustOrder(st);
    const x = await this.menus.item(st.propertyId, itemId);
    if (!x.active || !x.outletId || !st.outlets.some((o) => o.id === x.outletId)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This dish is not on the menu' });
    return {
      ...card(x as never), description: x.description, portionAmount: x.portionAmount, ingredients: x.ingredients, removableIngredients: x.removableIngredients, allergensMay: x.allergensMay,
      calories: x.calories, cuisine: x.cuisine, temperature: x.temperature, minQuantity: x.minQuantity, maxQuantity: x.maxQuantity, specialInstructions: x.specialInstructions,
      variantList: x.variantList.filter((v) => v.active).map((v) => ({ id: v.id, name: v.name, price: v.price, serves: v.serves })),
      modifierGroups: x.modifierGroups.filter((g) => g.active).map((g) => ({ id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect, options: g.options.filter((o) => o.active).map((o) => ({ id: o.id, name: o.name, priceDelta: o.priceDelta })) })),
      media: x.media.map((m) => ({ kind: m.kind, url: m.url, altText: m.altText })),
    };
  }

  async order(reservationId: string, i: z.infer<typeof GuestOrderBody>) {
    const st = await this.tdb.tx((trx) => this.state(trx, reservationId));
    this.mustOrder(st);
    let room = i.reservationRoomId;
    if (!room) { if (st.rooms.length !== 1) throw fail(422, 'ROOM_REQUIRED', 'Choose the room to bring the order to'); room = st.rooms[0]!.id; }
    else if (!st.rooms.some((r) => r.id === room)) throw fail(422, 'NOT_IN_HOUSE', 'That room is not checked in on this booking');
    return guestOrder(await this.fnb.create(st.propertyId, null, { reservationRoomId: room, payDigitally: false, note: i.note, lines: i.lines }, { reservationId }));
  }

  async cancel(reservationId: string, orderId: string) { return guestOrder(await this.fnb.guestCancel(reservationId, orderId)); }
}
