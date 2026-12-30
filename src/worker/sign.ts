/**
 * Signing drafts by SMS from the owner's own page (/imza). The SMS code is the owner's legal signature, so it is
 * typed there by the owner; no MCP tool sends an SMS, takes a code or signs.
 *
 * Runs inside one Durable Object: every request meets the same state, and the GİB session opened when the SMS is
 * sent stays usable when the code comes back. This file has no Workers imports so it can be tested in Node.
 */
import { GibClient, GibCodeError, GibListRow, GibSessionError, GibSessionState } from '../gib/client';
import { parseIsoDate } from '../gib/dates';
import { checkPassphrase, PassphraseCheck, rowDate, sameString } from './link';
import { Deps, describeForm, istanbulNow, Session, SIGNED, UNSIGNED } from './service';

export interface SignStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** What the page shows about one draft. */
export interface DraftView {
  ettn: string; belgeNumarasi: string; tarih: string; date?: string; alici: string; vknTckn: string;
  /** missing when GİB's form could not be read; the page says so */
  odenecek?: number; kdv?: number; satirlar: string[];
}
export type ItemStatus =
  /** GİB lists it as signed */
  | 'imzali'
  /** GİB accepted the code, its list does not show it yet */
  | 'kabul'
  | 'imzasiz'
  | 'bilinmiyor';
export interface SignResult {
  at: number;
  items: Array<DraftView & { durum: ItemStatus }>;
  /** GİB's own words when the answer to the code was not a clear yes or no */
  note?: string;
}

export type SignView =
  | { kind: 'drafts'; drafts: DraftView[]; selected: string[]; notice?: string }
  | { kind: 'code'; drafts: DraftView[]; phone: string; expiresAt: number; notice?: string }
  | { kind: 'result' }
  | { kind: 'error'; message: string };

/** What the page needs from the desk; the Durable Object offers the same methods over RPC. */
export interface SignApi {
  tryPassphrase(ip: string, typed: string): Promise<PassphraseCheck | 'locked'>;
  startWebSession(): Promise<{ id: string; csrf: string }>;
  webSession(id: string): Promise<string | null>;
  endWebSession(id: string): Promise<void>;
  view(ettn?: string, date?: string): Promise<SignView>;
  send(ettns: string[]): Promise<void>;
  resend(): Promise<void>;
  /** true when there is a result to show */
  verify(code: string): Promise<boolean>;
  cancel(): Promise<void>;
  result(): Promise<SignResult | null>;
}

interface Pending {
  /** `sending` and `verifying` are written before the GİB call, so a crash in between is noticed */
  state: 'sending' | 'sent' | 'verifying';
  windows: Array<[string, string]>;
  rows: GibListRow[];
  drafts: DraftView[];
  expiresAt: number;
  attempts: number;
  oid?: string;
  phone?: string;
  session?: GibSessionState;
}

const MIN = 60_000;
export const WEB_SESSION_MS = 30 * MIN;
/** How long an unfinished signature may hold the portal session (GİB allows only one). */
export const PENDING_MS = 5 * MIN;
export const SMS_COOLDOWN_MS = MIN;
const RESULT_MS = 60 * MIN;
export const CODE_TRIES = 3;
export const MAX_DRAFTS = 25;
export const FAILS_PER_IP = 5;
const FAIL_IP_MS = 15 * MIN;
/** a cap over all addresses, so spreading guesses over many of them does not help */
export const FAILS_TOTAL = 50;
const FAIL_TOTAL_MS = 60 * MIN;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

export const maskPhone = (tel: string) => `••• ••• •• ${tel.replace(/\D/g, '').slice(-2)}`;

/** The last 7 days (the portal's own limit for one query), plus the linked draft's day when it is outside them. */
export function signWindows(now: Date, date?: string): Array<[string, string]> {
  const today = istanbulNow(now).date;
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const out: Array<[string, string]> = [[from, today]];
  if (date && (date < from || date > today)) out.push([date, date]);
  return out;
}

async function listRows(s: Session, windows: Array<[string, string]>): Promise<Map<string, GibListRow>> {
  const seen = new Map<string, GibListRow>();
  for (const [a, b] of windows) {
    for (const r of await s.read((c) => c.listIssued(parseIsoDate(a), parseIsoDate(b)))) seen.set(r.ettn, r);
  }
  return seen;
}

async function draftView(s: Session, row: GibListRow): Promise<DraftView> {
  const base: DraftView = {
    ettn: row.ettn, belgeNumarasi: row.belgeNumarasi, tarih: row.belgeTarihi, date: rowDate(row.belgeTarihi),
    alici: row.aliciUnvanAdSoyad ?? '', vknTckn: row.aliciVknTckn ?? '', satirlar: [],
  };
  try {
    const f = describeForm(await s.read((c) => c.invoiceForm(row.ettn))) as any;
    return {
      ...base, alici: base.alici || f.alici.ad || '', vknTckn: base.vknTckn || String(f.alici.vknTckn ?? ''),
      odenecek: f.odenecek, kdv: f.kdv, satirlar: f.satirlar.map((l: any) => String(l.ad ?? '')).filter(Boolean),
    };
  } catch (e) {
    if (e instanceof GibSessionError) throw e;
    return base;
  }
}

export class SignDesk implements SignApi {
  /** GİB steps run one after another; a second tap waits and then finds the state already moved on */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: SignStore, private readonly deps: () => Deps, private readonly passphrase: () => string | undefined) {}

  private now(): number { return this.deps().now().getTime(); }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /* ---------- who is at the page ---------- */

  async tryPassphrase(ip: string, typed: string): Promise<PassphraseCheck | 'locked'> {
    const now = Date.now();
    const fails = ((await this.store.get<Array<{ ip: string; at: number }>>('fails')) ?? []).filter((f) => now - f.at < FAIL_TOTAL_MS);
    if (fails.length >= FAILS_TOTAL || fails.filter((f) => f.ip === ip && now - f.at < FAIL_IP_MS).length >= FAILS_PER_IP) return 'locked';
    const check = checkPassphrase(typed, this.passphrase());
    if (check === 'wrong') await this.store.put('fails', [...fails, { ip, at: now }]);
    if (check === 'ok') await this.store.put('fails', fails.filter((f) => f.ip !== ip));
    return check;
  }

  private async webSessions(): Promise<Array<{ hash: string; csrf: string; exp: number }>> {
    return ((await this.store.get<Array<{ hash: string; csrf: string; exp: number }>>('web')) ?? []).filter((s) => s.exp > Date.now());
  }

  async startWebSession(): Promise<{ id: string; csrf: string }> {
    const id = randomId();
    const csrf = randomId();
    const hash = await sha256(id);
    await this.store.put('web', [...(await this.webSessions()), { hash, csrf, exp: Date.now() + WEB_SESSION_MS }].slice(-10));
    return { id, csrf };
  }

  /** The CSRF token of a live browser session, or null. Only a hash of the cookie is stored. */
  async webSession(id: string): Promise<string | null> {
    if (!id) return null;
    const hash = await sha256(id);
    return (await this.webSessions()).find((s) => sameString(s.hash, hash))?.csrf ?? null;
  }

  async endWebSession(id: string): Promise<void> {
    const hash = await sha256(id);
    await this.store.put('web', (await this.webSessions()).filter((s) => s.hash !== hash));
  }

  /* ---------- the page's steps ---------- */

  view(ettn?: string, date?: string): Promise<SignView> {
    return this.exclusive(async () => {
      try {
        const p = await this.settlePending();
        if (p) return { kind: 'code', drafts: p.drafts, phone: p.phone ?? '', expiresAt: p.expiresAt, notice: await this.takeNotice() };
        if (await this.store.get('unseen')) return { kind: 'result' };
        const windows = signWindows(this.deps().now(), date);
        const { drafts, all, total } = await this.session(async (s) => {
          const rows = await listRows(s, windows);
          const unsigned = [...rows.values()].filter((r) => r.onayDurumu === UNSIGNED);
          // the linked draft first, so the cap never hides it
          unsigned.sort((a, b) => Number(b.ettn === ettn) - Number(a.ettn === ettn));
          const views: DraftView[] = [];
          for (const r of unsigned.slice(0, MAX_DRAFTS)) views.push(await draftView(s, r));
          return { drafts: views, all: rows, total: unsigned.length };
        });
        await this.store.put('windows', windows);
        const notes = [await this.takeNotice()];
        const linked = ettn ? drafts.some((d) => d.ettn === ettn) : false;
        if (ettn && !linked) {
          notes.push(all.get(ettn)?.onayDurumu === SIGNED ? 'Bağlantıdaki fatura zaten imzalı.' : 'Bağlantıdaki taslak imza bekleyenler arasında yok.');
        }
        if (total > drafts.length) notes.push(`${total} taslağın ilk ${drafts.length} tanesi gösteriliyor.`);
        const selected = linked ? [ettn!] : !ettn && drafts.length === 1 ? [drafts[0].ettn] : [];
        return { kind: 'drafts', drafts, selected, notice: notes.filter(Boolean).join(' ') || undefined };
      } catch (e) {
        return { kind: 'error', message: msg(e) };
      }
    });
  }

  send(ettns: string[]): Promise<void> {
    return this.exclusive(() => this.guarded(async () => {
      if (await this.settlePending()) return; // a double tap: the code page is already up
      await this.startSms(ettns);
    }));
  }

  resend(): Promise<void> {
    return this.exclusive(() => this.guarded(async () => {
      const p = await this.settlePending();
      if (!p) return;
      const wait = await this.cooldown();
      if (wait) { await this.notice(wait); return; }
      await this.drop(p);
      await this.startSms(p.rows.map((r) => r.ettn));
    }));
  }

  verify(code: string): Promise<boolean> {
    return this.exclusive(async () => {
      try {
        const p = await this.settlePending();
        if (!p) return Boolean(await this.store.get('unseen'));
        const typed = code.replace(/\s/g, '');
        if (!/^[A-Za-z0-9]{4,10}$/.test(typed)) {
          await this.notice('SMS kodunu eksiksiz yazın.');
          return false;
        }
        return await this.sign(p, typed);
      } catch (e) {
        await this.notice(msg(e));
        return false;
      }
    });
  }

  cancel(): Promise<void> {
    return this.exclusive(() => this.guarded(async () => {
      const p = await this.settlePending();
      if (p) await this.drop(p);
    }));
  }

  async result(): Promise<SignResult | null> {
    await this.store.delete('unseen');
    const r = await this.store.get<SignResult>('result');
    return r && this.now() - r.at < RESULT_MS ? r : null;
  }

  /** Alarm: an unfinished signature gives the portal session back. */
  expire(): Promise<void> {
    return this.exclusive(async () => { await this.settlePending(); });
  }

  /* ---------- internals ---------- */

  private async guarded(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      await this.notice(msg(e));
    }
  }

  private notice(text: string): Promise<void> { return this.store.put('notice', text); }

  private async takeNotice(): Promise<string | undefined> {
    const t = await this.store.get<string>('notice');
    if (t) await this.store.delete('notice');
    return t;
  }

  /** A short GİB session: log in, work, log out. */
  private async session<T>(fn: (s: Session) => Promise<T>): Promise<T> {
    const s = new Session(this.deps());
    await s.open();
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  }

  private resumed(state: GibSessionState): Session {
    const s = new Session(this.deps());
    s.client = this.deps().newClient();
    s.client.resume(state);
    return s;
  }

  private async clearPending(): Promise<void> {
    await this.store.delete('pending');
    await this.store.deleteAlarm();
  }

  /** Forgets an unfinished signature and closes its portal session. Signs nothing. */
  private async drop(p: Pending): Promise<void> {
    if (p.session) await this.resumed(p.session).close();
    await this.clearPending();
  }

  /** The signature waiting for its code, after dealing with one that expired or was cut off by a restart. */
  private async settlePending(): Promise<Pending | null> {
    const p = await this.store.get<Pending>('pending');
    if (!p) return null;
    if (p.state === 'verifying') {
      // cut off between sending the code and reading the answer: ask GİB what happened, never send it again
      await this.finish(p, p.session ? this.resumed(p.session) : null, false);
      return null;
    }
    if (p.state === 'sending') {
      await this.drop(p);
      await this.notice('SMS isteği yarıda kaldı; hiçbir şey imzalanmadı. Yeniden deneyin.');
      return null;
    }
    if (this.now() >= p.expiresAt) {
      await this.drop(p);
      await this.notice('Süre doldu, hiçbir şey imzalanmadı. Yeni SMS isteyin.');
      return null;
    }
    return p;
  }

  private async cooldown(): Promise<string | null> {
    const left = ((await this.store.get<number>('lastSms')) ?? 0) + SMS_COOLDOWN_MS - this.now();
    return left > 0 ? `Yeni SMS için ${Math.ceil(left / 1000)} saniye bekleyin.` : null;
  }

  private async startSms(ettns: string[]): Promise<void> {
    const wanted = [...new Set(ettns)].slice(0, MAX_DRAFTS);
    if (wanted.length === 0) { await this.notice('İmzalanacak taslağı seçin.'); return; }
    const windows = await this.store.get<Array<[string, string]>>('windows');
    if (!windows) { await this.notice('Liste yenilendi, taslağı yeniden seçin.'); return; }
    const wait = await this.cooldown();
    if (wait) { await this.notice(wait); return; }

    const s = new Session(this.deps());
    await s.open();
    let keep = false;
    try {
      // read again now, so what the code page shows is what gets signed
      const all = await listRows(s, windows);
      const rows = wanted.map((e) => all.get(e)).filter((r): r is GibListRow => r?.onayDurumu === UNSIGNED);
      if (rows.length !== wanted.length) {
        await this.notice('Seçtiğiniz taslaklardan biri artık imza beklemiyor. SMS gönderilmedi, listeyi kontrol edin.');
        return;
      }
      const drafts: DraftView[] = [];
      for (const r of rows) drafts.push(await draftView(s, r));
      const phone = await s.read((c) => c.phoneNumber());
      const p: Pending = { state: 'sending', windows, rows, drafts, attempts: 0, expiresAt: this.now() + PENDING_MS, phone: maskPhone(phone), session: s.client.sessionState() };
      await this.store.put('pending', p);
      await this.store.setAlarm(p.expiresAt);
      await this.store.put('lastSms', this.now());
      let oid: string;
      try {
        oid = await s.client.sendSmsCode(phone);
      } catch (e) {
        // a dropped session means the portal refused the request, so no SMS went out yet
        if (!(e instanceof GibSessionError)) throw e;
        await s.again();
        oid = await s.client.sendSmsCode(phone);
      }
      const expiresAt = this.now() + PENDING_MS;
      await this.store.put('pending', { ...p, state: 'sent', oid, expiresAt, session: s.client.sessionState() } satisfies Pending);
      await this.store.setAlarm(expiresAt);
      keep = true;
    } finally {
      if (!keep) {
        await s.close();
        await this.clearPending();
      }
    }
  }

  /** Sends the owner's code. Returns true once there is a result, false when the code page stays up. */
  private async sign(p: Pending, code: string): Promise<boolean> {
    await this.store.put('pending', { ...p, state: 'verifying' } satisfies Pending);
    const s = this.resumed(p.session!);
    const submit = (c: GibClient) => c.verifySmsCode(code, p.oid!, p.rows);
    try {
      try {
        await submit(s.client);
      } catch (e) {
        if (!(e instanceof GibSessionError)) throw e;
        // The portal refused the call because the session had dropped. Log in, make sure every draft is still
        // unsigned, and only then send the owner's code this one more time.
        await s.again();
        const now = await listRows(s, p.windows);
        if (!p.rows.every((r) => now.get(r.ettn)?.onayDurumu === UNSIGNED)) {
          await this.finish(p, s, false);
          return true;
        }
        await submit(s.client);
      }
    } catch (e) {
      if (!(e instanceof GibCodeError)) {
        // no clear answer: look at the invoices themselves instead of sending the code again
        await this.finish(p, s, false, msg(e));
        return true;
      }
      const attempts = p.attempts + 1;
      if (attempts >= CODE_TRIES) {
        await s.close();
        await this.clearPending();
        await this.notice(`${msg(e)}. ${CODE_TRIES} deneme bitti, hiçbir şey imzalanmadı. Yeni SMS isteyin.`);
        return false;
      }
      await this.store.put('pending', { ...p, state: 'sent', attempts, session: s.client.sessionState() } satisfies Pending);
      await this.notice(`${msg(e)}. Kodu kontrol edip yeniden yazın.`);
      return false;
    }
    await this.finish(p, s, true);
    await this.store.delete('lastSms'); // that code is used up, so the next invoice need not wait
    return true;
  }

  /** Reads each invoice's real status, stores the result and closes the portal session. */
  private async finish(p: Pending, s: Session | null, accepted: boolean, note?: string): Promise<void> {
    let rows: Map<string, GibListRow> | null = null;
    try {
      if (s) rows = await listRows(s, p.windows);
    } catch {
      // the old session may be the problem: one look with a new one
      await s?.close();
      s = null;
    }
    if (!rows) {
      try {
        rows = await this.session((x) => listRows(x, p.windows));
      } catch {
        // stays unknown; the page says so
      }
    }
    await s?.close();
    const durum = (r: GibListRow): ItemStatus => {
      const now = rows?.get(r.ettn)?.onayDurumu;
      if (now === SIGNED) return 'imzali';
      if (accepted) return 'kabul';
      return now === UNSIGNED ? 'imzasiz' : 'bilinmiyor';
    };
    await this.store.put('result', { at: this.now(), items: p.drafts.map((d, i) => ({ ...d, durum: durum(p.rows[i]) })), note } satisfies SignResult);
    await this.store.put('unseen', true);
    await this.clearPending();
  }
}
