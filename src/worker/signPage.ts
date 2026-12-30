/** The owner's signing page (/imza): plain forms that work without scripts, sized for a phone. */
import { MIN_PASSPHRASE } from './link';
import type { DraftView, ItemStatus, SignApi, SignResult } from './sign';
import { WEB_SESSION_MS } from './sign';

export interface SignPageDeps {
  desk: SignApi;
  ip: string;
  pdfLink(ettn: string, date: string): Promise<string | undefined>;
  /** slows guessing; shortened in tests */
  wrongDelayMs?: number;
}

export const COOKIE = '__Host-imza';
export const isSignPath = (p: string) => p === '/imza' || p.startsWith('/imza/');

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const money = (v: number | undefined) => (v === undefined
  ? undefined
  : `${v.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`);

const CSS = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--text:#16181d;--muted:#5c6370;--line:#d9dce2;--accent:#0b5cad;--on:#fff;--ok:#0a7a3d;--warn:#9a5b00;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#111317;--card:#1b1e24;--text:#f0f1f4;--muted:#a3a9b5;--line:#343943;--accent:#7db8f5;--on:#0b1a2b;--ok:#5fd08f;--warn:#f0b354;--bad:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.45 system-ui,-apple-system,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:30rem;margin:0 auto;padding:1.25rem 1rem calc(2rem + env(safe-area-inset-bottom))}
h1{font-size:1.4rem;line-height:1.25;margin:.25rem 0 1rem}
p{margin:.6rem 0}.muted{color:var(--muted);font-size:.93rem}
.card{display:flex;gap:.8rem;align-items:flex-start;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:.9rem 1rem;margin:.6rem 0}
.card>div{flex:1;min-width:0;overflow-wrap:anywhere}label.card{cursor:pointer}
.card input{width:1.5rem;height:1.5rem;margin:.1rem 0 0;accent-color:var(--accent);flex:none}
.who{font-weight:600}.sum{font-size:1.2rem;font-weight:700;font-variant-numeric:tabular-nums;margin:.15rem 0}
.notice{border-left:4px solid var(--warn);background:var(--card);padding:.7rem .9rem;border-radius:0 10px 10px 0}
.ok{color:var(--ok);font-weight:600}.bad{color:var(--bad);font-weight:600}.warn{color:var(--warn);font-weight:600}
input.f{display:block;width:100%;font-size:1.15rem;padding:.8rem;border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--text);margin:.35rem 0 .9rem}
input.code{font-size:1.7rem;letter-spacing:.25em;text-align:center;font-variant-numeric:tabular-nums}
button,a.btn{display:block;width:100%;min-height:3.1rem;padding:.75rem 1rem;font-family:inherit;font-size:1.08rem;font-weight:600;line-height:1.3;border:1px solid var(--accent);border-radius:12px;background:var(--accent);color:var(--on);text-align:center;text-decoration:none;margin:.6rem 0;cursor:pointer}
button.plain,a.plain{background:transparent;color:var(--accent)}button.link{border:0;background:transparent;color:var(--muted);font-weight:400}
button:disabled{opacity:.55}:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.hide{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}`;

/** Only disables the buttons after a tap and says what is going on; the page works without it. */
const JS = `document.addEventListener('submit',function(e){var b=e.submitter;setTimeout(function(){document.querySelectorAll('button').forEach(function(x){x.disabled=true});if(b&&b.dataset.busy)b.textContent=b.dataset.busy},0)});
addEventListener('pageshow',function(e){if(e.persisted)location.reload()});`;

function respond(title: string, body: string, status = 200, headers = new Headers()): Response {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  headers.set('Content-Type', 'text/html; charset=utf-8');
  secure(headers);
  headers.set('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head><body><main>${body}</main><script nonce="${nonce}">${JS}</script></body></html>`, { status, headers });
}

function secure(h: Headers): void {
  h.set('Cache-Control', 'no-store');
  // same-origin, not no-referrer: the latter turns the Origin header of our own forms into "null"
  h.set('Referrer-Policy', 'same-origin');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Robots-Tag', 'noindex, nofollow');
  h.set('Strict-Transport-Security', 'max-age=31536000');
}

function redirect(to: string, cookie?: string): Response {
  const h = new Headers({ Location: to });
  secure(h);
  if (cookie) h.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers: h });
}

const setCookie = (v: string, maxAge: number) => `${COOKIE}=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

function readCookie(req: Request): string {
  for (const c of (req.headers.get('Cookie') ?? '').split(';')) {
    const i = c.indexOf('=');
    if (i > 0 && c.slice(0, i).trim() === COOKIE) return c.slice(i + 1).trim();
  }
  return '';
}

/** The linked draft, taken from the address or the sign-in form; anything unexpected is ignored. */
function target(get: (k: string) => string | null): { ettn?: string; d?: string } {
  const ettn = get('ettn') ?? '';
  const d = get('d') ?? '';
  if (!/^[A-Za-z0-9-]{1,64}$/.test(ettn)) return {};
  return { ettn, d: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d) ? d : undefined };
}

function pageUrl(t: { ettn?: string; d?: string }): string {
  const q = new URLSearchParams();
  if (t.ettn) q.set('ettn', t.ettn);
  if (t.d) q.set('d', t.d);
  return q.size ? `/imza?${q}` : '/imza';
}

const notice = (t?: string) => (t ? `<p class="notice" role="status">${esc(t)}</p>` : '');

function invoice(d: DraftView, extra = ''): string {
  const lines = d.satirlar.length > 3 ? [...d.satirlar.slice(0, 3), `ve ${d.satirlar.length - 3} satır daha`] : d.satirlar;
  return `<div><div class="who">${esc(d.alici || 'Alıcı adı okunamadı')}</div>
<div class="sum">${money(d.odenecek) ?? '<span class="warn">Tutar okunamadı</span>'}</div>
<div class="muted">${esc(d.belgeNumarasi)} · ${esc(d.tarih)}${d.kdv !== undefined ? ` · KDV ${money(d.kdv)}` : ''}</div>
${lines.length ? `<div class="muted">${lines.map(esc).join('<br>')}</div>` : ''}${extra}</div>`;
}

const csrfField = (csrf: string) => `<input type="hidden" name="csrf" value="${csrf}">`;
const post = (action: string, csrf: string, label: string, cls: string, busy = '') => `<form method="post" action="/imza/${action}">${csrfField(csrf)}<button class="${cls}"${busy ? ` data-busy="${busy}"` : ''}>${label}</button></form>`;

function loginPage(t: { ettn?: string; d?: string }, error = '', status = 200): Response {
  return respond('Fatura imzala', `<h1>Fatura imzala</h1>${notice(error)}
<form method="post" action="/imza/giris">
${t.ettn ? `<input type="hidden" name="ettn" value="${esc(t.ettn)}">` : ''}${t.d ? `<input type="hidden" name="d" value="${esc(t.d)}">` : ''}
<input class="hide" type="text" name="username" value="fermion" autocomplete="username" tabindex="-1" aria-hidden="true" readonly>
<label for="p">Sahip parolası</label>
<input class="f" id="p" type="password" name="passphrase" autocomplete="current-password" required autofocus>
<button data-busy="Taslaklar okunuyor…">Devam</button></form>
<p class="muted">Claude'u bağlarken yazdığınız parola.</p>`, status);
}

function draftsPage(csrf: string, drafts: DraftView[], selected: string[], note?: string): Response {
  if (drafts.length === 0) {
    return respond('Fatura imzala', `<h1>İmza bekleyen fatura yok</h1>${notice(note)}
<p>Son 7 günün taslaklarına baktım.</p><a class="btn plain" href="/imza">Yenile</a>${post('cikis', csrf, 'Çıkış', 'link')}`);
  }
  return respond('Fatura imzala', `<h1>İmza bekleyen ${drafts.length === 1 ? 'fatura' : `${drafts.length} fatura`}</h1>${notice(note)}
<form method="post" action="/imza/gonder">${csrfField(csrf)}
${drafts.map((d) => `<label class="card"><input type="checkbox" name="ettn" value="${esc(d.ettn)}"${selected.includes(d.ettn) ? ' checked' : ''}>${invoice(d)}</label>`).join('')}
<button data-busy="SMS isteniyor…">SMS gönder</button></form>
<p class="muted">Kod, GİB'de kayıtlı telefonunuza gelir. Kodu yazana kadar hiçbir şey imzalanmaz.</p>
${post('cikis', csrf, 'Çıkış', 'link')}`);
}

function codePage(csrf: string, drafts: DraftView[], phone: string, expiresAt: number, note?: string): Response {
  const until = new Date(expiresAt).toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' });
  const total = drafts.length > 1 && drafts.every((d) => d.odenecek !== undefined)
    ? `<p>${drafts.length} fatura, toplam <strong>${money(drafts.reduce((a, d) => a + d.odenecek!, 0))}</strong></p>` : '';
  return respond('SMS kodunu yaz', `<h1>SMS kodunu yazın</h1>${notice(note)}
${drafts.map((d) => `<div class="card">${invoice(d)}</div>`).join('')}${total}
<form method="post" action="/imza/onayla">${csrfField(csrf)}
<label for="k">${esc(phone)} numarasına gelen kod</label>
<input class="f code" id="k" type="text" name="kod" autocomplete="one-time-code" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="14" required autofocus>
<button data-busy="İmzalanıyor, sayfayı kapatmayın…">${drafts.length > 1 ? 'Faturaları' : 'Faturayı'} imzala</button></form>
<p class="muted">İmzaladığınız fatura resmen kesilir ve silinemez. Kod ekranı saat ${until} olana kadar açık.</p>
${post('yeni-kod', csrf, 'Yeni kod gönder', 'plain', 'SMS isteniyor…')}${post('vazgec', csrf, 'Vazgeç', 'link')}`);
}

const STATUS: Record<ItemStatus, string> = {
  imzali: '<div class="ok">✓ İmzalandı</div>',
  kabul: '<div class="ok">✓ GİB kodu kabul etti</div><div class="muted">Listede henüz imzalı görünmüyor, birazdan güncellenir.</div>',
  imzasiz: '<div class="bad">İmzalanmamış görünüyor</div>',
  bilinmiyor: '<div class="warn">Durumu okunamadı</div>',
};

async function resultPage(csrf: string, r: SignResult, deps: SignPageDeps): Promise<Response> {
  const good = r.items.every((i) => i.durum === 'imzali' || i.durum === 'kabul');
  const cards = await Promise.all(r.items.map(async (i) => {
    const link = i.durum === 'imzali' && i.date ? await deps.pdfLink(i.ettn, i.date) : undefined;
    return `<div class="card">${invoice(i, `${STATUS[i.durum]}${link ? `<a class="btn plain" href="${esc(link)}">PDF'i aç</a>` : ''}`)}</div>`;
  }));
  return respond(good ? 'İmzalandı' : 'İmza sonucu', `<h1>${good ? (r.items.length > 1 ? 'Faturalar imzalandı' : 'Fatura imzalandı') : 'İmza sonucu net değil'}</h1>
${good ? '' : notice(`GİB'den net bir cevap gelmedi${r.note ? ` (${r.note})` : ''}. Yeniden imzalamadan önce birkaç dakika bekleyip listeyi yenileyin.`)}
${cards.join('')}
${good ? "<p>Claude'a “imzaladım” yazın; PDF'i ve kaydı tamamlasın.</p>" : ''}
<a class="btn plain" href="/imza">${good ? 'Diğer taslaklar' : 'Listeyi yenile'}</a>${post('cikis', csrf, 'Çıkış', 'link')}`);
}

export async function signPage(req: Request, deps: SignPageDeps): Promise<Response> {
  const url = new URL(req.url);
  const { desk } = deps;
  const id = readCookie(req);

  if (req.method === 'GET') {
    const t = target((k) => url.searchParams.get(k));
    const csrf = await desk.webSession(id);
    if (!csrf) return loginPage(t);
    if (url.pathname === '/imza/sonuc') {
      const r = await desk.result();
      return r ? resultPage(csrf, r, deps) : redirect('/imza');
    }
    if (url.pathname !== '/imza') return redirect('/imza');
    const v = await desk.view(t.ettn, t.d);
    if (v.kind === 'result') return redirect('/imza/sonuc');
    if (v.kind === 'code') return codePage(csrf, v.drafts, v.phone, v.expiresAt, v.notice);
    if (v.kind === 'drafts') return draftsPage(csrf, v.drafts, v.selected, v.notice);
    return respond('GİB okunamadı', `<h1>GİB okunamadı</h1>${notice(v.message)}<a class="btn" href="${esc(pageUrl(t))}">Tekrar dene</a>${post('cikis', csrf, 'Çıkış', 'link')}`, 502);
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  // a form on another site can neither pass this check nor know the token below
  if (req.headers.get('Origin') !== url.origin) return respond('İstek reddedildi', '<h1>İstek reddedildi</h1><a class="btn" href="/imza">İmza sayfasını aç</a>', 403);
  const form = await req.formData();
  const field = (k: string) => { const v = form.get(k); return typeof v === 'string' ? v : null; };

  if (url.pathname === '/imza/giris') {
    const t = target(field);
    const check = await desk.tryPassphrase(deps.ip, field('passphrase') ?? '');
    if (check === 'ok') {
      const s = await desk.startWebSession();
      return redirect(pageUrl(t), setCookie(s.id, WEB_SESSION_MS / 1000));
    }
    if (check === 'locked') return loginPage(t, 'Çok fazla yanlış deneme. 15 dakika sonra tekrar deneyin.', 429);
    if (check === 'wrong') {
      await new Promise((r) => setTimeout(r, deps.wrongDelayMs ?? 1500));
      return loginPage(t, 'Parola yanlış.', 403);
    }
    return loginPage(t, `Kurulum eksik: Cloudflare'deki OWNER_PASSPHRASE ${check === 'not_set' ? 'tanımlı değil' : `en az ${MIN_PASSPHRASE} karakter olmalı`}.`, 500);
  }

  const csrf = await desk.webSession(id);
  if (!csrf) return loginPage({}, 'Oturum süresi doldu, yeniden girin.', 401);
  if (field('csrf') !== csrf) return redirect('/imza');
  switch (url.pathname) {
    case '/imza/gonder':
      await desk.send(form.getAll('ettn').filter((v): v is string => typeof v === 'string'));
      return redirect('/imza');
    case '/imza/onayla':
      return redirect((await desk.verify(field('kod') ?? '')) ? '/imza/sonuc' : '/imza');
    case '/imza/yeni-kod':
      await desk.resend();
      return redirect('/imza');
    case '/imza/vazgec':
      await desk.cancel();
      return redirect('/imza');
    case '/imza/cikis':
      await desk.cancel();
      await desk.endWebSession(id);
      return redirect('/imza', setCookie('', 0));
    default:
      return new Response('Not found', { status: 404 });
  }
}
