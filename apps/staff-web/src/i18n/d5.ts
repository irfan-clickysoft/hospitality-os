// Phase 2, work package D5 (docs/opera-gap-analysis/03-phase-2-plan.md): what the business's commission agents (ag.ts) gained here: an IATA number,
// the company that bills for them, how their commission is settled, commission on fees, who a rate is sold to, and a rate plan's own commission.
export const d5En = {
  // the agent's profile, beside its terms
  'ag.iata': 'IATA number', 'ag.billTo': 'Company that bills for them',
  'ag.settlement': 'How the commission is settled', 'ag.s.WE_PAY': 'We pay it against their invoice', 'ag.s.THEY_DEDUCT': 'They keep it out of what they pay us',
  'ag.onFees': 'Commission on cancellation and no-show fees too', 'ag.onFeesShort': 'also on fees',
  // who a rate is sold to
  'ag.soldTo': 'Who can book this rate', 'ag.a.PUBLIC': 'Everyone', 'ag.a.CORPORATE': 'Only the companies chosen', 'ag.a.AGENT': 'Only the agents chosen',
  'ag.whichAgents': 'Agents', 'ag.whichCompanies': 'Companies', 'ag.noAgents': 'No agents yet. Add them under Finance, Commission agents.', 'ag.noCompanies': 'No companies yet.',
  'ag.soldToHelp': 'A booking gets this rate only when it names one of them, as its company or the agent who brought it.',
  'err.DUPLICATE_IATA': 'Another agent already has that IATA number.',
  'err.RATE_NEEDS_AGENT': 'A room is on a rate for its contracted agent or company only. Change the rate first.',
  // commission per rate plan, on fees, and the reports
  'ag.pc.title': 'Commission on this rate', 'ag.pc.theirs': 'The agent’s or the booking source’s', 'ag.pc.own': 'A percentage of its own', 'ag.pc.ownIs': 'Its own: {pct}%',
  'ag.pc.none': 'None: this rate earns no commission', 'ag.pc.help': 'Its own percentage takes the place of a percentage agent’s or the booking source’s, which still say how it is settled; an agent paid a fixed amount keeps it. A rate that earns none earns none for anyone.',
  'ag.owedByAgent': 'Owed to agents', 'ag.calledOff': 'Called off', 'ag.feeEntry': 'cancellation or no-show fee',
  'ag.from.AGENT': 'agent’s terms', 'ag.from.RATE_PLAN': 'rate plan’s', 'ag.from.SOURCE': 'booking source’s',
  'err.NOT_COMMISSIONABLE': 'A rate that earns no commission has no commission percentage of its own.', 'err.COMMISSION_CANCELLED': 'This commission was called off: the fee it was on was taken back.',
};

export const d5Ur: Record<keyof typeof d5En, string> = {
  'ag.iata': 'IATA نمبر', 'ag.billTo': 'ان کا بل بھیجنے والی کمپنی',
  'ag.settlement': 'کمیشن کیسے ادا ہو', 'ag.s.WE_PAY': 'ہم ان کے بل پر ادا کرتے ہیں', 'ag.s.THEY_DEDUCT': 'وہ ہمیں ادائیگی میں سے کاٹ لیتے ہیں',
  'ag.onFees': 'منسوخی اور نو شو فیس پر بھی کمیشن', 'ag.onFeesShort': 'فیس پر بھی',
  'ag.soldTo': 'یہ ریٹ کون بُک کر سکتا ہے', 'ag.a.PUBLIC': 'ہر کوئی', 'ag.a.CORPORATE': 'صرف چنی ہوئی کمپنیاں', 'ag.a.AGENT': 'صرف چنے ہوئے ایجنٹ',
  'ag.whichAgents': 'ایجنٹ', 'ag.whichCompanies': 'کمپنیاں', 'ag.noAgents': 'ابھی کوئی ایجنٹ نہیں۔ فنانس، کمیشن ایجنٹ میں شامل کریں۔', 'ag.noCompanies': 'ابھی کوئی کمپنی نہیں۔',
  'ag.soldToHelp': 'بکنگ کو یہ ریٹ تب ملتا ہے جب اس میں ان میں سے کسی کا نام ہو، کمپنی کے طور پر یا اس ایجنٹ کے طور پر جو مہمان لایا۔',
  'err.DUPLICATE_IATA': 'یہ IATA نمبر پہلے ہی کسی اور ایجنٹ کا ہے۔',
  'err.RATE_NEEDS_AGENT': 'ایک کمرہ ایسے ریٹ پر ہے جو صرف اس کے معاہدے والے ایجنٹ یا کمپنی کے لیے ہے۔ پہلے ریٹ بدلیں۔',
  'ag.pc.title': 'اس ریٹ پر کمیشن', 'ag.pc.theirs': 'ایجنٹ یا بکنگ کے ذریعے والا', 'ag.pc.own': 'اس کا اپنا فیصد', 'ag.pc.ownIs': 'اپنا: {pct}%',
  'ag.pc.none': 'کوئی نہیں: اس ریٹ پر کمیشن نہیں بنتا', 'ag.pc.help': 'اس کا اپنا فیصد فیصد والے ایجنٹ یا بکنگ کے ذریعے والے فیصد کی جگہ لیتا ہے، ادائیگی کا طریقہ انہی کا رہتا ہے؛ مقررہ رقم والے ایجنٹ کی رقم وہی رہتی ہے۔ جس ریٹ پر کمیشن نہیں، اس پر کسی کا نہیں بنتا۔',
  'ag.owedByAgent': 'ایجنٹوں کا واجب', 'ag.calledOff': 'منسوخ شدہ', 'ag.feeEntry': 'منسوخی یا نو شو فیس',
  'ag.from.AGENT': 'ایجنٹ کی شرائط', 'ag.from.RATE_PLAN': 'ریٹ پلان کا', 'ag.from.SOURCE': 'بکنگ کے ذریعے کا',
  'err.NOT_COMMISSIONABLE': 'جس ریٹ پر کمیشن نہیں بنتا اس کا اپنا کمیشن فیصد نہیں ہوتا۔', 'err.COMMISSION_CANCELLED': 'یہ کمیشن منسوخ ہو چکا ہے: جس فیس پر تھا وہ واپس لے لی گئی۔',
};
