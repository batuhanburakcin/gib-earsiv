import { Invoice, InvoiceLine } from '../../src/model';
import { vknCheckDigit } from '../../src/taxId';

let seq = 0;
/** Unique 10-digit VKN per call so tests never collide with real parties; its check digit holds, like a real one. */
export function testTaxId(): string {
  seq += 1;
  const first9 = `9${String(Date.now() % 1e5).padStart(5, '0')}${String(seq).padStart(3, '0')}`;
  return `${first9}${vknCheckDigit(first9)}`;
}

export function line(over: Partial<InvoiceLine> = {}): InvoiceLine {
  return { name: 'Test Hizmeti', quantity: 1, unitCode: 'C62', unitPrice: 18000, lineExtension: 18000, discount: 0, taxPercent: 20, taxAmount: 3600, ...over };
}

export function invoiceFixture(over: Partial<Invoice> = {}): Invoice {
  const id = testTaxId();
  const lines = over.lines ?? [line()];
  const taxExclusive = round2(lines.reduce((s, l) => s + l.lineExtension, 0));
  const taxTotal = round2(lines.reduce((s, l) => s + l.taxAmount, 0));
  return {
    ettn: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
    number: `GIBTEST${id}`,
    issueDate: '2026-09-02',
    issueTime: '15:01:26',
    profileId: 'EARSIVFATURA',
    typeCode: 'SATIS',
    currency: 'TRY',
    supplier: { name: 'ÖRNEK SATICI', taxId: '1111111111', address: { city: 'İstanbul', country: 'Türkiye' } },
    customer: { name: `TEST MÜŞTERİ ${id} LTD ŞTİ`, taxId: id, taxOffice: 'Kadıköy', address: { street: 'Test Sk.', city: 'İstanbul', country: 'Türkiye' } },
    lines,
    taxExclusive,
    taxTotal,
    payable: round2(taxExclusive + taxTotal),
    notes: [],
    ...over,
  };
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

export const COMPANY = { name: 'ÖRNEK SATICI', taxId: '1111111111', address: { city: 'İstanbul', country: 'Türkiye' } };

/** A purchase: unique test supplier → the company. */
export function purchaseFixture(over: Partial<Invoice> = {}): Invoice {
  const base = invoiceFixture(over);
  const vendor = { name: `TEST TEDARİKÇİ ${base.customer.taxId} LTD`, taxId: base.customer.taxId, address: { city: 'Antalya', country: 'Türkiye' } };
  return { ...base, supplier: over.supplier ?? vendor, customer: over.customer ?? COMPANY };
}
