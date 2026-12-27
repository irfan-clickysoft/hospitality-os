// Phase 2, work package D2 (docs/opera-gap-analysis/03-phase-2-plan.md): company billing and receivables.
export const d2En = {
  'cc.title': 'Contacts', 'cc.help': 'Who books rooms, who settles the statement and who the sales team talks to. Statements and reminders go to a contact for bills.',
  'cc.none': 'No contacts yet.', 'cc.add': 'Add contact', 'cc.name': 'Name', 'cc.jobTitle': 'Job title (optional)', 'cc.roles': 'Looks after', 'cc.phone': 'Phone', 'cc.email': 'E-mail',
  'cc.note': 'Note (optional)', 'cc.save': 'Save contact', 'cc.edit': 'Edit', 'cc.editOf': 'Edit {name}', 'cc.remove': 'Remove', 'cc.removeOf': 'Remove {name}', 'cc.cancel': 'Cancel',
  'cc.needOne': 'Give a phone number or an e-mail address, and choose what they look after.',
  'cc.role.BOOKINGS': 'Bookings', 'cc.role.BILLS': 'Bills', 'cc.role.SALES': 'Sales',
  'cc.people': 'People who work here', 'cc.peopleHelp': 'Guests whose profile says they work for this company.', 'cc.noPeople': 'No guest is linked to this company yet.',
  'lk.title': 'Links', 'lk.help': 'The company a guest works for, and family who stay with the hotel. A link shows on both profiles.',
  'lk.none': 'No links yet.', 'lk.worksFor': 'Works for', 'lk.family': 'Family', 'lk.add': 'Add a link', 'lk.kind': 'Link to', 'lk.kind.WORKS_FOR': 'A company they work for', 'lk.kind.FAMILY': 'A family member',
  'lk.company': 'Company', 'lk.findCompany': 'Find a company', 'lk.findGuest': 'Find a guest by name or phone', 'lk.relationWork': 'Their job (optional)', 'lk.relationFamily': 'What they are to this guest (optional)',
  'lk.relationHint': 'For example: wife, son, mother', 'lk.save': 'Add link', 'lk.remove': 'Remove', 'lk.removeOf': 'Remove the link to {name}', 'lk.this': 'this guest is their {relation}',
  'lk.open': 'Open {name}', 'lk.pick': 'Choose', 'lk.noMatch': 'Nothing found.',
  'err.LINK_EXISTS': 'These profiles are linked already.', 'err.TOO_MANY_CONTACTS': 'A company can have up to 30 contacts.',
};

export const d2Ur: Record<keyof typeof d2En, string> = {
  'cc.title': 'رابطے', 'cc.help': 'کون کمرے بک کرتا ہے، کون اسٹیٹمنٹ ادا کرتا ہے اور سیلز ٹیم کس سے بات کرتی ہے۔ اسٹیٹمنٹ اور یاد دہانیاں بل والے رابطے کو جاتی ہیں۔',
  'cc.none': 'ابھی کوئی رابطہ نہیں۔', 'cc.add': 'رابطہ شامل کریں', 'cc.name': 'نام', 'cc.jobTitle': 'عہدہ (اختیاری)', 'cc.roles': 'ذمہ داری', 'cc.phone': 'فون', 'cc.email': 'ای میل',
  'cc.note': 'نوٹ (اختیاری)', 'cc.save': 'رابطہ محفوظ کریں', 'cc.edit': 'تبدیل کریں', 'cc.editOf': '{name} میں تبدیلی', 'cc.remove': 'ہٹائیں', 'cc.removeOf': '{name} کو ہٹائیں', 'cc.cancel': 'منسوخ',
  'cc.needOne': 'فون نمبر یا ای میل دیں، اور چنیں کہ وہ کس چیز کے ذمہ دار ہیں۔',
  'cc.role.BOOKINGS': 'بکنگ', 'cc.role.BILLS': 'بل', 'cc.role.SALES': 'سیلز',
  'cc.people': 'یہاں کام کرنے والے', 'cc.peopleHelp': 'وہ مہمان جن کی پروفائل کہتی ہے کہ وہ اس کمپنی میں کام کرتے ہیں۔', 'cc.noPeople': 'ابھی کوئی مہمان اس کمپنی سے منسلک نہیں۔',
  'lk.title': 'تعلقات', 'lk.help': 'مہمان جس کمپنی میں کام کرتا ہے، اور خاندان کے وہ لوگ جو ہوٹل میں ٹھہرتے ہیں۔ تعلق دونوں پروفائلز پر نظر آتا ہے۔',
  'lk.none': 'ابھی کوئی تعلق نہیں۔', 'lk.worksFor': 'کام کی جگہ', 'lk.family': 'خاندان', 'lk.add': 'تعلق شامل کریں', 'lk.kind': 'کس سے', 'lk.kind.WORKS_FOR': 'کمپنی جہاں کام کرتے ہیں', 'lk.kind.FAMILY': 'خاندان کا فرد',
  'lk.company': 'کمپنی', 'lk.findCompany': 'کمپنی تلاش کریں', 'lk.findGuest': 'نام یا فون سے مہمان تلاش کریں', 'lk.relationWork': 'ان کا عہدہ (اختیاری)', 'lk.relationFamily': 'وہ اس مہمان کے کیا ہیں (اختیاری)',
  'lk.relationHint': 'مثلاً: بیوی، بیٹا، والدہ', 'lk.save': 'تعلق شامل کریں', 'lk.remove': 'ہٹائیں', 'lk.removeOf': '{name} سے تعلق ہٹائیں', 'lk.this': 'یہ مہمان ان کا {relation} ہے',
  'lk.open': '{name} کھولیں', 'lk.pick': 'چنیں', 'lk.noMatch': 'کچھ نہیں ملا۔',
  'err.LINK_EXISTS': 'یہ پروفائلز پہلے سے منسلک ہیں۔', 'err.TOO_MANY_CONTACTS': 'ایک کمپنی کے زیادہ سے زیادہ 30 رابطے ہو سکتے ہیں۔',
};
