import { unzipSync } from 'fflate';
import { GIB_BASE_URL, GIB_REQUEST_DELAY_MS } from '../config';
import { gibDate } from './dates';

export class GibError extends Error {}
export class GibSessionError extends GibError {}
/** The portal refuses a second login while another session for the same user is open. */
export class GibBusyError extends GibError {}
/** The portal answered a signing attempt with a refusal (wrong or expired SMS code): nothing was signed. */
export class GibCodeError extends GibError {}
/** An open portal session, so a later request can carry on in it. Secret: never log or return it. */
export interface GibSessionState { token: string; cookies: Array<[string, string]> }

export interface GibListRow {
  ettn: string;
  belgeNumarasi: string;
  belgeTarihi: string;
  belgeTuru: string;
  onayDurumu: string;
  aliciVknTckn?: string;
  aliciUnvanAdSoyad?: string;
  saticiVknTckn?: string;
  saticiUnvanAdSoyad?: string;
  /** received documents: the portal's own record id and total, needed for an objection */
  faturaOid?: string;
  toplamTutar?: string | number;
  [field: string]: unknown;
}
export interface GibDocument { xml: string; html: string }
export interface Recipient { unvan: string; adi: string; soyadi: string; vergiDairesi: string }
export interface GibClientOptions { baseUrl?: string; fetchImpl?: typeof fetch; delayMs?: number; retries?: number }

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The portal reports an expired session as message type 4. */
const isSessionError = (body: any) => Boolean(body?.error)
  && (String(body?.messages?.[0]?.type) === '4' || /oturum|clientip/i.test(messagesOf(body)));

function messagesOf(body: any): string {
  const m = body?.messages;
  if (!Array.isArray(m) || m.length === 0) return 'bilinmeyen hata';
  const text = m.map((x: any) => (typeof x === 'string' ? x : x?.text ?? JSON.stringify(x))).join('; ');
  // the portal answers this both for a missing permission and for a stale session
  if (/yetkiniz yok/i.test(text)) return `${text} (GİB bu işleme izin vermedi; portalda bu ekranın sizde açık olduğunu kontrol edin)`;
  return text;
}

export type ObjectionMethod = 'NOTER' | 'TAAHHUTLU_MEKTUP' | 'TELGRAF' | 'KEP';
export const OBJECTION_METHODS: ObjectionMethod[] = ['NOTER', 'TAAHHUTLU_MEKTUP', 'TELGRAF', 'KEP'];

/** Read-side client for the e-Arşiv Portal. Never logs credentials or the session token. */
export class GibClient {
  private token: string | null = null;
  private cookies = new Map<string, string>();
  private callSeq = 0;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly delayMs: number;
  private readonly retries: number;

  constructor(o: GibClientOptions = {}) {
    this.baseUrl = o.baseUrl ?? GIB_BASE_URL;
    // wrapped: Workers throw "Illegal invocation" when the global fetch is called as a method of another object
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.delayMs = o.delayMs ?? GIB_REQUEST_DELAY_MS;
    this.retries = o.retries ?? 2;
  }

  async login(userid: string, password: string): Promise<void> {
    const body = await this.postForm('/earsiv-services/assos-login', {
      assoscmd: 'anologin', rtype: 'json', userid, sifre: password, sifre2: password, parola: '1',
    });
    if (!body?.token) {
      const msg = messagesOf(body);
      if (/birden fazla giri/i.test(msg)) throw new GibBusyError(`GİB girişi başarısız: ${msg}`);
      throw new GibError(`GİB girişi başarısız: ${msg}`);
    }
    this.token = String(body.token);
  }

  sessionState(): GibSessionState {
    return { token: this.requireToken(), cookies: [...this.cookies] };
  }

  resume(s: GibSessionState): void {
    this.token = s.token;
    this.cookies = new Map(s.cookies);
  }

  async logout(): Promise<void> {
    if (!this.token) return;
    const token = this.token;
    this.token = null;
    await this.postForm('/earsiv-services/assos-login', { assoscmd: 'logout', rtype: 'json', token });
  }

  /** The logged-in taxpayer: needed to tell invoices addressed to us from stray files. */
  async companyInfo(): Promise<{ taxId: string; name: string }> {
    const body = await this.dispatch('EARSIV_PORTAL_KULLANICI_BILGILERI_GETIR', 'RG_KULLANICI', {});
    const d = body?.data ?? {};
    const taxId = String(d.vknTckn ?? '');
    if (!/^\d{10,11}$/.test(taxId)) throw new GibError('GİB kullanıcı bilgisinde VKN/TCKN yok');
    return { taxId, name: String(d.unvan || [d.ad, d.soyad].filter(Boolean).join(' ')) };
  }

  listIssued(from: Date, to: Date): Promise<GibListRow[]> {
    return this.list('EARSIV_PORTAL_TASLAKLARI_GETIR', 'RG_BASITTASLAKLAR', {
      baslangic: gibDate(from), bitis: gibDate(to), hangiTip: '5000/30000', table: [],
    });
  }

  listReceived(from: Date, to: Date): Promise<GibListRow[]> {
    return this.list('EARSIV_PORTAL_ADIMA_KESILEN_BELGELERI_GETIR', 'RG_ALICI_TASLAKLAR', {
      baslangic: gibDate(from), bitis: gibDate(to), hourlySearchInterval: 'NONE',
    });
  }

  /** Documents a GİB integrator issued to this user ("Portal Harici Adıma Düzenlenen Belgeler"). */
  listReceivedExternal(from: Date, to: Date): Promise<GibListRow[]> {
    return this.list('EARSIV_PORTAL_ENTEGRATOR_ADIMA_DUZENLENENLER_SORGULA', 'RG_ALICI_ENTEGRATOR', {
      baslangic: gibDate(from), bitis: gibDate(to), saticiVknTckn: '', belgeTuru: '', faturaNo: '',
    });
  }

  /** Cancellation and objection requests sent to this user about invoices they issued. */
  listRequests(from: Date, to: Date): Promise<GibListRow[]> {
    return this.list('EARSIV_PORTAL_GELEN_IPTAL_ITIRAZ_TALEPLERINI_GETIR', 'RG_IPTALITIRAZTASLAKLAR', {
      baslangic: gibDate(from), bitis: gibDate(to),
    });
  }

  /** The portal's own form data for a document this user issued (lines and totals), signed or not. */
  async invoiceForm(ettn: string): Promise<Record<string, any>> {
    const d = (await this.dispatch('EARSIV_PORTAL_FATURA_GETIR', 'RG_BASITFATURA', { ettn }))?.data;
    if (!d || typeof d !== 'object') throw new GibError(`${ettn}: GİB fatura bilgisi boş döndü`);
    return d;
  }

  /** The portal's HTML view of a document. */
  async invoiceHtml(ettn: string, onayDurumu: string, pageName = 'RG_TASLAKLAR'): Promise<string> {
    const d = (await this.dispatch('EARSIV_PORTAL_FATURA_GOSTER', pageName, { ettn, onayDurumu }))?.data;
    if (typeof d !== 'string' || !d.trim()) throw new GibError(`${ettn}: GİB HTML görünümü boş döndü`);
    return d;
  }

  async download(row: GibListRow): Promise<GibDocument> {
    const q = new URLSearchParams({
      token: this.requireToken(), ettn: row.ettn, belgeTip: row.belgeTuru || 'FATURA',
      onayDurumu: row.onayDurumu, cmd: 'EARSIV_PORTAL_BELGE_INDIR',
    });
    const res = await this.request(`/earsiv-services/download?${q}`, { method: 'GET' });
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = (b: Uint8Array) => new TextDecoder('utf-8').decode(b);
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
      let body: unknown;
      try {
        body = JSON.parse(text(buf));
      } catch {
        // not JSON: fall through to the generic error
      }
      if (isSessionError(body)) throw new GibSessionError(`GİB oturumu düştü: ${messagesOf(body)}`);
      throw new GibError(`${row.belgeNumarasi} indirilemedi: ${text(buf.subarray(0, 200)) || 'boş cevap'}`);
    }
    const files = unzipSync(buf);
    const names = Object.keys(files);
    const pick = (ext: string) => {
      const name = names.find((n) => n.toLowerCase().endsWith(ext));
      return name === undefined ? undefined : text(files[name]);
    };
    const xml = pick('.xml');
    if (!xml) throw new GibError(`${row.belgeNumarasi}: ZIP içinde XML yok`);
    return { xml, html: pick('.html') ?? '' };
  }

  async dispatch(cmd: string, pageName: string, jp: unknown, opts: { retry?: boolean } = {}): Promise<any> {
    const body = await this.postForm('/earsiv-services/dispatch', {
      cmd, callid: `${Date.now().toString(16)}-${++this.callSeq}`, pageName, token: this.requireToken(), jp: JSON.stringify(jp),
    }, opts.retry === false ? 0 : this.retries);
    if (body?.error) {
      if (isSessionError(body)) throw new GibSessionError(`GİB oturumu düştü: ${messagesOf(body)}`);
      throw new GibError(`${cmd}: ${messagesOf(body)}`);
    }
    return body;
  }

  /** Write commands are never retried: a resent create would leave two drafts. */
  private write(cmd: string, pageName: string, jp: unknown): Promise<any> {
    return this.dispatch(cmd, pageName, jp, { retry: false });
  }

  async lookupRecipient(vknTckn: string): Promise<Recipient> {
    const d = (await this.dispatch('SICIL_VEYA_MERNISTEN_BILGILERI_GETIR', 'RG_BASITFATURA', { vknTcknn: vknTckn }))?.data ?? {};
    const t = (v: unknown) => String(v ?? '').trim();
    return { unvan: t(d.unvan), adi: t(d.adi), soyadi: t(d.soyadi), vergiDairesi: t(d.vergiDairesi) };
  }

  async createDraft(form: Record<string, unknown>): Promise<string> {
    const data = (await this.write('EARSIV_PORTAL_FATURA_OLUSTUR', 'RG_BASITFATURA', form))?.data;
    const msg = typeof data === 'string' ? data : JSON.stringify(data ?? '');
    if (!/başarıyla/i.test(msg)) throw new GibError(`GİB taslağı oluşturulamadı: ${msg}`);
    return msg;
  }

  async deleteDraft(row: GibListRow, reason: string): Promise<void> {
    await this.write('EARSIV_PORTAL_FATURA_SIL', 'RG_BASITTASLAKLAR', { silinecekler: [row], aciklama: reason });
  }

  /** Asks the buyer to accept cancelling a signed invoice this user issued. Never retried. */
  async cancelRequest(row: GibListRow, reason: string): Promise<string> {
    const d = (await this.write('EARSIV_PORTAL_IPTAL_TALEBI_OLUSTUR', 'RG_TASLAKLAR', {
      ettn: row.ettn, onayDurumu: row.onayDurumu, belgeTuru: row.belgeTuru || 'FATURA', talepAciklama: reason,
    }))?.data;
    return typeof d === 'string' ? d : JSON.stringify(d ?? '');
  }

  /** Objects to a document issued to this user, citing the notice sent to the seller. Never retried. */
  async objectionRequest(row: GibListRow, o: { method: ObjectionMethod; referenceId: string; referenceDate: Date; reason: string }): Promise<string> {
    const total = Number(row.toplamTutar);
    const d = (await this.write('EARSIV_PORTAL_ITIRAZ_TALEBI_OLUSTUR', 'RG_ALICI_TASLAKLAR', {
      ettn: row.ettn, faturaOid: String(row.faturaOid ?? ''), toplamTutar: Number.isFinite(total) ? total.toFixed(2) : String(row.toplamTutar ?? ''),
      saticiVknTckn: String(row.saticiVknTckn ?? ''), belgeNumarasi: row.belgeNumarasi, onayDurumu: row.onayDurumu,
      belgeTuru: row.belgeTuru || 'FATURA', itirazYontemi: o.method, referansBelgeId: o.referenceId,
      referansBelgeTarihi: gibDate(o.referenceDate), talepAciklama: o.reason,
    }))?.data;
    return typeof d === 'string' ? d : JSON.stringify(d ?? '');
  }

  async phoneNumber(): Promise<string> {
    const d = (await this.dispatch('EARSIV_PORTAL_TELEFONNO_SORGULA', 'RG_BASITTASLAKLAR', {}))?.data ?? {};
    if (d.errorMsg) throw new GibError(`Telefon sorgulanamadı: ${d.errorMsg}`);
    const tel = String(d.telefon ?? '');
    if (!tel) throw new GibError("GİB'de kayıtlı cep telefonu yok; SMS ile imza için vergi dairesinde telefonunuzu güncelleyin");
    return tel;
  }

  async sendSmsCode(phone: string): Promise<string> {
    const d = (await this.write('EARSIV_PORTAL_SMSSIFRE_GONDER', 'RG_SMSONAY', { CEPTEL: phone, KCEPTEL: false, TIP: '' }))?.data;
    if (!d?.oid) throw new GibError(`SMS gönderilemedi: ${JSON.stringify(d ?? '')}`);
    return String(d.oid);
  }

  async verifySmsCode(code: string, oid: string, rows: GibListRow[]): Promise<void> {
    const d = (await this.write('0lhozfib5410mp', 'RG_SMSONAY', { SIFRE: code, OID: oid, OPR: 1, DATA: rows }))?.data;
    if (d?.sonuc === undefined || d.sonuc === null || d.sonuc === '') throw new GibError('İmza sonucu GİB cevabından anlaşılamadı');
    if (String(d.sonuc) !== '1') throw new GibCodeError(`İmza başarısız: ${d.msg || 'GİB kodu kabul etmedi'}`);
  }

  private async list(cmd: string, pageName: string, jp: object): Promise<GibListRow[]> {
    const body = await this.dispatch(cmd, pageName, jp);
    const rows: any[] = Array.isArray(body?.data) ? body.data : [];
    const err = rows.find((r) => r && typeof r === 'object' && 'error' in r);
    if (err) throw new GibError(`${cmd}: ${err.error}`);
    return rows as GibListRow[];
  }

  private requireToken(): string {
    if (!this.token) throw new GibError('GİB oturumu açık değil');
    return this.token;
  }

  private async postForm(pathname: string, form: Record<string, string>, retries = this.retries): Promise<any> {
    const res = await this.request(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams(form).toString(),
    }, retries);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new GibError(`GİB beklenmeyen cevap (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
  }

  private async request(pathname: string, init: RequestInit, retries = this.retries): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const wait = attempt === 0 ? this.delayMs : this.delayMs * 4 * attempt;
      if (wait > 0) await sleep(wait);
      try {
        const headers = new Headers(init.headers);
        headers.set('User-Agent', USER_AGENT);
        headers.set('Referer', `${this.baseUrl}/index.jsp`);
        if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
        const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, headers });
        for (const c of res.headers.getSetCookie?.() ?? []) {
          const pair = c.split(';')[0];
          const i = pair.indexOf('=');
          if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
        }
        if (res.status >= 500) throw new GibError(`GİB HTTP ${res.status} (${pathname.split('?')[0]})`);
        if (!res.ok) throw new GibError(`GİB HTTP ${res.status} (${pathname.split('?')[0]})`);
        return res;
      } catch (e) {
        lastErr = e;
        const retryable = e instanceof TypeError || (e instanceof GibError && /HTTP 5\d\d/.test(e.message));
        if (!retryable) throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new GibError(String(lastErr));
  }
}
