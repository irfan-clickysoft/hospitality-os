/**
 * A room's housekeeping state, and whether a guest can be given it now. A room being cleaned, still dirty, or waiting for a quick touch-up
 * (PICKUP, Phase 2 D4 slice 2: switched on per branch) is not ready; a clean or inspected room is.
 */
export type HkStatus = 'CLEAN' | 'DIRTY' | 'CLEANING' | 'INSPECTED' | 'PICKUP';
export const notReady = (hk: string | null | undefined): boolean => hk === 'DIRTY' || hk === 'CLEANING' || hk === 'PICKUP';
