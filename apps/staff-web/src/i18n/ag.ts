/** Phase 2, work package D5 (first part): commission agents. Same keys in both languages. */
export const agEn = {
  'ag.nav': 'Commission agents', 'ag.help': 'People or firms who bring guests for a share. Choose the agent on the booking; the commission is worked out when the guest checks out, and you pay it here. It never changes the guest’s bill.',
  'ag.agent': 'Commission agent', 'ag.pick': 'Brought by an agent?', 'ag.noAgent': 'No agent', 'ag.name': 'Name', 'ag.phone': 'Phone', 'ag.note': 'Note', 'ag.earns': 'Earns', 'ag.bookings': 'Bookings', 'ag.owed': 'Owed now', 'ag.paid': 'Paid so far',
  'ag.kind': 'How they are paid', 'ag.kind.PERCENT': 'A percentage', 'ag.kind.PER_BOOKING': 'A fixed amount per booking', 'ag.kind.PER_NIGHT': 'A fixed amount per room per night', 'ag.pct': 'Percentage', 'ag.amount': 'Amount',
  'ag.t.PERCENT': '{v}% of the room charge', 'ag.t.PERCENT_EXTRAS': '{v}% of room and extras', 'ag.t.PER_BOOKING': '{v} per booking', 'ag.t.PER_NIGHT': '{v} per room per night', 'ag.r.PER_BOOKING': '{v} per booking', 'ag.r.PER_NIGHT': '{v} per night',
  'ag.h.PERCENT': 'Worked out before tax and after any discount.', 'ag.h.PER_BOOKING': 'Paid once for a booking, however many rooms or nights it has.', 'ag.h.PER_NIGHT': 'Two rooms for three nights count six times.',
  'ag.add': 'Add an agent', 'ag.change': 'Change', 'ag.changeOf': 'Change {name}', 'ag.saved': 'Saved.', 'ag.none': 'No agents yet.', 'ag.off': 'Switched off', 'ag.switchOff': 'Switch off', 'ag.switchOn': 'Switch on',
  'ag.termsNote': 'New terms are for bookings made from now. A booking that already has this agent keeps what was agreed.', 'ag.readOnly': 'Only someone who manages rates for the whole business can change this list.',
  'ag.see': 'See and pay', 'ag.statement': 'Statement',
  'err.AGENT_EXISTS': 'There is already an agent with this name. Add something to tell them apart.', 'err.AGENT_UNKNOWN': 'Choose an agent from the list. This one may have been switched off.', 'err.AGENT_NOT_FOR_OTA': 'A booking from an online travel agency cannot also have a commission agent. The travel agency already takes its commission.',
  'err.AGENT_LOCKED': 'Commission has already been worked out for this stay, so its agent can no longer be changed.', 'err.AGENT_STAY_CLOSED': 'A room of this booking checked out on a day that has since closed, so its agent can no longer be changed.', 'err.AGENT_CURRENCY': 'This agent’s fixed amount is in another currency than the booking.', 'err.COMMISSION_MIXED_AGENTS': 'Pay each agent on their own: the stays chosen are not all for the same agent.',
};

export const agUr: Record<keyof typeof agEn, string> = {
  'ag.nav': 'کمیشن ایجنٹ', 'ag.help': 'وہ لوگ یا ادارے جو حصے کے بدلے مہمان لاتے ہیں۔ بکنگ پر ایجنٹ منتخب کریں؛ مہمان کے چیک آؤٹ پر کمیشن کا حساب ہوتا ہے اور ادائیگی یہاں سے کی جاتی ہے۔ اس سے مہمان کا بل کبھی نہیں بدلتا۔',
  'ag.agent': 'کمیشن ایجنٹ', 'ag.pick': 'کیا کوئی ایجنٹ لایا ہے؟', 'ag.noAgent': 'کوئی ایجنٹ نہیں', 'ag.name': 'نام', 'ag.phone': 'فون', 'ag.note': 'نوٹ', 'ag.earns': 'کمیشن', 'ag.bookings': 'بکنگز', 'ag.owed': 'ابھی واجب الادا', 'ag.paid': 'اب تک ادا شدہ',
  'ag.kind': 'ادائیگی کا طریقہ', 'ag.kind.PERCENT': 'فیصد', 'ag.kind.PER_BOOKING': 'ہر بکنگ پر مقررہ رقم', 'ag.kind.PER_NIGHT': 'ہر کمرے کی ہر رات پر مقررہ رقم', 'ag.pct': 'فیصد', 'ag.amount': 'رقم',
  'ag.t.PERCENT': 'کمرے کے کرائے کا {v}%', 'ag.t.PERCENT_EXTRAS': 'کمرے اور اضافی خدمات کا {v}%', 'ag.t.PER_BOOKING': 'ہر بکنگ پر {v}', 'ag.t.PER_NIGHT': 'ہر کمرے کی ہر رات پر {v}', 'ag.r.PER_BOOKING': 'فی بکنگ {v}', 'ag.r.PER_NIGHT': 'فی رات {v}',
  'ag.h.PERCENT': 'ٹیکس سے پہلے اور رعایت کے بعد کی رقم پر حساب ہوتا ہے۔', 'ag.h.PER_BOOKING': 'ایک بکنگ پر ایک ہی بار، چاہے کتنے ہی کمرے یا راتیں ہوں۔', 'ag.h.PER_NIGHT': 'دو کمرے تین راتوں کے لیے ہوں تو چھ بار گنا جاتا ہے۔',
  'ag.add': 'ایجنٹ شامل کریں', 'ag.change': 'تبدیل کریں', 'ag.changeOf': '{name} میں تبدیلی', 'ag.saved': 'محفوظ ہو گیا۔', 'ag.none': 'ابھی کوئی ایجنٹ نہیں۔', 'ag.off': 'بند', 'ag.switchOff': 'بند کریں', 'ag.switchOn': 'چالو کریں',
  'ag.termsNote': 'نئی شرائط اب سے بننے والی بکنگز کے لیے ہیں۔ جس بکنگ پر یہ ایجنٹ پہلے سے ہے، اس پر طے شدہ شرائط ہی رہیں گی۔', 'ag.readOnly': 'یہ فہرست صرف وہی بدل سکتا ہے جو پورے کاروبار کے ریٹس کا انتظام کرتا ہو۔',
  'ag.see': 'دیکھیں اور ادا کریں', 'ag.statement': 'اسٹیٹمنٹ',
  'err.AGENT_EXISTS': 'اس نام کا ایجنٹ پہلے سے موجود ہے۔ فرق کے لیے نام میں کچھ اضافہ کریں۔', 'err.AGENT_UNKNOWN': 'فہرست میں سے ایجنٹ منتخب کریں۔ ہو سکتا ہے اسے بند کر دیا گیا ہو۔', 'err.AGENT_NOT_FOR_OTA': 'آن لائن ٹریول ایجنسی کی بکنگ پر کمیشن ایجنٹ نہیں لگ سکتا۔ ایجنسی اپنا کمیشن پہلے ہی لیتی ہے۔',
  'err.AGENT_LOCKED': 'اس قیام کا کمیشن پہلے ہی نکالا جا چکا ہے، اس لیے ایجنٹ اب تبدیل نہیں ہو سکتا۔', 'err.AGENT_STAY_CLOSED': 'اس بکنگ کا ایک کمرہ ایسے دن چیک آؤٹ ہوا جو بند ہو چکا ہے، اس لیے ایجنٹ اب تبدیل نہیں ہو سکتا۔', 'err.AGENT_CURRENCY': 'اس ایجنٹ کی مقررہ رقم بکنگ سے مختلف کرنسی میں ہے۔', 'err.COMMISSION_MIXED_AGENTS': 'ہر ایجنٹ کو الگ ادائیگی کریں: منتخب کردہ قیام ایک ہی ایجنٹ کے نہیں ہیں۔',
};
