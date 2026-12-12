/** Charge heads created for each vendor. Vendors can change names, tax and SAC codes; the code links system charges. */
const h = (code, name, tax_percent = 0, sac = null) => ({ code, name, tax_percent, sac, status: 'active' });
export const DEFAULT_HEADS = [
  h('rent', 'Room rent', 0, '996311'), h('mess', 'Mess', 5, '996333'), h('maintenance', 'Maintenance', 0, '999799'), h('electricity', 'Electricity', 0, '996912'),
  h('laundry', 'Laundry', 18, '999712'), h('fine', 'Fine'), h('late_fee', 'Late fee'), h('deposit', 'Security deposit'), h('admission', 'Admission and registration'),
  h('amenity', 'Amenities', 18, '999799'), h('guesthouse', 'Guest house', 12, '996311'), h('damage', 'Damage recovery'), h('opening', 'Opening balance'), h('other', 'Other charges', 18, '999799'),
];
