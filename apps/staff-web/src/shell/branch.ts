import { useCallback } from 'react';
import { mayLeave } from '../lib/unsaved.js';
import { useAuth } from '../state.js';
import { forgetRecords, here, navigate } from './router.js';

/** The setup page of one property is open: it has its own branch in the address, so it moves with the branch picker. */
const onPropertyPage = (full: string): URLSearchParams | null => { const [p, q = ''] = full.split('?'); const s = new URLSearchParams(q); return p === '/admin' && s.get('tab') === 'properties' && s.get('p') ? s : null; };

/** Guest information and its Urdu are written branch after branch, and start afresh for each. */
const onGuestInfo = (full: string): boolean => { const [p, q = ''] = full.split('?'); return p === '/admin' && ['guestinfo', 'guesturdu'].includes(new URLSearchParams(q).get('tab') ?? ''); };

/** Changes the branch everyone sees at the top. Whatever was open belongs to the branch just left, so no section goes back to it; a property's page and Guest information turn to the new branch, any other screen gives way to Today. */
export function useSwitchBranch(): (id: string) => void {
  const { setPropertyId } = useAuth();
  return useCallback((id) => {
    if (!mayLeave()) return;
    const open = onPropertyPage(here()); const stay = onGuestInfo(here()); forgetRecords(); setPropertyId(id);
    if (open) { open.set('p', id); navigate(`/admin?${open.toString()}`); } else if (!stay) navigate('/today');
  }, [setPropertyId]);
}
