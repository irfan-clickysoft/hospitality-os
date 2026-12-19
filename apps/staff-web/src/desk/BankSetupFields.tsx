import { useT } from '../i18n/index.js';

export interface BankSetupValue { accountType: string; purpose: string; branchIds: string[] }
export const ACCOUNT_TYPES = ['CURRENT', 'SAVINGS', 'OTHER'] as const;
export const PURPOSES = ['COLLECTIONS', 'EXPENSES', 'BOTH', 'PAYROLL', 'REFUNDS', 'OTHER'] as const;

/** How the books use a bank account: its type, what it is for, and the branches that use it. The same fields in Finance → Banks and when the account is added. */
export function BankSetupFields({ value, onChange, branches }: { value: BankSetupValue; onChange: (v: BankSetupValue) => void; branches: Array<{ id: string; name: string }> }) {
  const { t } = useT();
  return (<>
    <div className="grid2">
      <label>{t('fin.accType')}<select value={value.accountType} onChange={(e) => onChange({ ...value, accountType: e.target.value })}>{ACCOUNT_TYPES.map((x) => <option key={x} value={x}>{t(`fin.at.${x}` as never)}</option>)}</select></label>
      <label>{t('fin.purpose')}<select value={value.purpose} onChange={(e) => onChange({ ...value, purpose: e.target.value })}>{PURPOSES.map((x) => <option key={x} value={x}>{t(`fin.pu.${x}` as never)}</option>)}</select></label>
    </div>
    <fieldset><legend>{t('fin.usedBy')}</legend>{branches.map((b) => <label key={b.id} className="check"><input type="checkbox" checked={value.branchIds.includes(b.id)} onChange={(e) => onChange({ ...value, branchIds: e.target.checked ? [...value.branchIds, b.id] : value.branchIds.filter((x) => x !== b.id) })} /> {b.name}</label>)}</fieldset>
  </>);
}
