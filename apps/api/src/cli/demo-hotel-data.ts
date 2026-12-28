/**
 * The demonstration business: a FICTIONAL upscale US hotel company, for showing the whole system to a partner or consultant (docs/demo/us-hotel-demo.md).
 * Nothing here is a real hotel, person, company or tax advice: names are invented, phone numbers are from the 555-01xx range kept for fiction, and emails end in example.com.
 */
export interface DemoRoomType { code: string; name: string; description: string; bed: string; sqm: number; maxAdults: number; maxOccupancy: number; price: number; weekend: number; rooms: Array<[floor: number, from: number, to: number]> }
export interface DemoHotel {
  code: string; name: string; city: string; tz: string; address: string; phone: string; color: string; fill: number;
  jurisdiction: string; roomTax: number; foodTax: number; otherTax: number; types: DemoRoomType[];
  features: Array<{ name: string; description: string; hours?: string; capacity?: number }>;
  spaces: Array<{ name: string; capacity: number; hourly: string; halfDay: string; fullDay: string }>;
}

const suites = 'Separate living room, marble bathroom with soaking tub, lounge access and evening turndown.';
export const HOTELS: DemoHotel[] = [
  { code: 'CHI', name: 'Larkmont Grand Chicago', city: 'Chicago', tz: 'America/Chicago', address: '100 Demonstration Avenue, Chicago, IL 60601', phone: '+1 312 555 0100', color: '#7a1f2b', fill: 0.78,
    jurisdiction: 'US-IL-CHI', roomTax: 1740, foodTax: 1175, otherTax: 1025,
    types: [
      { code: 'DLXK', name: 'Deluxe King', description: 'City-view room with a king bed, work desk, rain shower and 55-inch smart TV.', bed: '1 king bed', sqm: 36, maxAdults: 2, maxOccupancy: 3, price: 389, weekend: 429, rooms: [[8, 801, 808], [9, 901, 908]] },
      { code: 'DLXQ', name: 'Deluxe Double Queen', description: 'Two queen beds for families and colleagues sharing, with a sitting area and city view.', bed: '2 queen beds', sqm: 40, maxAdults: 4, maxOccupancy: 4, price: 409, weekend: 449, rooms: [[10, 1001, 1008], [11, 1101, 1104]] },
      { code: 'EXEC', name: 'Executive Lounge King', description: 'High-floor king room with Executive Lounge access: breakfast, evening canapés and a quiet place to work.', bed: '1 king bed', sqm: 42, maxAdults: 2, maxOccupancy: 3, price: 529, weekend: 549, rooms: [[14, 1401, 1408]] },
      { code: 'JSTE', name: 'Junior Suite', description: `Open-plan suite with a skyline view. ${suites}`, bed: '1 king bed, 1 sofa bed', sqm: 58, maxAdults: 3, maxOccupancy: 4, price: 749, weekend: 799, rooms: [[15, 1501, 1504]] },
      { code: 'PRES', name: 'Presidential Suite', description: `Two-bedroom corner suite on the top floor with a dining room for eight. ${suites}`, bed: '2 king beds', sqm: 185, maxAdults: 4, maxOccupancy: 6, price: 3200, weekend: 3200, rooms: [[16, 1601, 1602]] },
    ],
    features: [
      { name: 'Lakeline Grill', description: 'Signature steakhouse with an open kitchen and a 300-bottle wine wall.', hours: 'Daily 6:30 AM to 10:30 PM', capacity: 120 },
      { name: 'Executive Lounge', description: 'Breakfast, all-day refreshments and evening canapés on the 14th floor.', hours: 'Daily 6:00 AM to 11:00 PM', capacity: 60 },
      { name: 'Serein Spa', description: 'Eight treatment rooms, sauna and steam.', hours: 'Daily 9:00 AM to 9:00 PM' },
      { name: 'Indoor pool and fitness center', description: 'Heated 25-yard lap pool and a 24-hour gym.', hours: 'Pool 6:00 AM to 10:00 PM' },
    ],
    spaces: [{ name: 'Larkmont Grand Ballroom', capacity: 450, hourly: '1500', halfDay: '6500', fullDay: '12000' }, { name: 'Prairie Boardroom', capacity: 16, hourly: '175', halfDay: '650', fullDay: '1150' }] },
  { code: 'MIA', name: 'Larkmont Miami Beach Resort', city: 'Miami Beach', tz: 'America/New_York', address: '200 Demonstration Drive, Miami Beach, FL 33139', phone: '+1 305 555 0100', color: '#0f5c73', fill: 0.84,
    jurisdiction: 'US-FL-MIA', roomTax: 1400, foodTax: 900, otherTax: 700,
    types: [
      { code: 'RSTK', name: 'Resort King', description: 'Garden-view king room with a furnished balcony, steps from the pool deck.', bed: '1 king bed', sqm: 38, maxAdults: 2, maxOccupancy: 3, price: 459, weekend: 529, rooms: [[3, 301, 308]] },
      { code: 'OCNK', name: 'Oceanfront King', description: 'Direct ocean view from a private balcony, king bed and walk-in rain shower.', bed: '1 king bed', sqm: 42, maxAdults: 2, maxOccupancy: 3, price: 619, weekend: 699, rooms: [[5, 501, 508]] },
      { code: 'CABS', name: 'Cabana Suite', description: `Ground-level suite that opens onto the pool deck. ${suites}`, bed: '1 king bed, 1 sofa bed', sqm: 70, maxAdults: 3, maxOccupancy: 4, price: 989, weekend: 1090, rooms: [[1, 101, 104]] },
    ],
    features: [
      { name: 'Marea Beach Kitchen', description: 'Coastal cooking, raw bar and sunset cocktails facing the ocean.', hours: 'Daily 7:00 AM to 11:00 PM', capacity: 90 },
      { name: 'Oceanfront pool', description: 'Two heated pools with cabanas and poolside service.', hours: 'Daily 7:00 AM to 8:00 PM' },
      { name: 'Private beach', description: 'Loungers, umbrellas and towel service for resort guests.', hours: 'Sunrise to sunset' },
    ],
    spaces: [{ name: 'Coral Terrace', capacity: 180, hourly: '900', halfDay: '3800', fullDay: '7000' }] },
];

/** Every person signs in with the same demo password. `scope`: the whole company, or the code of one hotel. */
export interface DemoStaff { email: string; name: string; title: string; roles: string[]; scope: 'ALL' | string; dept?: 'FRONT_DESK' | 'HOUSEKEEPING' | 'MAINTENANCE' | 'FNB' | 'SECURITY' | 'MANAGEMENT' }
const D = 'larkmont.example.com';
export const OWNER = { email: `owner@${D}`, name: 'Eleanor Whitfield' };
export const STAFF: DemoStaff[] = [
  { email: `ceo@${D}`, name: 'Marcus Delaney', title: 'Chief operating officer', roles: ['group_gm'], scope: 'ALL' },
  { email: `finance@${D}`, name: 'Priya Raman', title: 'Corporate accountant', roles: ['accountant'], scope: 'ALL' },
  { email: `sales@${D}`, name: 'Danielle Brooks', title: 'Director of sales', roles: ['central_bookings_manager'], scope: 'ALL' },
  { email: `sales2@${D}`, name: 'Kevin O’Rourke', title: 'Sales manager, groups and events', roles: ['reservation_agent'], scope: 'ALL' },
  { email: `gm.chicago@${D}`, name: 'Jonathan Pierce', title: 'General manager, Chicago', roles: ['general_manager'], scope: 'CHI', dept: 'MANAGEMENT' },
  { email: `gm.miami@${D}`, name: 'Sofia Alvarez', title: 'General manager, Miami Beach', roles: ['general_manager'], scope: 'MIA', dept: 'MANAGEMENT' },
  { email: `manager@${D}`, name: 'Rachel Kim', title: 'Front office manager, Chicago', roles: ['property_admin'], scope: 'CHI', dept: 'MANAGEMENT' },
  { email: `frontdesk@${D}`, name: 'Tyler Bennett', title: 'Front desk agent, Chicago', roles: ['front_desk_agent'], scope: 'CHI', dept: 'FRONT_DESK' },
  { email: `frontdesk.miami@${D}`, name: 'Camila Torres', title: 'Front desk agent, Miami Beach', roles: ['front_desk_agent'], scope: 'MIA', dept: 'FRONT_DESK' },
  { email: `nightaudit@${D}`, name: 'Grace Okafor', title: 'Night auditor, Chicago', roles: ['front_desk_agent', 'night_auditor'], scope: 'CHI', dept: 'FRONT_DESK' },
  { email: `housekeeping@${D}`, name: 'Linda Nowak', title: 'Executive housekeeper, Chicago', roles: ['housekeeping_supervisor'], scope: 'CHI', dept: 'HOUSEKEEPING' },
  { email: `attendant@${D}`, name: 'Maria Santos', title: 'Room attendant, Chicago', roles: ['housekeeper'], scope: 'CHI', dept: 'HOUSEKEEPING' },
  { email: `attendant2@${D}`, name: 'Denise Walker', title: 'Room attendant, Chicago', roles: ['housekeeper'], scope: 'CHI', dept: 'HOUSEKEEPING' },
  { email: `housekeeping.miami@${D}`, name: 'Yolanda Cruz', title: 'Executive housekeeper, Miami Beach', roles: ['housekeeping_supervisor'], scope: 'MIA', dept: 'HOUSEKEEPING' },
  { email: `attendant.miami@${D}`, name: 'Ana Reyes', title: 'Room attendant, Miami Beach', roles: ['housekeeper'], scope: 'MIA', dept: 'HOUSEKEEPING' },
  { email: `engineering@${D}`, name: 'Frank Kowalski', title: 'Engineer, Chicago', roles: ['maintenance_technician'], scope: 'CHI', dept: 'MAINTENANCE' },
  { email: `chef@${D}`, name: 'Antoine Mercer', title: 'Executive chef, Chicago', roles: ['head_chef'], scope: 'CHI', dept: 'FNB' },
  { email: `chef.miami@${D}`, name: 'Isabel Marin', title: 'Executive chef, Miami Beach', roles: ['head_chef'], scope: 'MIA', dept: 'FNB' },
  { email: `security@${D}`, name: 'Andre Hughes', title: 'Lobby security, Chicago', roles: ['gate_security'], scope: 'CHI', dept: 'SECURITY' },
];

export const COMPANIES = [
  { name: 'Northwind Analytics Inc.', contactName: 'Laura Chen', creditLimit: '75000', termsDays: 30 },
  { name: 'Bluefield Medical Group', contactName: 'Dr. Samuel Ortiz', creditLimit: '60000', termsDays: 45 },
  { name: 'Harborstone Legal LLP', contactName: 'Nina Patel', creditLimit: '50000', termsDays: 30 },
  { name: 'Summit Ridge Energy', contactName: 'Paul Jensen', creditLimit: '40000', termsDays: 30 },
];
export const FIRST = ['James', 'Olivia', 'William', 'Emma', 'Benjamin', 'Charlotte', 'Henry', 'Amelia', 'Daniel', 'Harper', 'Michael', 'Evelyn', 'Samuel', 'Abigail', 'David', 'Ella', 'Joseph', 'Nora', 'Carlos', 'Lucia', 'Wei', 'Mei', 'Aiden', 'Hannah', 'Noah', 'Priya', 'Omar', 'Leah', 'Robert', 'Grace'];
export const LAST = ['Anderson', 'Brooks', 'Carter', 'Diaz', 'Edwards', 'Foster', 'Garcia', 'Hayes', 'Ingram', 'Johnson', 'Keller', 'Lopez', 'Mitchell', 'Nguyen', 'Owens', 'Parker', 'Quinn', 'Reynolds', 'Sullivan', 'Thompson', 'Underwood', 'Vasquez', 'Wallace', 'Young', 'Zimmerman', 'Coleman', 'Harris', 'Morgan', 'Russell', 'Stewart'];

export interface DemoDish { name: string; price: string; text: string; allergens?: string[]; dietary?: string[]; calories?: number }
export const MENU: Array<{ category: string; dishes: DemoDish[] }> = [
  { category: 'Breakfast', dishes: [
    { name: 'All-American Breakfast', price: '32', text: 'Two eggs any style, applewood bacon, breakfast potatoes and toast.', allergens: ['EGGS', 'GLUTEN'], calories: 820 },
    { name: 'Steel-Cut Oatmeal', price: '18', text: 'Brown sugar, golden raisins and toasted pecans.', allergens: ['NUTS'], dietary: ['VEGETARIAN'], calories: 410 }] },
  { category: 'Starters and salads', dishes: [
    { name: 'Classic Caesar', price: '22', text: 'Little gem, shaved parmesan, sourdough crumb.', allergens: ['DAIRY', 'EGGS', 'FISH', 'GLUTEN'], calories: 460 },
    { name: 'Jumbo Shrimp Cocktail', price: '29', text: 'Five chilled shrimp, horseradish cocktail sauce.', allergens: ['SHELLFISH'], dietary: ['GLUTEN_FREE'], calories: 240 }] },
  { category: 'Mains', dishes: [
    { name: 'Larkmont Burger', price: '31', text: 'Eight-ounce prime beef, aged cheddar, brioche bun, fries.', allergens: ['DAIRY', 'GLUTEN', 'EGGS'], calories: 1120 },
    { name: 'Prime New York Strip', price: '68', text: 'Fourteen ounces, garlic butter, grilled asparagus.', allergens: ['DAIRY'], dietary: ['GLUTEN_FREE'], calories: 980 },
    { name: 'Pan-Roasted Salmon', price: '46', text: 'Lemon beurre blanc, wild rice, seasonal greens.', allergens: ['FISH', 'DAIRY'], calories: 690 },
    { name: 'Wild Mushroom Risotto', price: '36', text: 'Arborio rice, porcini, pecorino.', allergens: ['DAIRY'], dietary: ['VEGETARIAN', 'GLUTEN_FREE'], calories: 720 }] },
  { category: 'Desserts', dishes: [
    { name: 'New York Cheesecake', price: '17', text: 'Macerated berries, graham crust.', allergens: ['DAIRY', 'EGGS', 'GLUTEN'], dietary: ['VEGETARIAN'], calories: 640 },
    { name: 'Warm Chocolate Cake', price: '18', text: 'Vanilla bean ice cream.', allergens: ['DAIRY', 'EGGS', 'GLUTEN'], dietary: ['VEGETARIAN'], calories: 710 }] },
];
