import { XMLParser } from 'fast-xml-parser';
import { Counterparty, Invoice, InvoiceLine } from '../model';

const ARRAY_TAGS = new Set(['InvoiceLine', 'Note', 'TaxSubtotal', 'PartyIdentification', 'AllowanceCharge']);
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

type Node = Record<string, any>;

const text = (v: unknown): string => (v == null ? '' : typeof v === 'object' ? String((v as Node)['#text'] ?? '') : String(v));
function num(v: unknown): number {
  const s = text(v);
  if (s === '') return 0;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`UBL: sayı değil: ${s}`);
  return n;
}
const optText = (v: unknown) => text(v) || undefined;

function party(p: Node | undefined): Counterparty {
  if (!p) throw new Error('UBL: taraf bilgisi yok');
  const ids = (p.PartyIdentification ?? []) as Node[];
  const idNode = ids.find((i) => ['VKN', 'TCKN'].includes(i.ID?.['@_schemeID']));
  const firstName = optText(p.Person?.FirstName);
  const familyName = optText(p.Person?.FamilyName);
  const name = text(p.PartyName?.Name) || [firstName, familyName].filter(Boolean).join(' ');
  const a: Node = p.PostalAddress ?? {};
  return {
    name: name.trim(),
    taxId: text(idNode?.ID),
    firstName,
    familyName,
    taxOffice: optText(p.PartyTaxScheme?.TaxScheme?.Name),
    address: {
      street: optText(a.StreetName),
      buildingNumber: optText(a.BuildingNumber),
      district: optText(a.CitySubdivisionName),
      city: optText(a.CityName),
      postalCode: optText(a.PostalZone),
      country: optText(a.Country?.Name),
    },
  };
}

function line(l: Node): InvoiceLine {
  const q = l.InvoicedQuantity;
  const discount = ((l.AllowanceCharge ?? []) as Node[])
    .filter((c) => text(c.ChargeIndicator) !== 'true')
    .reduce((s, c) => s + num(c.Amount), 0);
  const subtotals = (l.TaxTotal?.TaxSubtotal ?? []) as Node[];
  const kdv = subtotals.find((s) => text(s.TaxCategory?.TaxScheme?.TaxTypeCode) === '0015') ?? subtotals[0];
  return {
    name: text(l.Item?.Name).trim(),
    quantity: num(q),
    unitCode: text(q?.['@_unitCode']),
    unitPrice: num(l.Price?.PriceAmount),
    lineExtension: num(l.LineExtensionAmount),
    discount,
    taxPercent: num(kdv?.Percent),
    taxAmount: num(kdv?.TaxAmount),
  };
}

export function parseUbl(xml: string): Invoice {
  const root = parser.parse(xml)?.Invoice as Node | undefined;
  if (!root) throw new Error('UBL: <Invoice> kökü bulunamadı');
  const lines = ((root.InvoiceLine ?? []) as Node[]).map(line);
  if (lines.length === 0) throw new Error('UBL: fatura satırı yok');
  const totals: Node = root.LegalMonetaryTotal ?? {};
  const taxTotal = Array.isArray(root.TaxTotal) ? root.TaxTotal[0] : root.TaxTotal;
  return {
    ettn: text(root.UUID),
    number: text(root.ID),
    issueDate: text(root.IssueDate),
    issueTime: optText(root.IssueTime),
    profileId: text(root.ProfileID),
    typeCode: text(root.InvoiceTypeCode),
    currency: text(root.DocumentCurrencyCode),
    supplier: party(root.AccountingSupplierParty?.Party),
    customer: party(root.AccountingCustomerParty?.Party),
    lines,
    taxExclusive: num(totals.TaxExclusiveAmount),
    taxTotal: num(taxTotal?.TaxAmount),
    payable: num(totals.PayableAmount),
    notes: ((root.Note ?? []) as unknown[]).map(text).filter(Boolean),
  };
}
