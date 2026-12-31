/** Phase 1, work package A3: groups and stay changes. Same keys in both languages; the compiler and i18n.test.ts keep them in step. */
export const a3En = {
  'sb.rooms': 'Rooms of the group', 'sb.noRoom': 'No room yet', 'sb.done': '{done} done, {failed} not done',
  'sb.checkInTitle': 'Check in together', 'sb.checkInHint': 'Tick the rooms whose guests are here and give each main guest\'s ID. Each room is still checked on its own: one that cannot go in is shown below and the others go ahead.',
  'sb.mainGuest': 'Main guest', 'sb.idType': 'ID', 'sb.idNumber': 'ID number', 'sb.checkIn': 'Check in {n} room(s)',
  'sb.id.CNIC': 'CNIC', 'sb.id.NICOP': 'NICOP', 'sb.id.PASSPORT': 'Passport', 'sb.id.DRIVING_LICENSE': 'Driving licence', 'sb.id.OTHER': 'Other',
  'sb.checkOut': 'Check out {n} room(s) in the house', 'sb.checkOutText': 'Each room is checked out on its own: a room whose bill is not settled stays in and is shown below.',
  'sb.groupRate': 'Group rate a night', 'sb.ratePlaceholder': 'e.g. 9500', 'sb.groupRateHint': 'Every booking made for this room type in the group is priced at this rate for the room. Leave empty for the normal rate.',
  'sb.auto': 'Give rooms to arrivals', 'sb.autoTitle': 'Give rooms to arrivals', 'sb.autoHint': 'Each arrival without a room gets one of the booked type: the guest\'s room preferences first, rooms of one booking together, clean rooms first, VIPs first. Check the list, then confirm.',
  'sb.arrivalsOn': 'Arrivals on', 'sb.autoNothing': 'Every arrival on {date} already has a room.', 'sb.fitsPrefs': 'fits the guest\'s preferences', 'sb.autoGo': 'Give these {n} rooms', 'sb.autoDone': '{n} room(s) given.',
  'sb.rolling': 'Keeping rooms for guaranteed guests who do not arrive', 'sb.rollingHint': 'When a guaranteed booking (paid, card, company or prepaid) does not arrive, the night audit can keep the room, charge the night and move the arrival to the next day, instead of marking a no-show. After the nights set here it becomes a no-show, without a fee on top.',
  'sb.rollingNights': 'Nights to keep the room', 'sb.rollingOff': 'Off: mark a no-show', 'sb.rollingN': '{n} night(s)',
  'sb.undoOut': 'Undo check-out', 'sb.undoOutText': 'The guest is in the house again in the same room and the bill reopens. Only on the day of the check-out, and not when the guest left before the booked date.',
  'hist.REOPEN': 'Check-out undone', 'hist.ROLLED_ON': 'Did not arrive: room kept, night charged, arrival moved on',
  'err.NOT_IN_GROUP': 'A booking given is not one of this group\'s bookings.', 'err.LEFT_EARLY': 'This guest left before the booked date. Book the guest again instead.', 'err.ROOM_TAKEN': 'The room has a new guest in it.',
  'err.STAYED_ON': 'The guest stayed on in this room on a booking of their own. Make any change on that booking instead.', 'err.NO_ROOM': 'This room line has no room to go back to. Check the guest in again instead.',
};

export const a3Ur: Record<keyof typeof a3En, string> = {
  'sb.rooms': 'گروپ کے کمرے', 'sb.noRoom': 'ابھی کمرہ نہیں', 'sb.done': '{done} مکمل، {failed} نہیں ہوئے',
  'sb.checkInTitle': 'ایک ساتھ چیک اِن', 'sb.checkInHint': 'جن کمروں کے مہمان آ گئے ہیں انہیں چنیں اور ہر مرکزی مہمان کی شناخت درج کریں۔ ہر کمرے کی جانچ الگ ہوتی ہے: جو چیک اِن نہ ہو سکے وہ نیچے دکھایا جائے گا اور باقی ہو جائیں گے۔',
  'sb.mainGuest': 'مرکزی مہمان', 'sb.idType': 'شناخت', 'sb.idNumber': 'شناختی نمبر', 'sb.checkIn': '{n} کمرے چیک اِن کریں',
  'sb.id.CNIC': 'شناختی کارڈ', 'sb.id.NICOP': 'نائیکوپ', 'sb.id.PASSPORT': 'پاسپورٹ', 'sb.id.DRIVING_LICENSE': 'ڈرائیونگ لائسنس', 'sb.id.OTHER': 'دیگر',
  'sb.checkOut': 'ہوٹل میں موجود {n} کمرے چیک آؤٹ کریں', 'sb.checkOutText': 'ہر کمرہ الگ چیک آؤٹ ہوتا ہے: جس کمرے کا بل ادا نہ ہو وہ رہ جاتا ہے اور نیچے دکھایا جاتا ہے۔',
  'sb.groupRate': 'گروپ ریٹ فی رات', 'sb.ratePlaceholder': 'مثلاً 9500', 'sb.groupRateHint': 'گروپ میں اس قسم کے کمرے کی ہر بکنگ اسی ریٹ پر ہوگی۔ عام ریٹ کے لیے خالی چھوڑ دیں۔',
  'sb.auto': 'آنے والوں کو کمرے دیں', 'sb.autoTitle': 'آنے والوں کو کمرے دیں', 'sb.autoHint': 'بغیر کمرے کے ہر آنے والے کو بک شدہ قسم کا کمرہ ملتا ہے: پہلے مہمان کی پسند، ایک بکنگ کے کمرے ساتھ ساتھ، صاف کمرے پہلے، وی آئی پی پہلے۔ فہرست دیکھیں، پھر تصدیق کریں۔',
  'sb.arrivalsOn': 'آمد کی تاریخ', 'sb.autoNothing': '{date} کو آنے والے سب مہمانوں کے پاس پہلے سے کمرہ ہے۔', 'sb.fitsPrefs': 'مہمان کی پسند کے مطابق', 'sb.autoGo': 'یہ {n} کمرے دیں', 'sb.autoDone': '{n} کمرے دے دیے گئے۔',
  'sb.rolling': 'نہ آنے والے ضمانت شدہ مہمانوں کے لیے کمرہ رکھنا', 'sb.rollingHint': 'جب ضمانت شدہ بکنگ (ادا شدہ، کارڈ، کمپنی یا پیشگی ادا) کا مہمان نہ آئے تو نائٹ آڈٹ نو شو کے بجائے کمرہ رکھ سکتا ہے، رات کا چارج لگا کر آمد اگلے دن کر سکتا ہے۔ یہاں دی گئی راتوں کے بعد یہ نو شو بن جاتی ہے، اوپر سے کوئی فیس نہیں۔',
  'sb.rollingNights': 'کمرہ رکھنے کی راتیں', 'sb.rollingOff': 'بند: نو شو لگائیں', 'sb.rollingN': '{n} راتیں',
  'sb.undoOut': 'چیک آؤٹ واپس لیں', 'sb.undoOutText': 'مہمان اسی کمرے میں دوبارہ ہوٹل میں ہوگا اور بل دوبارہ کھل جائے گا۔ صرف چیک آؤٹ والے دن، اور اگر مہمان مقررہ تاریخ سے پہلے نہ گیا ہو۔',
  'hist.REOPEN': 'چیک آؤٹ واپس لیا گیا', 'hist.ROLLED_ON': 'مہمان نہیں آیا: کمرہ رکھا، رات کا چارج لگا، آمد آگے کی گئی',
  'err.NOT_IN_GROUP': 'دی گئی ایک بکنگ اس گروپ کی نہیں ہے۔', 'err.LEFT_EARLY': 'یہ مہمان مقررہ تاریخ سے پہلے چلا گیا۔ اس کے بجائے دوبارہ بکنگ کریں۔', 'err.ROOM_TAKEN': 'اس کمرے میں نیا مہمان ہے۔',
  'err.STAYED_ON': 'مہمان اسی کمرے میں اپنی الگ بکنگ پر ٹھہرا ہوا ہے۔ جو بھی تبدیلی کرنی ہو اسی بکنگ پر کریں۔', 'err.NO_ROOM': 'اس کمرے کی لائن کے لیے واپس جانے کو کوئی کمرہ نہیں۔ مہمان کو دوبارہ چیک اِن کریں۔',
};
