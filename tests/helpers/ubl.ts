import { Counterparty, Invoice } from '../../src/model';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const opt = (tag: string, v?: string) => (v ? `<${tag}>${esc(v)}</${tag}>` : '');

function party(p: Counterparty): string {
  const scheme = p.taxId.length === 11 ? 'TCKN' : 'VKN';
  return `<cac:Party>
    <cac:PartyIdentification><cbc:ID schemeID="${scheme}">${p.taxId}</cbc:ID></cac:PartyIdentification>
    ${p.firstName ? '' : `<cac:PartyName><cbc:Name>${esc(p.name)}</cbc:Name></cac:PartyName>`}
    <cac:PostalAddress>${opt('cbc:StreetName', p.address.street)}${opt('cbc:BuildingNumber', p.address.buildingNumber)}${opt('cbc:CitySubdivisionName', p.address.district)}${opt('cbc:CityName', p.address.city)}${opt('cbc:PostalZone', p.address.postalCode)}<cac:Country>${opt('cbc:Name', p.address.country)}</cac:Country></cac:PostalAddress>
    ${p.taxOffice ? `<cac:PartyTaxScheme><cac:TaxScheme><cbc:Name>${esc(p.taxOffice)}</cbc:Name></cac:TaxScheme></cac:PartyTaxScheme>` : ''}
    ${p.firstName ? `<cac:Person><cbc:FirstName>${esc(p.firstName)}</cbc:FirstName><cbc:FamilyName>${esc(p.familyName ?? '')}</cbc:FamilyName></cac:Person>` : ''}
  </cac:Party>`;
}

/** Minimal but structurally faithful UBL-TR invoice, shaped like GİB e-Arşiv Portal output. */
export function ublXml(inv: Invoice): string {
  const lines = inv.lines.map((l, i) => `<cac:InvoiceLine>
    <cbc:ID>${i + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="${l.unitCode}">${l.quantity}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="TRY">${l.lineExtension}</cbc:LineExtensionAmount>
    <cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:Amount currencyID="TRY">${l.discount}</cbc:Amount></cac:AllowanceCharge>
    <cac:TaxTotal><cbc:TaxAmount currencyID="TRY">${l.taxAmount}</cbc:TaxAmount>
      <cac:TaxSubtotal><cbc:TaxableAmount currencyID="TRY">${l.lineExtension}</cbc:TaxableAmount><cbc:TaxAmount currencyID="TRY">${l.taxAmount}</cbc:TaxAmount><cbc:Percent>${l.taxPercent}</cbc:Percent>
        <cac:TaxCategory><cac:TaxScheme><cbc:Name>KDV</cbc:Name><cbc:TaxTypeCode>0015</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>
    <cac:Item><cbc:Name>${esc(l.name)}</cbc:Name></cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="TRY">${l.unitPrice}</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:ProfileID>${inv.profileId}</cbc:ProfileID>
  <cbc:ID>${inv.number}</cbc:ID>
  <cbc:UUID>${inv.ettn}</cbc:UUID>
  <cbc:IssueDate>${inv.issueDate}</cbc:IssueDate>
  ${opt('cbc:IssueTime', inv.issueTime)}
  <cbc:InvoiceTypeCode>${inv.typeCode}</cbc:InvoiceTypeCode>
  ${inv.notes.map((n) => `<cbc:Note>${esc(n)}</cbc:Note>`).join('')}
  <cbc:DocumentCurrencyCode>${inv.currency}</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>${party(inv.supplier)}</cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>${party(inv.customer)}</cac:AccountingCustomerParty>
  <cac:TaxTotal><cbc:TaxAmount currencyID="TRY">${inv.taxTotal}</cbc:TaxAmount></cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="TRY">${inv.taxExclusive}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="TRY">${inv.taxExclusive}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="TRY">${inv.payable}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="TRY">${inv.payable}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  ${lines}
</Invoice>`;
}
