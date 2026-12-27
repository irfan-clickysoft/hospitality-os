/** Phase 1 of the OPERA gap plan (docs/opera-gap-analysis/01-phase-1-plan.md): market segments and booking alerts. Same keys in both languages; the compiler and i18n.test.ts keep them in step. */
export const p1En = {
  'seg.label': 'Market segment', 'seg.auto': 'Automatic: {name}', 'seg.autoHelp': 'For reports. Left on automatic, it follows the source, company or group.', 'seg.notRecorded': 'Not recorded',
  'seg.nav': 'Market segments', 'seg.intro': 'Every booking gets one of these, so reports can show business by segment. Switch off one you do not use: it stays on the bookings that already have it.',
  'seg.readOnly': 'Only someone who manages the whole business can change this list.',
  'seg.code': 'Code', 'seg.name': 'Name', 'seg.nameUr': 'Name in Urdu', 'seg.order': 'Order', 'seg.on': 'In use', 'seg.off': 'Switched off', 'seg.switchOff': 'Switch off', 'seg.switchOn': 'Switch on',
  'seg.add': 'Add a segment', 'seg.saved': 'Saved',
  'alert.title': 'Alerts', 'alert.intro': 'A note that pops up at check-in or check-out until someone marks it done.', 'alert.add': 'Add alert', 'alert.when': 'Pops up at',
  'alert.CHECK_IN': 'Check-in', 'alert.CHECK_OUT': 'Check-out', 'alert.message': 'What should the desk do?', 'alert.done': 'Done', 'alert.remove': 'Take off', 'alert.by': 'Added by {name}',
  'alert.none': 'No alerts on this booking.', 'alert.dueIn': 'Before check-in', 'alert.dueOut': 'Before check-out', 'alert.dueText': 'Read each alert and mark it done to continue.', 'alert.m.pending': 'Alerts to mark done',
  'err.SEGMENT_UNKNOWN': 'Choose a market segment from the list.', 'err.SEGMENT_EXISTS': 'There is already a segment with this name.', 'err.LAST_SEGMENT': 'Keep at least one segment switched on.',
  'err.ALERT_CLOSED': 'Someone has already dealt with this alert. The list is up to date now.', 'err.TOO_MANY_ALERTS': 'This booking already has 10 alerts waiting. Mark some done first.',
  'err.ALERT_BOOKING_CLOSED': 'This booking is closed, so an alert on it would never pop up.', 'err.ALERT_AFTER_CHECK_IN': 'The guest is already in. Add the alert for check-out instead.',
  'copy.copy': 'Copy booking', 'copy.title': 'Copy booking {no}', 'copy.intro': 'A new booking with the same guest, rooms and details. Choose the new dates: it is priced again and takes no payment from the original.',
  'copy.sameGuest': 'Same guest: {name}', 'copy.otherGuest': 'Or another guest', 'hist.COPIED_FROM': 'Copied from', 'hist.COPIED_TO': 'Copied to', 'err.COPY_SOURCE_NOT_FOUND': 'The booking to copy was not found.',
};

export const p1Ur: Record<keyof typeof p1En, string> = {
  'seg.label': 'مارکیٹ سیگمنٹ', 'seg.auto': 'خودکار: {name}', 'seg.autoHelp': 'رپورٹس کے لیے۔ خودکار رہنے دیں تو یہ بکنگ کے ذریعے، کمپنی یا گروپ کے مطابق ہوگا۔', 'seg.notRecorded': 'درج نہیں',
  'seg.nav': 'مارکیٹ سیگمنٹس', 'seg.intro': 'ہر بکنگ کو ان میں سے ایک ملتا ہے، تاکہ رپورٹس میں کاروبار سیگمنٹ کے حساب سے نظر آئے۔ جو استعمال نہ ہو اسے بند کر دیں: جن بکنگز پر پہلے سے ہے، وہاں رہے گا۔',
  'seg.readOnly': 'یہ فہرست صرف وہی بدل سکتا ہے جو پورے کاروبار کا انتظام کرتا ہو۔',
  'seg.code': 'کوڈ', 'seg.name': 'نام', 'seg.nameUr': 'اردو نام', 'seg.order': 'ترتیب', 'seg.on': 'استعمال میں', 'seg.off': 'بند', 'seg.switchOff': 'بند کریں', 'seg.switchOn': 'چالو کریں',
  'seg.add': 'سیگمنٹ شامل کریں', 'seg.saved': 'محفوظ ہو گیا',
  'alert.title': 'الرٹس', 'alert.intro': 'ایک نوٹ جو چیک اِن یا چیک آؤٹ پر سامنے آتا ہے، جب تک کوئی اسے "ہو گیا" نہ کر دے۔', 'alert.add': 'الرٹ شامل کریں', 'alert.when': 'کب سامنے آئے',
  'alert.CHECK_IN': 'چیک اِن', 'alert.CHECK_OUT': 'چیک آؤٹ', 'alert.message': 'ڈیسک کو کیا کرنا ہے؟', 'alert.done': 'ہو گیا', 'alert.remove': 'ہٹا دیں', 'alert.by': '{name} نے شامل کیا',
  'alert.none': 'اس بکنگ پر کوئی الرٹ نہیں۔', 'alert.dueIn': 'چیک اِن سے پہلے', 'alert.dueOut': 'چیک آؤٹ سے پہلے', 'alert.dueText': 'آگے بڑھنے کے لیے ہر الرٹ پڑھ کر "ہو گیا" کریں۔', 'alert.m.pending': 'الرٹس جنہیں "ہو گیا" کرنا ہے',
  'err.SEGMENT_UNKNOWN': 'فہرست میں سے مارکیٹ سیگمنٹ منتخب کریں۔', 'err.SEGMENT_EXISTS': 'اس نام کا سیگمنٹ پہلے سے موجود ہے۔', 'err.LAST_SEGMENT': 'کم از کم ایک سیگمنٹ چالو رکھیں۔',
  'err.ALERT_CLOSED': 'اس الرٹ پر کوئی پہلے ہی کام کر چکا ہے۔ فہرست اب تازہ ہے۔', 'err.TOO_MANY_ALERTS': 'اس بکنگ پر پہلے ہی 10 الرٹس منتظر ہیں۔ پہلے کچھ کو "ہو گیا" کریں۔',
  'err.ALERT_BOOKING_CLOSED': 'یہ بکنگ بند ہو چکی ہے، اس لیے اس پر الرٹ کبھی سامنے نہیں آئے گا۔', 'err.ALERT_AFTER_CHECK_IN': 'مہمان پہلے ہی آ چکا ہے۔ الرٹ چیک آؤٹ کے لیے شامل کریں۔',
  'copy.copy': 'بکنگ کی نقل بنائیں', 'copy.title': 'بکنگ {no} کی نقل', 'copy.intro': 'اسی مہمان، کمروں اور تفصیلات کے ساتھ نئی بکنگ۔ نئی تاریخیں منتخب کریں: قیمت دوبارہ لگے گی اور اصل بکنگ کی کوئی ادائیگی اس میں نہیں آئے گی۔',
  'copy.sameGuest': 'وہی مہمان: {name}', 'copy.otherGuest': 'یا کوئی اور مہمان', 'hist.COPIED_FROM': 'اس سے نقل کی گئی', 'hist.COPIED_TO': 'اس میں نقل کی گئی', 'err.COPY_SOURCE_NOT_FOUND': 'جس بکنگ کی نقل بنانی تھی وہ نہیں ملی۔',
};
