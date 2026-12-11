export interface Address { street?: string; buildingNumber?: string; district?: string; city?: string; postalCode?: string; country?: string }
export interface Counterparty { name: string; taxId: string; firstName?: string; familyName?: string; taxOffice?: string; address: Address }
export interface InvoiceLine { name: string; quantity: number; unitCode: string; unitPrice: number; lineExtension: number; discount: number; taxPercent: number; taxAmount: number }
export interface Invoice {
  ettn: string;
  number: string;
  /** YYYY-MM-DD */
  issueDate: string;
  issueTime?: string;
  profileId: string;
  typeCode: string;
  currency: string;
  supplier: Counterparty;
  customer: Counterparty;
  lines: InvoiceLine[];
  taxExclusive: number;
  taxTotal: number;
  payable: number;
  notes: string[];
}

/** GİB marks some returns only in free text (e.g. "… siparişi iadesi") while typing them SATIS. */
export function isReturnInvoice(inv: Invoice): boolean {
  return inv.typeCode.toUpperCase() === 'IADE' || inv.notes.some((n) => n.toLocaleLowerCase('tr-TR').includes('iade'));
}
