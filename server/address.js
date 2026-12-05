'use strict';
// București in addresses. ANAF's e-Factura has no locality called "București": for a client from București the locality is the
// sector ("Sector 1" … "Sector 6"), and an invoice that says only "București" is refused. So an order from București keeps the
// sector as its locality, and everything that needs the address in another form (the couriers) gets it from here.

const flat = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

const isBucharest = (county) => /^(mun(icipiul)?\.?\s*)?bucuresti\b/.test(flat(county));

// "Sector 5", "sectorul 5", "sect. 5", "București, sector 5" -> 5; no sector written -> 0
function sectorIn(text) {
  const m = /\bsect(?:or(?:ul)?)?\.?\s*([1-6])(?!\d)/.exec(flat(text));
  return m ? Number(m[1]) : 0;
}

// the sector of a customer from București (from the locality, otherwise from what was written in the address); 0 when it is not known
// or the customer is not from București
function sectorOf(customer) {
  const c = customer || {};
  return isBucharest(c.county) ? sectorIn(c.city) || sectorIn(c.address) : 0;
}

// the locality for the invoice: the sector for București, what the customer wrote everywhere else
function invoiceCity(customer) {
  const n = sectorOf(customer);
  return n ? 'Sector ' + n : (customer || {}).city;
}

// the address for a courier: their lists have "București" as the locality, so the sector goes into the street line
function courierPlace(customer) {
  const c = customer || {}, n = sectorOf(c);
  if (!n) return { county: c.county, city: c.city, address: c.address };
  return { county: c.county, city: 'București', address: sectorIn(c.address) ? c.address : String(c.address || '').replace(/[\s,;.]+$/, '') + ', Sector ' + n };
}

module.exports = { isBucharest, sectorIn, sectorOf, invoiceCity, courierPlace };
