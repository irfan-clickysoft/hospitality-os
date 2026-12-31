import type { NotOnline } from './api.js';
import { businessHref, hotelOf } from './flow.js';
import { useWords } from './locale.js';
import { CallButtons } from './Search.js';
import { Top, brandStyle } from './ui.js';

const reachable = (b: NotOnline['branches'][number]) => Boolean(b.phone ?? b.landline ?? b.whatsapp);
/** A branch by its name, with its city when the name does not say it. */
const whereOf = (b: NotOnline['branches'][number]) => (b.city && !b.name.toLowerCase().includes(b.city.toLowerCase()) ? `${b.name}, ${b.city}` : b.name);

/**
 * A page address of a business that is there, but takes no bookings (its page is off, in test or paused; which one is not said): the
 * hotel's name, how to call it (its mobile and its landline, each with a button), and the page of all branches when another branch takes
 * bookings. Any other address says only "not found".
 */
export function Away({ business, hotel }: { business: string; hotel: NotOnline }) {
  const { t } = useWords();
  const calls = hotel.branches.filter(reachable);
  return (
    <div className="bp" style={brandStyle(null)}>
      <Top name={hotel.business} logoUrl={null} />
      <main className="bp-empty bp-away">
        <h1>{t('away', { name: hotel.business })}</h1>
        {hotel.elsewhere && <a className="bp-primary bp-big" href={businessHref(business, hotelOf())}>{t('away.others')}</a>}
        {calls.length > 0 && <p>{t('away.call')}</p>}
        {calls.length > 0 && (
          <ul className="bp-away-list">
            {calls.map((b, i) => <li key={i}>{calls.length > 1 && <h2>{whereOf(b)}</h2>}<CallButtons page={{ branch: b }} both /></li>)}
          </ul>
        )}
      </main>
    </div>
  );
}
