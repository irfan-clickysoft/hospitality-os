import { lazy, type ComponentType } from 'react';
import type { Key } from '../i18n/en.js';
import type { IconName } from '../ui/icons.js';

const L = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));

export type Can = (permission: string) => boolean;
export interface Tab { id: string; label: Key; show: (can: Can) => boolean; Page: ComponentType }
export interface Section { id: string; path: string; label: Key; icon: IconName; show: (can: Can) => boolean; tabs?: Tab[]; primary?: boolean }
const any = (...p: string[]) => (can: Can) => p.some(can);

// any of these means the person has other work than the kitchen's, and keeps the ordinary menu
const NOT_ONLY_KITCHEN = ['management.view', 'reservation.view', 'frontdesk.check_in', 'housekeeping.view', 'housekeeping.update', 'maintenance.view', 'maintenance.work', 'cashier.operate', 'payment.verify', 'report.view', 'report.center', 'finance.view', 'books.view', 'payroll.view',
  'company.view', 'sales.view', 'visitor.log', 'arrivals.view_masked', 'compliance.view', 'case.view', 'damage.view', 'space.view', 'rate.manage', 'property.manage', 'user.manage', 'tax.configure', 'tax.approve'];
/** A cook, a chef or a kitchen helper with no other job here: their menu is the orders, the menu and the recipes, and nothing else. */
export const kitchenOnly = (can: Can): boolean => can('fnb.order') && !NOT_ONLY_KITCHEN.some(can);
const exceptKitchen = (show: (can: Can) => boolean) => (can: Can) => !kitchenOnly(can) && show(can);
/** Where the shared places (Today, Tasks, Administration, and the links that lead there) take someone who works only in the kitchen. */
export function kitchenPlace(seg: string | undefined, tab: string | null): string | null {
  if (!seg || seg === 'today' || seg === 'tasks') return '/orders';
  if (seg === 'finance') return '/purchases';
  if (seg === 'admin') return tab === 'menus' ? '/menu' : tab === 'recipes' ? '/recipes' : '/orders';
  return null;
}

/**
 * The places staff can go. Each section shows only what the signed-in person may use; the screens built earlier live on as tabs inside the section they belong to,
 * so nothing was removed — it was put where a hotel person would look for it. People who work only in the kitchen get places of their own instead (the last four).
 */
export const SECTIONS: Section[] = [
  { id: 'today', path: '/today', label: 'nav.today', icon: 'today', show: exceptKitchen(() => true), primary: true },
  { id: 'reservations', path: '/reservations', label: 'nav.reservations', icon: 'reservations', show: any('reservation.view', 'cashier.operate', 'payment.verify', 'company.view', 'ota.claim', 'space.view'), primary: true, tabs: [
    { id: 'bookings', label: 'nav.bookings', show: any('reservation.view'), Page: L(() => import('../pages/ReservationsList.js'), 'ReservationsList') },
    { id: 'groups', label: 'grp.nav', show: any('reservation.view'), Page: L(() => import('../desk/Groups.js'), 'Groups') },
    { id: 'waitlist', label: 'wl.nav', show: any('reservation.view'), Page: L(() => import('../desk/Waitlist.js'), 'Waitlist') },
    { id: 'oversold', label: 'ovs.nav', show: any('reservation.view'), Page: L(() => import('../desk/Oversold.js'), 'Oversold') },
    { id: 'branches', label: 'crs.nav', show: any('reservation.create'), Page: L(() => import('../desk/Branches.js'), 'AllBranches') },
    { id: 'deposits', label: 'sd.nav', show: any('folio.view'), Page: L(() => import('../desk/SecurityDeposits.js'), 'SecurityDepositsTab') },
    { id: 'cashier', label: 'nav.cashier', show: any('cashier.operate', 'payment.verify'), Page: L(() => import('../desk/Cashier.js'), 'Cashier') },
    { id: 'companies', label: 'nav.companies', show: any('company.view'), Page: L(() => import('../desk/Companies.js'), 'Companies') },
    { id: 'ota', label: 'nav.ota', show: any('ota.claim'), Page: L(() => import('../desk/OtaClaims.js'), 'OtaTab') },
    { id: 'proposals', label: 'nav.rateProposals', show: any('company.view'), Page: L(() => import('../desk/RateProposals.js'), 'RateProposals') },
    { id: 'quotes', label: 'nav.quotes', show: any('reservation.view'), Page: L(() => import('../desk/Quotations.js'), 'Quotations') },
    { id: 'discounts', label: 'nav.discounts', show: any('reservation.create'), Page: L(() => import('../desk/DiscountApprovals.js'), 'DiscountApprovals') },
    { id: 'handover', label: 'ho.nav', show: any('reservation.view'), Page: L(() => import('../desk/Handover.js'), 'Handover') },
    { id: 'callbacks', label: 'cbk.nav', show: any('reservation.view'), Page: L(() => import('../desk/Callbacks.js'), 'Callbacks') },
    { id: 'services', label: 'gs.nav', show: any('reservation.view'), Page: L(() => import('../desk/DeskServices.js'), 'GuestServices') },
    { id: 'requests', label: 'nav.requests', show: any('reservation.view'), Page: L(() => import('../desk/GuestRequests.js'), 'GuestRequests') },
    { id: 'spaces', label: 'nav.spaces', show: any('space.view'), Page: L(() => import('../desk/Spaces.js'), 'Spaces') },
    { id: 'events', label: 'ev.nav', show: any('space.view'), Page: L(() => import('../desk/Events.js'), 'Events') },
  ] },
  { id: 'calendar', path: '/calendar', label: 'nav.calendar', icon: 'calendar', show: any('reservation.view'), tabs: [{ id: 'rack', label: 'nav.rack', show: any('reservation.view'), Page: L(() => import('../desk/Rack.js'), 'Rack') }] },
  { id: 'rooms', path: '/rooms', label: 'nav.rooms2', icon: 'rooms', show: any('reservation.view') },
  { id: 'housekeeping', path: '/housekeeping', label: 'nav.housekeeping', icon: 'housekeeping', show: any('housekeeping.update', 'housekeeping.view', 'linen.view', 'laundry.view'), primary: true, tabs: [
    { id: 'mine', label: 'nav.myRooms', show: any('housekeeping.update'), Page: L(() => import('../screens/MyRooms.js'), 'MyRooms') },
    { id: 'board', label: 'nav.board', show: any('housekeeping.view'), Page: L(() => import('../screens/Board.js'), 'Board') },
    { id: 'issues', label: 'nav.issues', show: any('housekeeping.view'), Page: L(() => import('../screens/Issues.js'), 'Issues') },
    { id: 'lost', label: 'nav.lostFound', show: any('housekeeping.view'), Page: L(() => import('../screens/LostFound.js'), 'LostFound') },
    { id: 'traces', label: 'tr.nav', show: any('housekeeping.view'), Page: L(() => import('../desk/DeskServices.js'), 'HousekeepingTraces') },
    { id: 'charges', label: 'hc.nav', show: any('housekeeping.post_charge'), Page: L(() => import('../screens/HkExtras.js'), 'HkCharges') },
    { id: 'laundry', label: 'lau.nav', show: any('laundry.view'), Page: L(() => import('../screens/GuestLaundry.js'), 'GuestLaundry') },
    { id: 'linen', label: 'ln.nav', show: any('linen.view'), Page: L(() => import('../screens/Linen.js'), 'Linen') },
  ] },
  { id: 'guests', path: '/guests', label: 'nav.guests', icon: 'guests', show: any('guest.view') },
  // Phase 2 D10: the sales team's pipeline, leads and follow-ups
  { id: 'sales', path: '/sales', label: 'crm.nav', icon: 'arrowUp', show: any('sales.view'), tabs: [
    { id: 'pipeline', label: 'crm.pipeline', show: any('sales.view'), Page: L(() => import('../desk/Sales.js'), 'SalesPipeline') },
    { id: 'leads', label: 'crm.leads', show: any('sales.view'), Page: L(() => import('../desk/Sales.js'), 'SalesLeads') },
    { id: 'followups', label: 'crm.followUps', show: any('sales.view'), Page: L(() => import('../desk/Sales.js'), 'SalesFollowUps') },
    { id: 'contracts', label: 'crm.contracts', show: any('sales.view'), Page: L(() => import('../desk/SalesContracts.js'), 'SalesContracts') },
  ] },
  { id: 'inbox', path: '/inbox', label: 'nav.inbox', icon: 'inbox', show: exceptKitchen(() => true), primary: true },
  { id: 'tasks', path: '/tasks', label: 'nav.tasks', icon: 'tasks', show: exceptKitchen(any('maintenance.view', 'maintenance.request', 'utility.view', 'compliance.view', 'fnb.order', 'visitor.log', 'arrivals.view_masked', 'frontdesk.check_in', 'damage.view', 'damage.report', 'case.view', 'case.report')), tabs: [
    { id: 'gate', label: 'nav.gate', show: any('visitor.log', 'arrivals.view_masked'), Page: L(() => import('../desk/Gate.js'), 'Gate') },
    { id: 'hoteleye', label: 'nav.hotelEye', show: any('frontdesk.check_in'), Page: L(() => import('../desk/HotelEye.js'), 'HotelEye') },
    { id: 'closures', label: 'cl.nav', show: any('inventory.block'), Page: L(() => import('../desk/Closures.js'), 'Closures') },
    { id: 'maintenance', label: 'nav.maintenance', show: any('maintenance.view', 'maintenance.request'), Page: L(() => import('../desk/Maintenance.js'), 'Maintenance') },
    { id: 'utilities', label: 'ut.nav', show: any('utility.view'), Page: L(() => import('../screens/Utilities.js'), 'Utilities') },
    { id: 'compliance', label: 'nav.compliance', show: any('compliance.view'), Page: L(() => import('../desk/Compliance.js'), 'Compliance') },
    { id: 'damage', label: 'dm.nav', show: any('damage.view', 'damage.report'), Page: L(() => import('../desk/Damage.js'), 'Damage') },
    { id: 'cases', label: 'cs.nav', show: any('case.view', 'case.report'), Page: L(() => import('../desk/Cases.js'), 'Cases') },
    { id: 'kitchen', label: 'nav.kitchen', show: any('fnb.order'), Page: L(() => import('../desk/Kitchen.js'), 'Kitchen') },
    { id: 'traces', label: 'tr.nav', show: any('fnb.order', 'maintenance.view', 'folio.view'), Page: L(() => import('../desk/DeskServices.js'), 'TracesTab') },
  ] },
  { id: 'reports', path: '/reports', label: 'nav.reports', icon: 'reports', show: any('report.center', 'nightaudit.run', 'audit.view', 'books.view', 'income_audit.review'), tabs: [
    { id: 'day', label: 'dy.nav', show: any('management.view'), Page: L(() => import('../insights/DayReview.js'), 'DayReview') },
    { id: 'changed', label: 'bi.nav', show: any('management.view'), Page: L(() => import('../insights/WhatChanged.js'), 'WhatChanged') },
    { id: 'center', label: 'ins.nav', show: any('report.center'), Page: L(() => import('../insights/ReportingCenter.js'), 'ReportingCenter') },
    { id: 'schedules', label: 'sch.nav', show: any('report.center'), Page: L(() => import('../insights/Scheduled.js'), 'Scheduled') },
    { id: 'overview', label: 'nav.management', show: any('management.view'), Page: L(() => import('../desk/Management.js'), 'Management') },
    { id: 'budgets', label: 'bg.nav', show: any('rate.manage', 'management.view', 'report.view'), Page: L(() => import('../insights/Budgets.js'), 'Budgets') },
    { id: 'downloads', label: 'nav.downloads', show: any('report.view'), Page: L(() => import('../desk/Reports.js'), 'Reports') },
    { id: 'nightaudit', label: 'nav.audit', show: any('nightaudit.run'), Page: L(() => import('../desk/NightAudit.js'), 'NightAudit') },
    { id: 'incomeaudit', label: 'ia.title', show: any('income_audit.review'), Page: L(() => import('../desk/IncomeAudit.js'), 'IncomeAudit') },
    { id: 'trail', label: 'nav.audit2', show: any('audit.view'), Page: L(() => import('../desk/AuditLog.js'), 'AuditLog') },
    { id: 'bankbook', label: 'bk.bankBook', show: any('books.view'), Page: L(() => import('../finance/Books.js'), 'BankBook') },
    { id: 'cashbook', label: 'bk.cashBook', show: any('books.view'), Page: L(() => import('../finance/Books.js'), 'CashBook') },
    { id: 'pettyreport', label: 'pc.report', show: any('books.view'), Page: L(() => import('../finance/Petty.js'), 'PettyReport') },
  ] },
  { id: 'protect', path: '/protect', label: 'rvp.nav', icon: 'lock', show: any('revenue_protect.view'), tabs: [
    { id: 'attention', label: 'rvp.tab.attention', show: any('revenue_protect.view'), Page: L(() => import('../protect/Work.js'), 'Attention') },
    { id: 'followup', label: 'rvp.tab.followUp', show: any('revenue_protect.follow_up'), Page: L(() => import('../protect/Work.js'), 'FollowUp') },
    { id: 'noshows', label: 'rvp.tab.noShows', show: any('revenue_protect.view'), Page: L(() => import('../protect/Work.js'), 'NoShows') },
    { id: 'cases', label: 'rvp.tab.cases', show: any('revenue_protect.view'), Page: L(() => import('../protect/Work.js'), 'OtaCases') },
    { id: 'dashboard', label: 'rvp.tab.dashboard', show: any('revenue_protect.report'), Page: L(() => import('../protect/Manage.js'), 'Dashboard') },
    { id: 'policies', label: 'rvp.tab.policies', show: any('revenue_protect.view'), Page: L(() => import('../protect/Manage.js'), 'Policies') },
    { id: 'capabilities', label: 'rvp.tab.capabilities', show: any('revenue_protect.view'), Page: L(() => import('../protect/Manage.js'), 'Capabilities') },
    { id: 'settings', label: 'rvp.tab.settings', show: any('revenue_protect.view'), Page: L(() => import('../protect/Manage.js'), 'Settings') },
  ] },
  { id: 'finance', path: '/finance', label: 'fin.nav', icon: 'card', show: exceptKitchen(any('finance.view', 'books.view', 'refund.approve', 'purchase.view')), tabs: [
    { id: 'dashboard', label: 'fin.dashboard', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinDashboard') },
    { id: 'bankbook', label: 'bk.bankBook', show: any('books.view'), Page: L(() => import('../finance/Books.js'), 'BankBook') },
    { id: 'cashbook', label: 'bk.cashBook', show: any('books.view'), Page: L(() => import('../finance/Books.js'), 'CashBook') },
    { id: 'petty', label: 'pc.title', show: any('books.view'), Page: L(() => import('../finance/Petty.js'), 'PettyCash') },
    { id: 'cardsettle', label: 'stl.title', show: any('books.view'), Page: L(() => import('../finance/CardSettlements.js'), 'CardSettlements') },
    { id: 'transfers', label: 'tv.title', show: any('payment.verify', 'ar.verify'), Page: L(() => import('../finance/Transfers.js'), 'Transfers') },
    { id: 'refunds', label: 'rq.title', show: any('refund.approve'), Page: L(() => import('../finance/Refunds.js'), 'Refunds') },
    { id: 'statements', label: 'fin.statements', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinStatements') },
    { id: 'vouchers', label: 'fin.vouchers', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinVouchers') },
    { id: 'reports', label: 'fin.reports', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinReports') },
    { id: 'accounts', label: 'fin.accounts', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinAccounts') },
    { id: 'banks', label: 'fin.banks', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinBanks') },
    { id: 'cash', label: 'fin.cash', show: any('finance.view', 'cashier.operate'), Page: L(() => import('../finance/Finance.js'), 'FinCash') },
    { id: 'recon', label: 'fin.recon2', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinRecon') },
    { id: 'unallocated', label: 'fin.unalloc', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinUnallocated') },
    { id: 'suppliers', label: 'fin.suppliers', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinSuppliers') },
    { id: 'purchases', label: 'pur.nav', show: any('purchase.view'), Page: L(() => import('../finance/Purchases.js'), 'Purchases') },
    { id: 'payables', label: 'fin.payables', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinPayables') },
    { id: 'commissions', label: 'cm.nav', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinCommissions') },
    { id: 'agents', label: 'ag.nav', show: any('finance.view'), Page: L(() => import('../finance/Agents.js'), 'FinAgents') },
    { id: 'requests', label: 'fin.requests', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinRequests') },
    { id: 'recurring', label: 'fin.recurring', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinRecurring') },
    { id: 'assets', label: 'fin.assets', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinAssets') },
    { id: 'interbranch', label: 'fin.interbranch', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinInterBranch') },
    { id: 'posting', label: 'fin.posting', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinPosting') },
    { id: 'periods', label: 'fin.periods', show: any('finance.view'), Page: L(() => import('../finance/Finance.js'), 'FinPeriods') },
  ] },
  { id: 'payroll', path: '/payroll', label: 'pr.nav', icon: 'user', show: any('payroll.view'), tabs: [
    { id: 'runs', label: 'pr.runs', show: any('payroll.view'), Page: L(() => import('../payroll/Runs.js'), 'PayRuns') },
    { id: 'advances', label: 'pr.advances', show: any('payroll.view'), Page: L(() => import('../payroll/Advances.js'), 'Advances') },
    { id: 'incentives', label: 'inc.nav', show: any('payroll.view'), Page: L(() => import('../payroll/Incentives.js'), 'Incentives') },
    { id: 'reports', label: 'pr.reports', show: any('payroll.view'), Page: L(() => import('../payroll/Reports.js'), 'PayrollReports') },
    { id: 'employees', label: 'pr.employees', show: any('payroll.view'), Page: L(() => import('../payroll/Payroll.js'), 'Employees') },
    { id: 'accounts', label: 'pr.accounts', show: any('payroll.view'), Page: L(() => import('../payroll/Payroll.js'), 'PayrollAccounts') },
  ] },
  { id: 'admin', path: '/admin', label: 'nav.admin', icon: 'admin', show: exceptKitchen(any('loyalty.manage', 'property.manage', 'property.guest_info', 'integration.manage', 'rate.manage', 'tax.configure', 'tax.approve', 'paymentaccount.view', 'management.view', 'user.manage', 'data.import', 'fnb.manage', 'booking_page.manage', 'attendance.view', 'attendance.mark')), tabs: [
    { id: 'properties', label: 'nav.properties', show: any('property.manage'), Page: L(() => import('../pages/PropertyAdmin.js'), 'PropertiesTab') },
    { id: 'rooms', label: 'nav.rooms', show: any('property.manage'), Page: L(() => import('../desk/Rooms.js'), 'Rooms') },
    { id: 'sources', label: 'bs.nav', show: any('property.manage'), Page: L(() => import('../desk/Sources.js'), 'Sources') },
    { id: 'segments', label: 'seg.nav', show: any('property.manage'), Page: L(() => import('../desk/Segments.js'), 'Segments') },
    { id: 'group-statuses', label: 'gst.nav', show: any('property.manage'), Page: L(() => import('../desk/GroupSales.js'), 'GroupStatuses') },
    { id: 'group-letters', label: 'glt.nav', show: any('property.manage'), Page: L(() => import('../desk/GroupSales.js'), 'GroupLetterTemplates') },
    { id: 'guest-lists', label: 'gl.nav', show: any('property.manage'), Page: L(() => import('../desk/GuestExtras.js'), 'GuestLists') },
    { id: 'loyalty', label: 'loy.nav', show: any('loyalty.manage'), Page: L(() => import('../desk/Loyalty.js'), 'LoyaltyAdmin') },
    { id: 'menus', label: 'mn.nav', show: any('fnb.manage'), Page: L(() => import('../desk/Menus.js'), 'Menus') },
    { id: 'recipes', label: 'rc.nav', show: any('fnb.manage'), Page: L(() => import('../desk/Recipes.js'), 'Recipes') },
    { id: 'rates', label: 'nav.rates', show: any('rate.manage'), Page: L(() => import('../desk/Rates.js'), 'Rates') },
    { id: 'voice', label: 'va.nav', show: any('integration.manage'), Page: L(() => import('../desk/VoiceAgent.js'), 'VoiceAgent') },
    { id: 'bookingpage', label: 'bp.nav', show: any('booking_page.manage'), Page: L(() => import('../desk/BookingPage.js'), 'BookingPageAdmin') },
    { id: 'guestinfo', label: 'gi.nav', show: any('property.guest_info'), Page: L(() => import('../desk/GuestInfo.js'), 'GuestInfo') },
    { id: 'guesturdu', label: 'gu.nav', show: any('property.guest_info'), Page: L(() => import('../desk/GuestUrdu.js'), 'GuestUrdu') },
    { id: 'faq', label: 'fq.nav', show: any('property.manage'), Page: L(() => import('../desk/GuestFaq.js'), 'GuestFaq') },
    { id: 'seasons', label: 'sea.nav', show: any('rate.manage', 'rate.approve'), Page: L(() => import('../desk/Seasons.js'), 'Seasons') },
    { id: 'currencies', label: 'fx.nav', show: any('rate.manage', 'fx.rate_set'), Page: L(() => import('../desk/Currencies.js'), 'Currencies') },
    { id: 'copy-settings', label: 'bc.nav', show: any('property.manage'), Page: L(() => import('../desk/BranchCopy.js'), 'CopySettings') },
    { id: 'suggestions', label: 'psg.nav', show: any('rate.manage'), Page: L(() => import('../desk/PriceSuggestions.js'), 'PriceSuggestions') },
    { id: 'pricing', label: 'prl.nav', show: any('rate.manage', 'rate.approve'), Page: L(() => import('../desk/PricingRules.js'), 'PricingRules') },
    { id: 'tax', label: 'nav.tax', show: any('tax.configure', 'tax.approve'), Page: L(() => import('../desk/Tax.js'), 'Tax') },
    { id: 'accounts', label: 'nav.accounts', show: any('paymentaccount.view'), Page: L(() => import('../desk/Accounts.js'), 'Accounts') },
    { id: 'messages', label: 'nav.messages', show: any('tenant.manage'), Page: L(() => import('../pages/MessageTemplates.js'), 'MessageTemplates') },
    { id: 'readiness', label: 'nav.readiness', show: any('management.view'), Page: L(() => import('../desk/Readiness.js'), 'Readiness') },
    { id: 'roster', label: 'ro.nav', show: any('rate.manage', 'management.view'), Page: L(() => import('../desk/Roster.js'), 'Roster') },
    { id: 'attendance', label: 'at.nav', show: any('attendance.view', 'attendance.mark'), Page: L(() => import('../payroll/Attendance.js'), 'Attendance') },
    { id: 'leave', label: 'lv.nav', show: any('attendance.view', 'leave.request', 'leave.approve'), Page: L(() => import('../payroll/Leave.js'), 'Leave') },
    { id: 'staff', label: 'nav.staff', show: any('user.manage'), Page: L(() => import('../desk/Staff.js'), 'Staff') },
    { id: 'import', label: 'nav.import', show: any('data.import'), Page: L(() => import('../desk/Import.js'), 'Import') },
  ] },
  // the kitchen
  { id: 'orders', path: '/orders', label: 'nav.orders', icon: 'orders', show: kitchenOnly, primary: true, tabs: [{ id: 'orders', label: 'nav.orders', show: kitchenOnly, Page: L(() => import('../desk/Kitchen.js'), 'KitchenHome') }, { id: 'traces', label: 'tr.nav', show: kitchenOnly, Page: L(() => import('../desk/DeskServices.js'), 'TracesTab') }] },
  { id: 'menu', path: '/menu', label: 'nav.menu', icon: 'dish', show: (can) => kitchenOnly(can) && can('fnb.manage'), primary: true, tabs: [{ id: 'menus', label: 'nav.menu', show: any('fnb.manage'), Page: L(() => import('../desk/Menus.js'), 'Menus') }] },
  { id: 'recipes', path: '/recipes', label: 'rc.nav', icon: 'book', show: (can) => kitchenOnly(can) && can('fnb.manage'), primary: true, tabs: [{ id: 'recipes', label: 'rc.nav', show: any('fnb.manage'), Page: L(() => import('../desk/Recipes.js'), 'Recipes') }] },
  { id: 'purchases', path: '/purchases', label: 'pur.nav', icon: 'card', show: (can) => kitchenOnly(can) && can('purchase.view'), primary: true, tabs: [{ id: 'purchases', label: 'pur.nav', show: any('purchase.view'), Page: L(() => import('../finance/Purchases.js'), 'Purchases') }] },
];

/** The first section that has something this person may open (where a person with a narrow job lands). */
export const sectionFor = (path: string): Section | undefined => SECTIONS.find((s) => path === s.path || path.startsWith(`${s.path}/`));

/** What kind of work this person mostly does. Drives their Today and the label in the profile menu. */
export type Persona = 'manager' | 'frontdesk' | 'housekeeping' | 'maintenance' | 'accounts' | 'kitchen' | 'staff';
export function personaOf(can: Can): Persona {
  if (kitchenOnly(can)) return 'kitchen';
  if (can('management.view')) return 'manager';
  if (can('frontdesk.check_in') || can('reservation.view')) return 'frontdesk';
  if (can('housekeeping.update') || can('housekeeping.view')) return 'housekeeping';
  if (can('maintenance.work')) return 'maintenance';
  if (can('cashier.operate') || can('report.view')) return 'accounts';
  return 'staff';
}
