import { useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAuth, useLive } from '../state.js';
import type { ReservationDetail } from './types.js';

interface Pick { id: string; name: string; phone: string | null }
const useAgents = () => { const { can } = useAuth(); return useLive<{ items: Pick[] }>(can('reservation.view') ? '/v1/booking-agents' : null, 300_000); };
const Options = ({ items }: { items: Pick[] }) => <>{items.map((a) => <option key={a.id} value={a.id}>{a.name}{a.phone ? ` (${a.phone})` : ''}</option>)}</>;

/** Who brought the guest, while making a booking. Nothing is shown until the business has an agent. */
export function AgentField({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { t } = useT(); const items = useAgents().data?.items ?? [];
  if (!items.length) return null;
  return <label>{t('ag.pick')} ({t('common.optional')})<select value={value} onChange={(e) => onChange(e.target.value)}><option value="">{t('ag.noAgent')}</option><Options items={items} /></select></label>;
}

/** The booking's agent on its page: changed here by whoever may change the booking, until commission has been worked out or a room's day of check-out has closed. */
export function AgentLine({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT(); const { can, property } = useAuth(); const items = useAgents().data?.items ?? []; const [msg, setMsg] = useState<string | null>(null);
  const agent = r.agent ?? null;
  if (!agent && (!items.length || r.source.startsWith('OTA_') || !can('reservation.modify'))) return null;
  if (!can('reservation.modify')) return <p className="small muted">{t('ag.agent')}: {agent!.name}</p>;
  const change = async (id: string) => {
    setMsg(null);
    try { await api('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { agentId: id || null, version: r.version }); onChanged(); }
    catch (e) { setMsg(e instanceof ApiError ? t(`err.${e.code}` as Key) : t('err.network')); }
  };
  return (<>
    <p className="small muted"><label>{t('ag.agent')}: <select aria-label={t('ag.agent')} value={agent?.id ?? ''} onChange={(e) => void change(e.target.value)}>
      <option value="">{t('ag.noAgent')}</option>
      {agent && !items.some((a) => a.id === agent.id) && <option value={agent.id}>{agent.name}</option>}
      <Options items={items} /></select></label></p>
    {msg && <p className="small" role="alert">{msg}</p>}
  </>);
}
