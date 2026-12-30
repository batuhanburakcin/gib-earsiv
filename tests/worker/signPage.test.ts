import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { rowDate, signPageUrl } from '../../src/worker/link';
import { setSessionSleep } from '../../src/worker/service';
import { SignDesk } from '../../src/worker/sign';
import { COOKIE, isSignPath, signPage } from '../../src/worker/signPage';
import { draftRow, memoryStore, signPortal } from '../helpers/signPortal';

setSessionSleep(async () => undefined);
const BASE = 'https://fatura.example';

function site(rows = [draftRow(1, { aliciUnvanAdSoyad: 'A <b>& B' })]) {
  const p = signPortal(rows);
  const desk = new SignDesk(memoryStore(), () => p.deps, () => 'uzun-parola');
  let cookie = '';
  const go = (path: string, form?: Record<string, string>, headers: Record<string, string> = {}) => signPage(new Request(BASE + path, form
    ? { method: 'POST', body: new URLSearchParams(form), headers: { Origin: BASE, Cookie: cookie, ...headers } }
    : { headers: { Cookie: cookie, ...headers } }), {
    desk, ip: '1.2.3.4', wrongDelayMs: 0, pdfLink: async (e, d) => `${BASE}/pdf/${e}?d=${d}`,
  });
  const login = async (extra: Record<string, string> = {}) => {
    const r = await go('/imza/giris', { passphrase: 'uzun-parola', ...extra });
    cookie = (r.headers.get('Set-Cookie') ?? '').split(';')[0];
    return r;
  };
  return { p, desk, go, login };
}
const csrfOf = (h: string) => /name="csrf" value="([0-9a-f]+)"/.exec(h)![1];

test('girişsiz sayfa yalnız parola sorar, GİB e bağlanmaz', async () => {
  const s = site();
  for (const path of ['/imza', '/imza?ettn=ettn-1&d=2026-12-30', '/imza/sonuc']) {
    const h = await (await s.go(path)).text();
    assert.match(h, /Sahip parolası/);
    assert.doesNotMatch(h, /12\.000|ALICI/);
  }
  assert.equal(s.p.calls.length, 0);
});

test('uçtan uca: parola, seçim, SMS, kod, sonuç ve PDF', async () => {
  const s = site();
  const r = await s.login({ ettn: 'ettn-1', d: '2026-12-30' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('Location'), '/imza?ettn=ettn-1&d=2026-12-30');
  assert.match(r.headers.get('Set-Cookie')!, new RegExp(`^${COOKIE}=[0-9a-f]{64}; Path=/; Max-Age=1800; HttpOnly; Secure; SameSite=Lax$`));
  const list = await s.go('/imza?ettn=ettn-1&d=2026-12-30');
  const h = await list.text();
  assert.match(h, /12\.000,00 TL/);
  assert.match(h, /value="ettn-1" checked/);
  assert.doesNotMatch(h, /<b>&|<bakımı>/); // GİB'den gelen metin kaçışlı
  assert.match(list.headers.get('Content-Security-Policy')!, /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(list.headers.get('Cache-Control'), 'no-store');
  const csrf = csrfOf(h);
  assert.equal((await s.go('/imza/gonder', { csrf, ettn: 'ettn-1' })).headers.get('Location'), '/imza');
  const code = await (await s.go('/imza')).text();
  assert.match(code, /autocomplete="one-time-code"/);
  assert.match(code, /•• 67/);
  assert.doesNotMatch(code, /5051234567/);
  const done = await s.go('/imza/onayla', { csrf, kod: 'K7M2P9' });
  assert.equal(done.headers.get('Location'), '/imza/sonuc');
  for (let i = 0; i < 2; i++) { // yenileme sonucu bozmaz, yeniden imzalamaz
    const res = await (await s.go('/imza/sonuc')).text();
    assert.match(res, /Fatura imzalandı/);
    assert.match(res, /\/pdf\/ettn-1\?d=2026-12-30/);
  }
  assert.equal(s.p.state.verifies.length, 1);
});

test('başka siteden, jetonsuz ya da girişsiz form hiçbir şey yapmaz', async () => {
  const s = site();
  await s.login();
  const csrf = csrfOf(await (await s.go('/imza')).text());
  assert.equal((await s.go('/imza/gonder', { csrf, ettn: 'ettn-1' }, { Origin: 'https://kotu.example' })).status, 403);
  assert.equal((await s.go('/imza/gonder', { csrf, ettn: 'ettn-1' }, { Origin: 'null' })).status, 403);
  await s.go('/imza/gonder', { ettn: 'ettn-1' });
  await s.go('/imza/gonder', { csrf: '0'.repeat(64), ettn: 'ettn-1' });
  assert.equal((await s.go('/imza/gonder', { csrf, ettn: 'ettn-1' }, { Cookie: '' })).status, 401);
  assert.equal((await s.go('/imza/onayla', { csrf, kod: 'K7M2P9' }, { Cookie: '' })).status, 401);
  assert.equal(s.p.state.sms, 0);
  assert.equal(s.p.state.verifies.length, 0);
});

test('yanlış parola 403, sonra 429; çerez verilmez', async () => {
  const s = site();
  for (let i = 0; i < 5; i++) {
    const r = await s.go('/imza/giris', { passphrase: 'yanlis' });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('Set-Cookie'), null);
  }
  assert.equal((await s.go('/imza/giris', { passphrase: 'uzun-parola' })).status, 429);
});

test('bağlantıdaki tuhaf değerler yok sayılır; yönlendirme hep bu sayfada kalır', async () => {
  const s = site();
  const r = await s.login({ ettn: '"><script>', d: '//kotu.example' });
  assert.equal(r.headers.get('Location'), '/imza');
  assert.doesNotMatch(await (await s.go('/imza?ettn=%22%3E%3Cscript%3E')).text(), /"><script>/);
});

test('çıkış yarım imzayı ve çerezi bırakır', async () => {
  const s = site();
  await s.login();
  const csrf = csrfOf(await (await s.go('/imza')).text());
  await s.go('/imza/gonder', { csrf, ettn: 'ettn-1' });
  assert.ok(s.p.state.open);
  const r = await s.go('/imza/cikis', { csrf });
  assert.match(r.headers.get('Set-Cookie')!, /Max-Age=0/);
  assert.equal(s.p.state.open, null);
  assert.match(await (await s.go('/imza')).text(), /Sahip parolası/);
});

test('imza adresi ve tarih çevirisi', () => {
  assert.equal(signPageUrl(BASE, 'e-1', '2026-12-30'), `${BASE}/imza?ettn=e-1&d=2026-12-30`);
  assert.equal(signPageUrl(BASE), `${BASE}/imza`);
  assert.equal(rowDate('30-12-2026'), '2026-12-30');
  assert.equal(rowDate('30/12/2026 10:00'), '2026-12-30');
  assert.equal(rowDate(''), undefined);
  assert.ok(isSignPath('/imza/gonder') && !isSignPath('/imzala'));
});
