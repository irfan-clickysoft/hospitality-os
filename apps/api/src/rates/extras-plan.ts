/**
 * Phase 2, work package D1, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): on which nights a fixed charge, and so an extra booked with the stay, reaches the bill.
 * Pure functions, shared by the posting, the money a booking owes and the guest's page.
 */
import { addDays } from '@hos/domain-types';

/**
 * The night an extra on a given day is charged with: the night of that day, or the stay's last night for something on the day the guest leaves
 * (late check-out, a drop-off at the airport). A day before the stay is charged on its first night.
 */
export function chargeNight(day: string, arrival: string, departure: string): string {
  const last = addDays(departure, -1);
  return day < arrival ? arrival : day > last ? last : day;
}

/**
 * The nights a fixed charge charges, among the nights given (the stay's nights so far, or all of them).
 * A one-off charge falls on its night; if the stay has since been moved, on the first night when its night came before the stay, and on the last night
 * (`lastNight`) when the stay was shortened past it, so an extra booked with the stay is never lost by a change of dates.
 */
export function chargeDays(fc: { frequency: 'NIGHTLY' | 'ONCE'; start_date: string; end_date: string | null }, nights: readonly string[], lastNight?: string): string[] {
  if (!nights.length) return [];
  if (fc.frequency === 'ONCE') {
    let target = fc.start_date < nights[0]! ? nights[0]! : fc.start_date;
    if (lastNight && target > lastNight) target = lastNight;
    return nights.includes(target) ? [target] : [];
  }
  return nights.filter((d) => d >= fc.start_date && (!fc.end_date || d <= fc.end_date));
}
