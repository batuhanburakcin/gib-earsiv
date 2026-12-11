import { GibClient, GibListRow } from '../gib/client';
import { parseIsoDate } from '../gib/dates';
import { buildIssueForm, IssueForm, IssueInput, IssueLine } from '../gib/issue';
import { checkWithholdingFraction } from '../gib/withholding';

/** What the connector is given for one invoice: Odoo's posted customer invoice, flattened. */
export interface InvoiceRequest {
  /** YYYY-MM-DD */
  date: string;
  /** HH:mm:ss; Istanbul time now when left out */
  time?: string;
  taxId: string;
  partyName: string;
  address?: { street?: string; district?: string; city?: string; postalCode?: string };
  /** e.g. the Odoo invoice number, printed in the invoice's note */
  note?: string;
  lines: Array<{
    name: string; quantity: number; unit: string; unitPrice: number; taxPercent: number;
    discountPercent?: number; discountAmount?: number; discountReason?: string;
    withholdingCode?: string;
    /** Odoo's tevkifat fraction, e.g. "7/10"; checked against the code */
    withholdingFraction?: string;
  }>;
}

export interface Deps {
  newClient(): GibClient;
  userid: string;
  password: string;
  now(): Date;
  renderPdf?(html: string): Promise<Uint8Array>;
}

export class ServiceError extends Error {}

const SIGNED = 'Onaylandı';

/** HH:mm:ss and YYYY-MM-DD in Istanbul, wherever the Worker runs. */
export function istanbulNow(d: Date): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

function toLines(req: InvoiceRequest): IssueLine[] {
  return req.lines.map((l) => {
    if (l.withholdingFraction) {
      const m = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(l.withholdingFraction);
      if (!m) throw new ServiceError(`Tevkifat oranı "a/b" biçiminde olmalı: ${l.withholdingFraction}`);
      if (!l.withholdingCode) throw new ServiceError(`${l.name}: tevkifat oranı var ama GİB tevkifat kodu yok`);
      checkWithholdingFraction(l.withholdingCode, Number(m[1]), Number(m[2]));
    }
    return {
      name: l.name, quantity: l.quantity, unit: l.unit, rate: l.unitPrice, taxPercent: l.taxPercent,
      discountPercent: l.discountPercent, discountAmount: l.discountAmount, discountReason: l.discountReason,
      withholdingCode: l.withholdingCode,
    };
  });
}

function toIssueInput(req: InvoiceRequest, recipient: IssueInput['recipient'], now: Date): IssueInput {
  return {
    date: parseIsoDate(req.date), time: req.time ?? istanbulNow(now).time, taxId: req.taxId.trim(), recipient,
    partyName: req.partyName, address: req.address ?? {}, lines: toLines(req), note: req.note,
  };
}

export function summarize(f: IssueForm): Record<string, unknown> {
  return {
    faturaTipi: (f.form as any).faturaTipi,
    satirlar: f.lines,
    brutToplam: f.gross, iskonto: f.discountTotal, matrah: f.taxExclusive, kdv: f.taxTotal,
    tevkifat: f.withholdingTotal, odenecek: f.payable,
  };
}

/** Totals exactly as the GİB form will carry them; touches nothing. */
export function previewInvoice(req: InvoiceRequest, now: Date): Record<string, unknown> {
  const blank = { unvan: '', adi: '', soyadi: '', vergiDairesi: '' };
  return summarize(buildIssueForm(toIssueInput(req, blank, now)));
}

async function withSession<T>(deps: Deps, fn: (c: GibClient) => Promise<T>): Promise<T> {
  const c = deps.newClient();
  await c.login(deps.userid, deps.password);
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

export interface DraftResult {
  created: boolean;
  ettn?: string;
  belgeNumarasi?: string;
  /** set when the new draft could not be told apart from others */
  candidates?: GibListRow[];
  summary: Record<string, unknown>;
}

/**
 * Creates an unsigned draft at GİB. The portal answers only "başarıyla", so the new draft is found by
 * listing the day before and after; the create call itself is never retried (it could make two drafts).
 */
export async function createDraft(deps: Deps, req: InvoiceRequest): Promise<DraftResult> {
  return withSession(deps, async (c) => {
    const recipient = await c.lookupRecipient(req.taxId.trim());
    const issue = buildIssueForm(toIssueInput(req, recipient, deps.now()));
    const day = parseIsoDate(req.date);
    const before = new Set((await c.listIssued(day, day)).map((r) => r.ettn));
    await c.createDraft(issue.form);
    const fresh = (await c.listIssued(day, day)).filter((r) => !before.has(r.ettn) && (!r.aliciVknTckn || r.aliciVknTckn === req.taxId.trim()));
    const summary = summarize(issue);
    if (fresh.length === 1) return { created: true, ettn: fresh[0].ettn, belgeNumarasi: fresh[0].belgeNumarasi, summary };
    return { created: true, candidates: fresh, summary };
  });
}

export function listInvoices(deps: Deps, from: string, to: string): Promise<GibListRow[]> {
  return withSession(deps, (c) => c.listIssued(parseIsoDate(from), parseIsoDate(to)));
}

async function findRow(c: GibClient, ettn: string, date: string): Promise<GibListRow> {
  const day = parseIsoDate(date);
  const row = (await c.listIssued(day, day)).find((r) => r.ettn === ettn);
  if (!row) throw new ServiceError(`${date} tarihinde ${ettn} ETTN'li fatura bulunamadı`);
  return row;
}

function requireSigned(row: GibListRow): void {
  if (row.onayDurumu !== SIGNED) {
    throw new ServiceError(`${row.belgeNumarasi} henüz imzalı değil (durum: ${row.onayDurumu}). Önce GİB portalında SMS ile imzalayın.`);
  }
}

export interface SignedInvoice { row: GibListRow; html: string; xml: string; pdf?: Uint8Array }

/** A signed invoice's documents, with a PDF when a renderer is configured. Drafts are refused. */
export async function signedInvoice(deps: Deps, ettn: string, date: string, opts: { pdf: boolean }): Promise<SignedInvoice> {
  const got = await withSession(deps, async (c) => {
    const row = await findRow(c, ettn, date);
    requireSigned(row);
    return { row, ...(await c.download(row)) };
  });
  if (!opts.pdf) return got;
  if (!deps.renderPdf) throw new ServiceError('PDF için tarayıcı bağlantısı (BROWSER) tanımlı değil');
  return { ...got, pdf: await deps.renderPdf(got.html) };
}

/** Deletes an unsigned draft. Signed invoices can only be cancelled on the portal. */
export function deleteDraft(deps: Deps, ettn: string, date: string, reason: string): Promise<string> {
  return withSession(deps, async (c) => {
    const row = await findRow(c, ettn, date);
    if (row.onayDurumu === SIGNED) throw new ServiceError(`${row.belgeNumarasi} imzalı; silinemez, iptali portaldan yapılır`);
    await c.deleteDraft(row, reason);
    return row.belgeNumarasi;
  });
}
