import { GibBusyError, GibClient, GibListRow, GibSessionError } from '../gib/client';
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

/** Pauses between login attempts; injectable so tests run fast. */
export let sessionSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export function setSessionSleep(fn: (ms: number) => Promise<void>): void { sessionSleep = fn; }

/** GİB allows one session per user, so work in this isolate runs one at a time. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

const LOGIN_TRIES = 4;
const SESSION_TRIES = 3;

/**
 * A GİB session for one tool call. The portal ties the session token to the caller's IP, and a Worker's
 * outgoing IP can change between requests, so a session can drop mid-call; `again` logs in afresh.
 */
export class Session {
  client!: GibClient;
  constructor(private readonly deps: Deps) {}

  async open(): Promise<void> {
    for (let i = 1; ; i++) {
      this.client = this.deps.newClient();
      try {
        await this.client.login(this.deps.userid, this.deps.password);
        return;
      } catch (e) {
        // another call (or a session that did not log out) still holds the user; it frees up shortly
        if (!(e instanceof GibBusyError) || i >= LOGIN_TRIES) throw e;
        await sessionSleep(2000 * i);
      }
    }
  }

  async again(): Promise<void> {
    await this.client.logout().catch(() => undefined);
    await this.open();
  }

  /** Runs a step that is safe to repeat, logging in again when the session drops. */
  async read<T>(step: (c: GibClient) => Promise<T>): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await step(this.client);
      } catch (e) {
        if (!(e instanceof GibSessionError) || i >= SESSION_TRIES) throw e;
        await this.again();
      }
    }
  }

  close(): Promise<void> {
    return this.client.logout().catch(() => undefined);
  }
}

function withSession<T>(deps: Deps, fn: (s: Session) => Promise<T>): Promise<T> {
  return serialized(async () => {
    const s = new Session(deps);
    await s.open();
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  });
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
  return withSession(deps, async (s) => {
    const taxId = req.taxId.trim();
    const recipient = await s.read((c) => c.lookupRecipient(taxId));
    const issue = buildIssueForm(toIssueInput(req, recipient, deps.now()));
    const day = parseIsoDate(req.date);
    const before = new Set((await s.read((c) => c.listIssued(day, day))).map((r) => r.ettn));
    const fresh = async () => (await s.read((c) => c.listIssued(day, day)))
      .filter((r) => !before.has(r.ettn) && (!r.aliciVknTckn || r.aliciVknTckn === taxId));
    try {
      await s.client.createDraft(issue.form);
    } catch (e) {
      // A dropped session means the portal refused the command. Check the list before sending it once more,
      // so a create that did go through is never repeated.
      if (!(e instanceof GibSessionError)) throw e;
      await s.again();
      if ((await fresh()).length === 0) await s.client.createDraft(issue.form);
    }
    const made = await fresh();
    const summary = summarize(issue);
    if (made.length === 1) return { created: true, ettn: made[0].ettn, belgeNumarasi: made[0].belgeNumarasi, summary };
    return { created: true, candidates: made, summary };
  });
}

/** The portal lists at most 7 days at a time; longer ranges are read in 7-day windows. */
export const LIST_WINDOW_DAYS = 7;
export const LIST_MAX_DAYS = 100;
const DAY_MS = 24 * 3600 * 1000;

export function listWindows(from: string, to: string): Array<[Date, Date]> {
  const start = parseIsoDate(from);
  const end = parseIsoDate(to);
  if (end < start) throw new ServiceError('Bitiş tarihi başlangıçtan önce olamaz');
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
  if (days > LIST_MAX_DAYS) throw new ServiceError(`En fazla ${LIST_MAX_DAYS} günlük aralık listelenebilir`);
  const out: Array<[Date, Date]> = [];
  for (let t = start.getTime(); t <= end.getTime(); t += LIST_WINDOW_DAYS * DAY_MS) {
    out.push([new Date(t), new Date(Math.min(t + (LIST_WINDOW_DAYS - 1) * DAY_MS, end.getTime()))]);
  }
  return out;
}

export function listInvoices(deps: Deps, from: string, to: string): Promise<GibListRow[]> {
  const windows = listWindows(from, to);
  return withSession(deps, async (s) => {
    const seen = new Map<string, GibListRow>();
    for (const [a, b] of windows) {
      for (const r of await s.read((c) => c.listIssued(a, b))) seen.set(r.ettn, r);
    }
    return [...seen.values()];
  });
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
  const got = await withSession(deps, (s) => s.read(async (c) => {
    const row = await findRow(c, ettn, date);
    requireSigned(row);
    return { row, ...(await c.download(row)) };
  }));
  if (!opts.pdf) return got;
  if (!deps.renderPdf) throw new ServiceError('PDF için tarayıcı bağlantısı (BROWSER) tanımlı değil');
  return { ...got, pdf: await deps.renderPdf(got.html) };
}

/** Deletes an unsigned draft. Signed invoices can only be cancelled on the portal. */
export function deleteDraft(deps: Deps, ettn: string, date: string, reason: string): Promise<string> {
  // a delete the portal refused for a dropped session did not happen, so the whole step can run again
  return withSession(deps, (s) => s.read(async (c) => {
    const row = await findRow(c, ettn, date);
    if (row.onayDurumu === SIGNED) throw new ServiceError(`${row.belgeNumarasi} imzalı; silinemez, iptali portaldan yapılır`);
    await c.deleteDraft(row, reason);
    return row.belgeNumarasi;
  }));
}
