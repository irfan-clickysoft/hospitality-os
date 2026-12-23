/** System role templates, copied into every tenant at provisioning (tenants may clone them). Keys must exist in `permission`. */
export interface RoleTemplate { key: string; name: string; permissions: readonly string[] }

const READ = ['property.view', 'reservation.view', 'guest.view', 'folio.view', 'report.view', 'report.center'] as const;

/**
 * Permissions that are sensitive enough to require a recently verified second factor (step-up).
 * Holders must enrol in MFA; sessions without a fresh MFA verification are refused with MFA_REQUIRED.
 */
export const SENSITIVE_PERMISSIONS: ReadonlySet<string> = new Set([
  'finance.bank_details',
  'tenant.manage', 'user.manage', 'role.manage', 'finance.approve', 'finance.setup', 'finance.period', 'tax.configure', 'tax.approve', 'cashier.handover', 'payment.refund', 'payment.void', 'refund.approve', 'folio.adjust', 'audit.view', 'inventory.overbook', 'reservation.override_rate', 'reservation.waive_fee', 'frontdesk.view_id', 'frontdesk.override_room', 'folio.checkout_with_balance', 'nightaudit.override', 'nightaudit.close_early', 'nightaudit.reopen', 'invoice.credit', 'ar.override_credit', 'ota.writeoff', 'data.import', 'compliance.approve', 'paymentaccount.manage', 'damage.charge', 'case.restricted', 'reservation.approve_discount',
]);

export const ROLE_TEMPLATES: readonly RoleTemplate[] = [
  { key: 'group_owner', name: 'Group Owner', permissions: ['refund.request', 'refund.approve', 'payment.void', 
    'property.guest_info',
    'feedback.manage',
    'tenant.manage', 'property.manage', 'integration.manage', 'property.view', 'user.manage', 'role.manage', 'audit.view', 'reservation.view', 'reservation.create',
    'reservation.modify', 'reservation.cancel', 'rate.manage', 'rate.approve', 'folio.view', 'folio.post', 'folio.adjust', 'payment.take',
    'payment.refund', 'cashier.operate', 'nightaudit.run', 'report.view', 'report.center', 'tax.configure', 'tax.approve', 'inventory.block', 'inventory.overbook', 'reservation.override_rate', 'reservation.waive_fee', 'guest.view', 'guest.manage', 'frontdesk.check_in', 'frontdesk.check_out', 'frontdesk.override_room', 'frontdesk.view_id', 'housekeeping.view', 'housekeeping.update', 'housekeeping.assign', 'payment.verify', 'cashier.review', 'folio.checkout_with_balance', 'nightaudit.override', 'nightaudit.close_early', 'nightaudit.reopen', 'invoice.issue', 'invoice.credit', 'company.view', 'company.manage', 'ar.bill', 'ar.override_credit', 'ar.receipt', 'ar.verify', 'management.view', 'ota.claim', 'ota.writeoff', 'data.import', 'maintenance.view', 'maintenance.manage', 'maintenance.work', 'compliance.view', 'compliance.manage', 'compliance.approve', 'compliance.task', 'paymentaccount.view', 'paymentaccount.manage', 'fnb.order', 'fnb.manage', 'menu.manage', 'recipe.approve', 'space.view', 'space.book', 'space.manage', 'cashier.handover', 'visitor.log', 'arrivals.view_masked', 'maintenance.request', 'maintenance.approve', 'maintenance.vendor', 'maintenance.pay', 'damage.report', 'damage.view', 'damage.manage', 'damage.charge', 'case.report', 'case.view', 'case.manage', 'case.restricted', 'report.schedule', 'reservation.approve_discount', 'finance.view', 'books.view', 'pettycash.keep', 'pettycash.approve', 'books.record', 'finance.prepare', 'finance.approve', 'finance.setup', 'finance.period', 'finance.bank_details'] },
  { key: 'general_manager', name: 'General Manager', permissions: ['refund.request', 'refund.approve', 'payment.void', 
    'property.guest_info',
    'feedback.manage',
    'property.manage', 'integration.manage', 'property.view', 'user.manage', 'role.manage', 'audit.view', 'reservation.view', 'reservation.create', 'reservation.modify',
    'reservation.cancel', 'rate.manage', 'rate.approve', 'folio.view', 'folio.post', 'folio.adjust', 'payment.take', 'payment.refund',
    'cashier.operate', 'nightaudit.run', 'report.view', 'report.center', 'inventory.block', 'inventory.overbook', 'reservation.override_rate', 'reservation.waive_fee', 'guest.view', 'guest.manage', 'frontdesk.check_in', 'frontdesk.check_out', 'frontdesk.override_room', 'frontdesk.view_id', 'housekeeping.view', 'housekeeping.update', 'housekeeping.assign', 'payment.verify', 'cashier.review', 'folio.checkout_with_balance', 'nightaudit.override', 'nightaudit.close_early', 'nightaudit.reopen', 'invoice.issue', 'invoice.credit', 'company.view', 'company.manage', 'ar.bill', 'ar.override_credit', 'ar.receipt', 'ar.verify', 'management.view', 'ota.claim', 'ota.writeoff', 'data.import', 'maintenance.view', 'maintenance.manage', 'maintenance.work', 'compliance.view', 'compliance.manage', 'compliance.approve', 'compliance.task', 'paymentaccount.view', 'fnb.order', 'fnb.manage', 'menu.manage', 'recipe.approve', 'space.view', 'space.book', 'space.manage', 'cashier.handover', 'visitor.log', 'arrivals.view_masked', 'maintenance.request', 'maintenance.approve', 'maintenance.vendor', 'maintenance.pay', 'damage.report', 'damage.view', 'damage.manage', 'damage.charge', 'case.report', 'case.view', 'case.manage', 'case.restricted', 'report.schedule', 'reservation.approve_discount', 'finance.view', 'books.view', 'pettycash.keep', 'books.record'] },
  // The desk works on the guest in front of it: no reports and no companies (their contacts, rates and debts), on purpose. A booking that already has its company can still be billed to it.
  { key: 'front_desk_agent', name: 'Front Desk Agent', permissions: ['refund.request', 
    'property.view', 'reservation.view', 'reservation.create', 'reservation.modify', 'reservation.cancel', 'guest.view', 'guest.manage', 'folio.view', 'folio.post', 'payment.take', 'cashier.operate', 'frontdesk.check_in', 'frontdesk.check_out', 'frontdesk.view_id', 'housekeeping.view', 'housekeeping.update', 'invoice.issue', 'ar.bill', 'maintenance.view', 'compliance.view', 'compliance.task', 'fnb.order', 'space.view', 'space.book', 'visitor.log', 'arrivals.view_masked', 'maintenance.request', 'damage.report', 'damage.view', 'damage.manage', 'case.report', 'case.view', 'case.manage'] },
  { key: 'cashier', name: 'Cashier', permissions: ['refund.request', 'property.view', 'folio.view', 'folio.post', 'payment.take', 'cashier.operate'] },
  { key: 'night_auditor', name: 'Night Auditor', permissions: ['refund.request', ...READ, 'nightaudit.run', 'cashier.operate', 'folio.post', 'maintenance.request', 'maintenance.view', 'damage.report', 'case.report', 'case.view'] },
  { key: 'accountant', name: 'Accountant', permissions: ['refund.approve', 'payment.void', ...READ, 'folio.adjust', 'payment.take', 'tax.configure', 'payment.verify', 'cashier.review', 'invoice.issue', 'invoice.credit', 'company.view', 'company.manage', 'ar.bill', 'ar.receipt', 'ar.verify', 'management.view', 'ota.claim', 'data.import', 'maintenance.view', 'maintenance.pay', 'paymentaccount.view', 'paymentaccount.manage', 'space.view', 'maintenance.request', 'damage.view', 'report.schedule', 'finance.view', 'books.view', 'pettycash.keep', 'books.record', 'finance.prepare', 'finance.approve', 'finance.setup', 'finance.period', 'finance.bank_details'] },
  { key: 'read_only', name: 'Read-only', permissions: [...READ] },
  { key: 'branch_accountant', name: 'Branch Accountant (one branch)', permissions: [...READ, 'finance.view', 'books.view', 'pettycash.keep', 'books.record', 'finance.prepare', 'cashier.operate'] },
  { key: 'branch_finance_manager', name: 'Branch Finance Manager (one branch)', permissions: ['refund.approve', 'payment.void', ...READ, 'finance.view', 'books.view', 'pettycash.keep', 'books.record', 'finance.prepare', 'finance.approve', 'cashier.operate', 'cashier.review'] },
  // Sunset staffing model (per property: manager, front desk/night auditor, housekeeping, kitchen, guards; central: GM, accountant, bookings)
  { key: 'group_gm', name: 'Group General Manager (central)', permissions: ['refund.approve', 'payment.void', 
    'property.guest_info',
    'feedback.manage',
    'property.manage', 'integration.manage', 'property.view', 'user.manage', 'role.manage', 'audit.view', 'reservation.view', 'reservation.create',
    'reservation.modify', 'reservation.cancel', 'reservation.waive_fee', 'guest.view', 'guest.manage', 'rate.manage', 'rate.approve', 'folio.view', 'folio.adjust', 'payment.refund', 'report.view', 'report.center',
    'housekeeping.view', 'fnb.manage', 'menu.manage', 'recipe.approve', 'frontdesk.view_id', 'payment.verify', 'cashier.review', 'invoice.issue', 'company.view', 'company.manage', 'ar.receipt', 'ar.verify', 'management.view', 'ota.claim', 'ota.writeoff', 'maintenance.view', 'maintenance.manage', 'compliance.view', 'compliance.manage', 'compliance.approve', 'paymentaccount.view', 'fnb.order', 'space.view', 'space.book', 'space.manage', 'cashier.handover', 'visitor.log', 'arrivals.view_masked', 'maintenance.request', 'maintenance.approve', 'maintenance.vendor', 'maintenance.pay', 'damage.report', 'damage.view', 'damage.manage', 'damage.charge', 'case.report', 'case.view', 'case.manage', 'case.restricted', 'report.schedule', 'reservation.approve_discount', 'finance.view', 'books.view', 'pettycash.keep', 'books.record'] },
  // Day-to-day administrator: runs the system after the super admin has done the initial setup (structure, tenant settings, tax). Cannot change property structure.
  { key: 'property_admin', name: 'Property Admin', permissions: ['refund.request', 
    'property.guest_info',
    'property.view', 'user.manage', 'reservation.view', 'reservation.create', 'reservation.modify', 'reservation.cancel', 'reservation.waive_fee', 'guest.view', 'guest.manage',
    'rate.manage', 'rate.approve', 'inventory.block', 'folio.view', 'folio.post', 'payment.take', 'cashier.operate', 'report.view', 'report.center',
    'frontdesk.check_in', 'frontdesk.check_out', 'frontdesk.override_room', 'frontdesk.view_id', 'housekeeping.view', 'housekeeping.update', 'housekeeping.assign', 'payment.verify', 'cashier.review', 'folio.checkout_with_balance', 'nightaudit.override', 'nightaudit.run', 'invoice.issue', 'invoice.credit', 'company.view', 'company.manage', 'ar.bill', 'ar.override_credit', 'ar.receipt', 'ar.verify', 'management.view', 'ota.claim', 'data.import', 'maintenance.view', 'maintenance.manage', 'maintenance.work', 'compliance.view', 'compliance.manage', 'compliance.approve', 'compliance.task', 'paymentaccount.view', 'fnb.order', 'fnb.manage', 'menu.manage', 'recipe.approve', 'space.view', 'space.book', 'space.manage', 'cashier.handover', 'visitor.log', 'arrivals.view_masked', 'maintenance.request', 'maintenance.approve', 'maintenance.vendor', 'maintenance.pay', 'damage.report', 'damage.view', 'damage.manage', 'damage.charge', 'case.report', 'case.view', 'case.manage', 'case.restricted', 'report.schedule', 'reservation.approve_discount', 'finance.view', 'books.view', 'pettycash.keep'] },
  { key: 'central_bookings_manager', name: 'Central Bookings Manager', permissions: [
    'property.view', 'reservation.view', 'reservation.create', 'reservation.modify', 'reservation.cancel', 'guest.view', 'guest.manage', 'rate.manage', 'report.view', 'report.center', 'company.view', 'compliance.view', 'space.view', 'space.book'] },
  { key: 'reservation_agent', name: 'Reservation Agent', permissions: ['report.center', 'property.view', 'reservation.view', 'reservation.create', 'reservation.modify', 'guest.view', 'guest.manage', 'compliance.view', 'space.view', 'space.book', 'maintenance.request', 'maintenance.view'] },
  { key: 'housekeeping_supervisor', name: 'Housekeeping Supervisor', permissions: ['report.center', 'property.view', 'housekeeping.view', 'housekeeping.update', 'housekeeping.assign', 'maintenance.view', 'maintenance.request', 'damage.report', 'damage.view', 'damage.manage', 'case.report', 'case.view'] },
  { key: 'housekeeper', name: 'Housekeeper', permissions: ['report.center', 'housekeeping.view', 'housekeeping.update', 'maintenance.request', 'maintenance.view', 'damage.report', 'case.report'] },
  { key: 'maintenance_technician', name: 'Maintenance Technician', permissions: ['report.center', 'property.view', 'maintenance.view', 'maintenance.work', 'housekeeping.view', 'maintenance.request', 'case.report'] },
  // The kitchen has its orders, its menu and its recipes. It can tell maintenance that something is broken, but does not see the hotel's repairs, contractors and their bills, on purpose.
  { key: 'kitchen_cook', name: 'Cook', permissions: ['fnb.order', 'fnb.manage', 'maintenance.request'] },
  { key: 'head_chef', name: 'Head Chef', permissions: ['fnb.order', 'fnb.manage', 'menu.manage', 'recipe.approve', 'maintenance.request'] },
  { key: 'kitchen_support', name: 'Kitchen Support', permissions: ['fnb.order'] },
  { key: 'gate_security', name: 'Gate Security', permissions: ['arrivals.view_masked', 'visitor.log', 'compliance.view', 'compliance.task'] },
];

// ───────────── how much a person may take off a price ─────────────
/** What the desk may take off a price before a manager has to agree, unless the administrator gives the person another limit. */
export const DESK_DISCOUNT_PCT = 10;
/** The rights a discount can be given with: on a new booking, on a stay, and on a charge on the bill. */
const DISCOUNT_RIGHTS = ['reservation.create', 'reservation.modify', 'folio.post'] as const;
/** A role that can take something off a price but cannot approve a bigger discount for someone else: these carry a limit. */
export const discountsLimited = (permissions: readonly string[]): boolean => DISCOUNT_RIGHTS.some((k) => permissions.includes(k)) && !permissions.includes('reservation.approve_discount');
/** A manager's role: every kind of discount, and the approval of other people's. Held at a place, it makes the limits of the person's other roles there meaningless. */
export const discountsFree = (permissions: readonly string[]): boolean => DISCOUNT_RIGHTS.every((k) => permissions.includes(k)) && permissions.includes('reservation.approve_discount');
