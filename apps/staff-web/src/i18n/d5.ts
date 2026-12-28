// Phase 2, work package D5 (docs/opera-gap-analysis/03-phase-2-plan.md): travel agents and commission.
export const d5En = {
  // slice 1: travel agent profiles, the agent on a booking or quotation, and who a rate is sold to
  'ag.kindLabel': 'Kind', 'ag.k.COMPANY': 'Company', 'ag.k.TRAVEL_AGENT': 'Travel agent',
  'ag.ks.all': 'All', 'ag.ks.COMPANY': 'Companies', 'ag.ks.TRAVEL_AGENT': 'Travel agents', 'ag.new': 'New travel agent',
  'ag.iata': 'IATA number', 'ag.pct': 'Commission %', 'ag.base': 'Commission on', 'ag.b.ROOM': 'the room charge', 'ag.b.ROOM_EXTRAS': 'the room and extras',
  'ag.settlement': 'How the commission is settled', 'ag.s.WE_PAY': 'We pay it against their invoice', 'ag.s.THEY_DEDUCT': 'They keep it out of what they pay us',
  'ag.onFees': 'Commission on cancellation and no-show fees too', 'ag.onFeesShort': 'also on fees',
  'ag.termsHelp': 'One profile for every branch. Changing the commission asks for your second factor.',
  'ag.commission': 'Commission', 'ag.terms': '{pct}% of {base}; {how}', 'ag.noTerms': 'Not set',
  'ag.agent': 'Travel agent', 'ag.none': 'No travel agent',
  'ag.soldTo': 'Who can book this rate', 'ag.a.PUBLIC': 'Everyone', 'ag.a.CORPORATE': 'Only the companies chosen', 'ag.a.AGENT': 'Only the travel agents chosen',
  'ag.whichAgents': 'Travel agents', 'ag.whichCompanies': 'Companies', 'ag.noAgents': 'No travel agents yet. Add one under Companies.', 'ag.noCompanies': 'No companies yet.',
  'ag.soldToHelp': 'A booking gets this rate only when it names one of them, as its company or the travel agent it comes through.',
  'err.AGENT_ONLY': 'Only a travel agent has an IATA number and commission terms.', 'err.DUPLICATE_IATA': 'Another travel agent already has that IATA number.',
  'err.AGENT_IN_USE': 'Bookings or quotations name this travel agent, so it stays an agent.', 'err.AGENT_NOT_FOUND': 'That travel agent does not exist.',
  'err.NOT_AN_AGENT': 'That is a company, not a travel agent.', 'err.AGENT_LOCKED': 'Commission has already been worked out for this stay, so its travel agent can no longer be changed.',
  'err.RATE_NEEDS_AGENT': 'A room is on a rate for its contracted agent or company only. Change the rate first.',
};

export const d5Ur: Record<keyof typeof d5En, string> = {
  'ag.kindLabel': 'قسم', 'ag.k.COMPANY': 'کمپنی', 'ag.k.TRAVEL_AGENT': 'ٹریول ایجنٹ',
  'ag.ks.all': 'سب', 'ag.ks.COMPANY': 'کمپنیاں', 'ag.ks.TRAVEL_AGENT': 'ٹریول ایجنٹ', 'ag.new': 'نیا ٹریول ایجنٹ',
  'ag.iata': 'IATA نمبر', 'ag.pct': 'کمیشن %', 'ag.base': 'کمیشن کس پر', 'ag.b.ROOM': 'کمرے کا کرایہ', 'ag.b.ROOM_EXTRAS': 'کمرہ اور اضافی چیزیں',
  'ag.settlement': 'کمیشن کیسے ادا ہو', 'ag.s.WE_PAY': 'ہم ان کے بل پر ادا کرتے ہیں', 'ag.s.THEY_DEDUCT': 'وہ ہمیں ادائیگی میں سے کاٹ لیتے ہیں',
  'ag.onFees': 'منسوخی اور نو شو فیس پر بھی کمیشن', 'ag.onFeesShort': 'فیس پر بھی',
  'ag.termsHelp': 'سب برانچوں کے لیے ایک ہی پروفائل۔ کمیشن بدلنے پر دوسری تصدیق مانگی جاتی ہے۔',
  'ag.commission': 'کمیشن', 'ag.terms': '{base} کا {pct}%؛ {how}', 'ag.noTerms': 'طے نہیں',
  'ag.agent': 'ٹریول ایجنٹ', 'ag.none': 'کوئی ٹریول ایجنٹ نہیں',
  'ag.soldTo': 'یہ ریٹ کون بُک کر سکتا ہے', 'ag.a.PUBLIC': 'ہر کوئی', 'ag.a.CORPORATE': 'صرف چنی ہوئی کمپنیاں', 'ag.a.AGENT': 'صرف چنے ہوئے ٹریول ایجنٹ',
  'ag.whichAgents': 'ٹریول ایجنٹ', 'ag.whichCompanies': 'کمپنیاں', 'ag.noAgents': 'ابھی کوئی ٹریول ایجنٹ نہیں۔ کمپنیوں میں شامل کریں۔', 'ag.noCompanies': 'ابھی کوئی کمپنی نہیں۔',
  'ag.soldToHelp': 'بکنگ کو یہ ریٹ تب ملتا ہے جب اس میں ان میں سے کسی کا نام ہو، کمپنی کے طور پر یا اس ٹریول ایجنٹ کے طور پر جس کے ذریعے آئی۔',
  'err.AGENT_ONLY': 'IATA نمبر اور کمیشن کی شرائط صرف ٹریول ایجنٹ کی ہوتی ہیں۔', 'err.DUPLICATE_IATA': 'یہ IATA نمبر پہلے ہی کسی اور ٹریول ایجنٹ کا ہے۔',
  'err.AGENT_IN_USE': 'بکنگز یا کوٹیشنز میں اس ٹریول ایجنٹ کا نام ہے، اس لیے یہ ایجنٹ ہی رہے گا۔', 'err.AGENT_NOT_FOUND': 'یہ ٹریول ایجنٹ موجود نہیں۔',
  'err.NOT_AN_AGENT': 'یہ کمپنی ہے، ٹریول ایجنٹ نہیں۔', 'err.AGENT_LOCKED': 'اس قیام کا کمیشن بن چکا ہے، اس لیے اب ٹریول ایجنٹ نہیں بدلا جا سکتا۔',
  'err.RATE_NEEDS_AGENT': 'ایک کمرہ ایسے ریٹ پر ہے جو صرف اس کے معاہدے والے ایجنٹ یا کمپنی کے لیے ہے۔ پہلے ریٹ بدلیں۔',
};
