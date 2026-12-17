export const ACTIONS = ['view', 'create', 'edit', 'approve', 'delete', 'export'];
export const MODULES = {
  facilities: 'Facilities, rooms and settings', users: 'Users and roles', residents: 'Residents', complaints: 'Complaints',
  leave: 'Leave', breaks: 'Breaks', attendance: 'Attendance', emergency: 'Emergency', inventory: 'Inventory', amenities: 'Amenities',
  parcels: 'Parcels', visitors: 'Visitors', guesthouse: 'Guest house', discipline: 'Disciplinary action', billing: 'Billing and payments',
  fees: 'Hostel fees', fines: 'Fines', laundry: 'Laundry', electricity: 'Electricity', charges: 'Other charges', notices: 'Notices',
  food: 'Food menu', suggestions: 'Suggestions', feedback: 'Feedback', occupancy: 'Occupancy', analytics: 'Analytics', reports: 'Reports',
  cameras: 'Cameras (CCTV)', notifications: 'Notification setup', audit: 'Audit log',
};
const work = ['view', 'create', 'edit', 'export'];
const manage = ['view', 'create', 'edit', 'approve', 'export'];
const grant = (actions, ...mods) => Object.fromEntries(mods.map((m) => [m, actions]));
const everything = grant([...ACTIONS], ...Object.keys(MODULES));

/** Roles created for every new vendor. Vendors can edit them or add their own. Limits are in paise (null = unlimited). */
export const ROLE_TEMPLATES = [
  { name: 'Owner', system: 1, level: 3, permissions: everything, approval_limit: null },
  { name: 'Facility Manager', level: 2, permissions: { ...everything, users: ['view', 'create', 'edit'], audit: ['view', 'export'] }, approval_limit: 1000000 },
  {
    name: 'Warden', level: 1, approval_limit: 50000,
    permissions: {
      ...grant(manage, 'attendance', 'leave', 'breaks', 'complaints', 'discipline', 'notices', 'visitors', 'emergency', 'parcels'),
      ...grant(work, 'residents', 'amenities', 'guesthouse', 'inventory', 'food', 'suggestions', 'feedback'),
      ...grant(['view', 'create', 'approve'], 'fines'), ...grant(['view'], 'facilities', 'occupancy', 'analytics', 'laundry', 'cameras'), ...grant(work, 'reports'),
    },
  },
  {
    name: 'Accountant', level: 1, approval_limit: 200000,
    permissions: {
      ...grant(manage, 'billing', 'fees', 'fines', 'charges', 'electricity'), ...grant(work, 'reports'), ...grant(['view', 'export'], 'residents', 'laundry', 'guesthouse'),
      ...grant(['view'], 'facilities', 'occupancy', 'analytics'),
    },
  },
  { name: 'Security', level: 0, approval_limit: 0, home: 'gate', permissions: { ...grant(work, 'visitors', 'parcels', 'breaks'), ...grant(['view', 'create', 'edit'], 'emergency'), ...grant(['view', 'edit'], 'leave', 'attendance'), ...grant(['view', 'export'], 'reports'), guesthouse: ['view'], cameras: ['view'] } },
  { name: 'Maintenance Staff', level: 0, approval_limit: 0, assigned_only: 1, permissions: { ...grant(['view', 'edit'], 'complaints'), ...grant(['view', 'create', 'edit'], 'inventory') } },
  { name: 'Laundry Staff', level: 0, approval_limit: 0, permissions: grant(['view', 'create', 'edit'], 'laundry') },
  { name: 'Mess Staff', level: 0, approval_limit: 0, permissions: grant(['view', 'create', 'edit'], 'food', 'inventory') },
];

/**
 * Roles for the company's own team (platform logins). What each can do:
 * customers / customers.edit, plans / plans.edit, support (open a customer's data), team (manage these logins),
 * activity (the platform activity log) and system (background jobs).
 */
export const PLATFORM_ROLES = {
  owner: { label: 'Super admin', about: 'Everything, including the team', can: ['customers', 'customers.edit', 'plans', 'plans.edit', 'support', 'team', 'activity', 'system'] },
  manager: { label: 'Platform manager', about: 'Customers, plans and support, but not the team', can: ['customers', 'customers.edit', 'plans', 'plans.edit', 'support', 'activity', 'system'] },
  billing: { label: 'Billing', about: 'Customers and their subscriptions; sees plans', can: ['customers', 'customers.edit', 'plans', 'activity'] },
  support: { label: 'Support agent', about: 'Sees customers and opens support access when asked', can: ['customers', 'plans', 'support'] },
  viewer: { label: 'Read only', about: 'Sees customers, plans and activity; changes nothing', can: ['customers', 'plans', 'activity'] },
};
/** Modules every plan includes: without them a customer cannot run a hostel at all. */
export const CORE_MODULES = ['facilities', 'users', 'residents', 'occupancy', 'notifications', 'audit'];
