import { GibClient, GibListRow } from '../../src/gib/client';
import { Deps } from '../../src/worker/service';
import { SignStore } from '../../src/worker/sign';
import { Call, fakeFetch, json } from './fetch';

export const sessionDrop = () => json({ error: '1', messages: [{ type: '4', text: 'Oturum geçersiz (clientIP)' }] });

/** A GİB portal that allows one session at a time and signs drafts with an SMS code. */
export function signPortal(rows: GibListRow[], o: {
  code?: string;
  /** answers one command before the portal does; return undefined to let it through */
  intercept?: (cmd: string, n: number) => Response | undefined;
} = {}) {
  const code = o.code ?? 'K7M2P9';
  const state = { open: null as string | null, logins: 0, logouts: 0, sms: 0, verifies: [] as any[], now: Date.parse('2026-12-30T09:00:00Z') };
  const seen: Record<string, number> = {};
  let phone = '5051234567';
  const f = fakeFetch((c: Call) => {
    if (c.url.pathname.endsWith('/assos-login')) {
      if (c.form.get('assoscmd') === 'logout') {
        state.logouts++;
        if (c.form.get('token') === state.open) state.open = null;
        return json({ data: 'ok' });
      }
      if (state.open) return json({ error: '1', messages: [{ type: '1', text: 'Sisteme aynı anda birden fazla giriş yapamazsınız' }] });
      state.open = `T${++state.logins}`;
      return json({ token: state.open }, { headers: { 'Set-Cookie': `JSESSIONID=c${state.logins}; Path=/` } });
    }
    const cmd = c.form.get('cmd') ?? '';
    const jp = JSON.parse(c.form.get('jp') ?? '{}');
    seen[cmd] = (seen[cmd] ?? 0) + 1;
    if (cmd === '0lhozfib5410mp') state.verifies.push(jp);
    if (cmd === 'EARSIV_PORTAL_SMSSIFRE_GONDER') state.sms++;
    const special = o.intercept?.(cmd, seen[cmd]);
    if (special) return special;
    if (c.form.get('token') !== state.open) return sessionDrop();
    switch (cmd) {
      case 'EARSIV_PORTAL_TASLAKLARI_GETIR': return json({ data: rows.map((r) => ({ ...r })) });
      case 'EARSIV_PORTAL_FATURA_GETIR': return json({ data: {
        faturaUuid: jp.ettn, aliciUnvan: 'ÖRNEK', odenecekTutar: '12000.00', hesaplanankdv: '2000.00',
        malHizmetTable: [{ malHizmet: 'Pano <bakımı>', miktar: '1' }],
      } });
      case 'EARSIV_PORTAL_TELEFONNO_SORGULA': return json({ data: { telefon: phone } });
      case 'EARSIV_PORTAL_SMSSIFRE_GONDER': return json({ data: { oid: `OID-${state.sms}` } });
      case '0lhozfib5410mp':
        if (jp.SIFRE !== code || jp.OID !== `OID-${state.sms}`) return json({ data: { sonuc: '0', msg: 'SMS şifresi hatalı' } });
        for (const r of rows) if (jp.DATA.some((d: any) => d.ettn === r.ettn)) r.onayDurumu = 'Onaylandı';
        return json({ data: { sonuc: '1', msg: 'İşlem başarılı' } });
      default: return json({ error: '1', messages: [{ type: '1', text: `beklenmeyen ${cmd}` }] });
    }
  });
  const deps: Deps = {
    newClient: () => new GibClient({ fetchImpl: f.fetch, delayMs: 0, retries: 0 }),
    userid: 'u', password: 'gizli', now: () => new Date(state.now),
  };
  return { ...f, state, deps, setPhone: (t: string) => { phone = t; } };
}

export function memoryStore(): SignStore & { data: Map<string, unknown>; alarm: number | null } {
  const data = new Map<string, unknown>();
  return {
    data, alarm: null,
    async get<T>(k: string) { return structuredClone(data.get(k)) as T | undefined; },
    async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { return data.delete(k); },
    async setAlarm(at) { this.alarm = at; },
    async deleteAlarm() { this.alarm = null; },
  };
}

export const draftRow = (n: number, extra: Partial<GibListRow> = {}): GibListRow => ({
  ettn: `ettn-${n}`, belgeNumarasi: `GIB20260000009${10 + n}`, belgeTarihi: '30-12-2026', belgeTuru: 'FATURA',
  onayDurumu: 'Onaylanmadı', aliciVknTckn: '1234567890', aliciUnvanAdSoyad: `ALICI ${n} LTD`, ...extra,
});
