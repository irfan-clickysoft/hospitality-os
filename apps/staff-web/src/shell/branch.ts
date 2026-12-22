import { useCallback } from 'react';
import { useAuth } from '../state.js';
import { forgetRecords, here, navigate } from './router.js';

/** The setup page of one property is open: it has its own branch in the address, so it moves with the branch picker. */
const onPropertyPage = (full: string): URLSearchParams | null => { const [p, q = ''] = full.split('?'); const s = new URLSearchParams(q); return p === '/admin' && s.get('tab') === 'properties' && s.get('p') ? s : null; };

/** Changes the branch everyone sees at the top. Whatever was open belongs to the branch just left, so no section goes back to it; a property's page turns to the new branch, any other screen gives way to Today. */
export function useSwitchBranch(): (id: string) => void {
  const { setPropertyId } = useAuth();
  return useCallback((id) => {
    const open = onPropertyPage(here()); forgetRecords(); setPropertyId(id);
    if (open) { open.set('p', id); navigate(`/admin?${open.toString()}`); } else navigate('/today');
  }, [setPropertyId]);
}
