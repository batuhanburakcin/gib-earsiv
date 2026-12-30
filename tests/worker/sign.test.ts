import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { setSessionSleep } from '../../src/worker/service';
import { FAILS_PER_IP, FAILS_TOTAL, PENDING_MS, SignDesk, signWindows, SMS_COOLDOWN_MS } from '../../src/worker/sign';
import { json } from '../helpers/fetch';
import { draftRow, memoryStore, sessionDrop, signPortal } from '../helpers/signPortal';

setSessionSleep(async () => undefined);
const VERIFY = '0lhozfib5410mp';
const LIST = 'EARSIV_PORTAL_TASLAKLARI_GETIR';

function setup(rows = [draftRow(1), draftRow(2)], o: Parameters<typeof signPortal>[1] = {}) {
  const p = signPortal(rows, o);
  const store = memoryStore();
  const make = () => new SignDesk(store, () => p.deps, () => 'uzun-parola');
  return { p, store, rows, desk: make(), make };
}
async function sent(s: ReturnType<typeof setup>, ettns = ['ettn-1']) {
  await s.desk.view();
  await s.desk.send(ettns);
  const v = await s.desk.view();
  assert.equal(v.kind, 'code');
}

test('taslaklar: yalnız imzasızlar, tutarıyla; portal oturumu kapanır', async () => {
  const s = setup([draftRow(1), draftRow(2, { onayDurumu: 'Onaylandı' }), draftRow(3, { onayDurumu: 'Silinmiş' })]);
  const v = await s.desk.view();
  assert.equal(v.kind, 'drafts');
  if (v.kind !== 'drafts') return;
  assert.deepEqual(v.drafts.map((d) => [d.ettn, d.odenecek, d.date]), [['ettn-1', 12000, '2026-12-30']]);
  assert.deepEqual(v.selected, ['ettn-1']);
  assert.equal(s.p.state.open, null);
  assert.equal(s.p.state.sms, 0);
});

test('birden çok taslakta yalnız bağlantıdaki seçili gelir', async () => {
  const s = setup();
  const a = await s.desk.view('ettn-2', '2026-12-30');
  assert.deepEqual(a.kind === 'drafts' && a.selected, ['ettn-2']);
  const b = await s.desk.view();
  assert.deepEqual(b.kind === 'drafts' && b.selected, []);
  const c = await s.desk.view('yok');
  assert.match((c.kind === 'drafts' && c.notice) || '', /arasında yok/);
});

test('liste aralığı: son 7 gün ve bağlantıdaki eski gün', () => {
  const now = new Date('2026-12-30T22:30:00Z'); // İstanbul'da 31 Aralık
  assert.deepEqual(signWindows(now), [['2026-12-25', '2026-12-31']]);
  assert.deepEqual(signWindows(now, '2026-12-26'), [['2026-12-25', '2026-12-31']]);
  assert.deepEqual(signWindows(now, '2026-12-01'), [['2026-12-25', '2026-12-31'], ['2026-12-01', '2026-12-01']]);
});

test('imza: SMS ve kod aynı GİB oturumunda, yalnız seçilen fatura, sonunda çıkış', async () => {
  const s = setup();
  await sent(s);
  assert.ok(s.p.state.open);
  assert.equal(await s.desk.verify('K7M 2P9'), true);
  assert.equal(s.p.state.verifies.length, 1);
  assert.deepEqual(s.p.state.verifies[0].DATA.map((d: any) => d.ettn), ['ettn-1']);
  const sms = s.p.calls.find((c) => c.form.get('cmd') === 'EARSIV_PORTAL_SMSSIFRE_GONDER')!;
  const ver = s.p.calls.find((c) => c.form.get('cmd') === VERIFY)!;
  assert.equal(sms.form.get('token'), ver.form.get('token'));
  assert.equal(sms.headers.get('Cookie'), ver.headers.get('Cookie'));
  assert.deepEqual((await s.desk.result())!.items.map((i) => [i.ettn, i.durum]), [['ettn-1', 'imzali']]);
  assert.equal(s.rows[1].onayDurumu, 'Onaylanmadı');
  assert.equal(s.p.state.open, null);
  assert.equal(s.store.alarm, null);
  assert.equal(s.store.data.has('pending'), false);
  await sent(s, ['ettn-2']); // sıradaki fatura beklemeden imzalanabilir
  assert.equal(s.p.state.sms, 2);
});

test('Durable Object yeniden başlasa da kod ekranı ve oturum sürer', async () => {
  const s = setup();
  await sent(s);
  const after = s.make();
  assert.equal((await after.view()).kind, 'code');
  assert.equal(await after.verify('K7M2P9'), true);
  assert.equal(s.p.state.logins, 2); // liste + imza; yeniden giriş yok
});

test('kod, GİB şifresi ve oturum jetonu sayfaya ve kalıcı kayda sızmaz', async () => {
  const s = setup();
  await sent(s);
  const v = JSON.stringify(await s.desk.view());
  assert.doesNotMatch(v, /T2|JSESSIONID|OID-|gizli|5051234567/);
  await s.desk.verify('K7M2P9');
  const kept = JSON.stringify([...s.store.data]);
  assert.doesNotMatch(kept, /K7M2P9|JSESSIONID|OID-|gizli/);
});

test('yanlış kod: sahibi yeniden yazar; 3 yanlışta oturum kapanır, imza yok', async () => {
  const s = setup();
  await sent(s);
  for (let i = 0; i < 2; i++) {
    assert.equal(await s.desk.verify('000000'), false);
    const v = await s.desk.view();
    assert.equal(v.kind, 'code');
    assert.match((v.kind === 'code' && v.notice) || '', /SMS şifresi hatalı/);
  }
  assert.equal(await s.desk.verify('000000'), false);
  assert.equal(s.p.state.open, null);
  const v = await s.desk.view();
  assert.equal(v.kind, 'drafts');
  assert.match((v.kind === 'drafts' && v.notice) || '', /hiçbir şey imzalanmadı/);
  assert.equal(s.p.state.verifies.length, 3);
});

test('biçimsiz kod GİB e gitmez', async () => {
  const s = setup();
  await sent(s);
  for (const k of ['', '12', '<script>', '12345678901']) assert.equal(await s.desk.verify(k), false);
  assert.equal(s.p.state.verifies.length, 0);
});

test('imza cevabı kaybolursa kod tekrar gönderilmez, faturanın durumu okunur', async () => {
  const s = setup(undefined, { intercept: (cmd) => {
    if (cmd !== VERIFY) return undefined;
    s.rows[0].onayDurumu = 'Onaylandı'; // GİB imzaladı ama cevap yolda kayboldu
    throw new TypeError('fetch failed');
  } });
  await sent(s);
  assert.equal(await s.desk.verify('K7M2P9'), true);
  assert.equal(s.p.state.verifies.length, 1);
  assert.equal((await s.desk.result())!.items[0].durum, 'imzali');
  assert.equal(s.p.state.open, null);
});

test('imza cevabı belirsiz ve fatura imzasızsa öyle denir', async () => {
  const s = setup(undefined, { intercept: (cmd) => (cmd === VERIFY ? json({ data: {} }) : undefined) });
  await sent(s);
  await s.desk.verify('K7M2P9');
  assert.equal(s.p.state.verifies.length, 1);
  const r = (await s.desk.result())!;
  assert.equal(r.items[0].durum, 'imzasiz');
  assert.match(r.note!, /anlaşılamadı/);
});

test('durum da okunamazsa bilinmiyor; GİB kabul ettiyse kabul', async () => {
  let down = false;
  const lost = setup(undefined, { intercept: (cmd) => {
    if (cmd === VERIFY) { down = true; return new Response('x', { status: 502 }); }
    return down && cmd === LIST ? new Response('x', { status: 502 }) : undefined;
  } });
  await sent(lost);
  await lost.desk.verify('K7M2P9');
  assert.equal((await lost.desk.result())!.items[0].durum, 'bilinmiyor');

  let done = false;
  const ok = setup(undefined, { intercept: (cmd) => {
    if (cmd === VERIFY) { done = true; return undefined; }
    return done && cmd === LIST ? new Response('x', { status: 502 }) : undefined;
  } });
  await sent(ok);
  await ok.desk.verify('K7M2P9');
  assert.equal((await ok.desk.result())!.items[0].durum, 'kabul');
});

test('oturum düşerse: yeniden giriş, taslak hâlâ imzasızsa kod bir kez daha', async () => {
  const s = setup(undefined, { intercept: (cmd, n) => (cmd === VERIFY && n === 1 ? sessionDrop() : undefined) });
  await sent(s);
  assert.equal(await s.desk.verify('K7M2P9'), true);
  assert.equal(s.p.state.verifies.length, 2);
  const cmds = s.p.calls.map((c) => c.form.get('cmd'));
  const first = cmds.indexOf(VERIFY);
  assert.ok(cmds.slice(first + 1, cmds.lastIndexOf(VERIFY)).includes(LIST));
  assert.equal((await s.desk.result())!.items[0].durum, 'imzali');
});

test('oturum düşer ama fatura imzalanmışsa kod tekrar gitmez; hep düşerse de iki kezden fazla gitmez', async () => {
  const a = setup(undefined, { intercept: (cmd) => {
    if (cmd !== VERIFY) return undefined;
    a.rows[0].onayDurumu = 'Onaylandı';
    return sessionDrop();
  } });
  await sent(a);
  await a.desk.verify('K7M2P9');
  assert.equal(a.p.state.verifies.length, 1);
  assert.equal((await a.desk.result())!.items[0].durum, 'imzali');

  const b = setup(undefined, { intercept: (cmd) => (cmd === VERIFY ? sessionDrop() : undefined) });
  await sent(b);
  await b.desk.verify('K7M2P9');
  assert.equal(b.p.state.verifies.length, 2);
  assert.equal((await b.desk.result())!.items[0].durum, 'imzasiz');
});

test('kod gönderilirken kesilirse sonraki açılış durumu okur, kodu göndermez', async () => {
  const s = setup();
  await sent(s);
  const p: any = s.store.data.get('pending');
  s.store.data.set('pending', { ...p, state: 'verifying' });
  s.rows[0].onayDurumu = 'Onaylandı';
  const again = s.make();
  assert.equal((await again.view()).kind, 'result');
  assert.equal((await again.result())!.items[0].durum, 'imzali');
  assert.equal(s.p.state.verifies.length, 0);
});

test('çift dokunuş: tek SMS, tek imza', async () => {
  const s = setup();
  await s.desk.view();
  await Promise.all([s.desk.send(['ettn-1']), s.desk.send(['ettn-1'])]);
  assert.equal(s.p.state.sms, 1);
  assert.deepEqual(await Promise.all([s.desk.verify('K7M2P9'), s.desk.verify('K7M2P9')]), [true, true]);
  assert.equal(s.p.state.verifies.length, 1);
});

test('SMS den önce taslak imzalanmış ya da silinmişse SMS gitmez', async () => {
  const s = setup();
  await s.desk.view();
  s.rows[0].onayDurumu = 'Silinmiş';
  await s.desk.send(['ettn-1']);
  assert.equal(s.p.state.sms, 0);
  assert.equal(s.p.state.open, null);
  const v = await s.desk.view();
  assert.match((v.kind === 'drafts' && v.notice) || '', /artık imza beklemiyor/);
});

test('telefon yoksa ya da SMS reddedilirse oturum kapanır, sebep görünür', async () => {
  const s = setup();
  s.p.setPhone('');
  await s.desk.view();
  await s.desk.send(['ettn-1']);
  const v = await s.desk.view();
  assert.match((v.kind === 'drafts' && v.notice) || '', /telefonu yok/);
  const r = setup(undefined, { intercept: (cmd) => (cmd === 'EARSIV_PORTAL_SMSSIFRE_GONDER' ? json({ data: { msg: 'limit' } }) : undefined) });
  await r.desk.view();
  await r.desk.send(['ettn-1']);
  assert.equal(r.p.state.sms, 1);
  assert.equal(r.p.state.open, null);
  assert.equal(r.store.data.has('pending'), false);
});

test('yeni kod: 1 dakika beklemeden gitmez; sonra eskisi kapanır, yenisi geçer', async () => {
  const s = setup();
  await sent(s);
  await s.desk.resend();
  assert.equal(s.p.state.sms, 1);
  s.p.state.now += SMS_COOLDOWN_MS;
  await s.desk.resend();
  assert.equal(s.p.state.sms, 2);
  assert.equal(await s.desk.verify('K7M2P9'), true);
  assert.equal(s.p.state.open, null);
});

test('süre dolunca ve vazgeçince portal oturumu geri verilir', async () => {
  const s = setup();
  await sent(s);
  assert.equal(s.store.alarm, s.p.state.now + PENDING_MS);
  s.p.state.now += PENDING_MS;
  await s.desk.expire();
  assert.equal(s.p.state.open, null);
  assert.equal(await s.desk.verify('K7M2P9'), false);
  assert.equal(s.p.state.verifies.length, 0);
  const c = setup();
  await sent(c);
  await c.desk.cancel();
  assert.equal(c.p.state.open, null);
  assert.equal(c.store.data.has('pending'), false);
});

test('portal başka yerde açıksa anlaşılır hata, SMS yok', async () => {
  const s = setup();
  s.p.state.open = 'BASKA';
  const v = await s.desk.view();
  assert.equal(v.kind, 'error');
  assert.match((v.kind === 'error' && v.message) || '', /birden fazla giriş/);
});

test('parola: adres başına ve toplamda sınırlı; doğru parola adresin sayacını sıfırlar', async () => {
  const s = setup();
  for (let i = 0; i < FAILS_PER_IP - 1; i++) assert.equal(await s.desk.tryPassphrase('a', 'yanlis'), 'wrong');
  assert.equal(await s.desk.tryPassphrase('a', 'uzun-parola'), 'ok');
  for (let i = 0; i < FAILS_PER_IP; i++) assert.equal(await s.desk.tryPassphrase('a', 'yanlis'), 'wrong');
  assert.equal(await s.desk.tryPassphrase('a', 'uzun-parola'), 'locked');
  assert.equal(await s.desk.tryPassphrase('b', 'uzun-parola'), 'ok');
  for (let i = FAILS_PER_IP; i < FAILS_TOTAL; i++) await s.desk.tryPassphrase(`ip${i}`, 'yanlis');
  assert.equal(await s.desk.tryPassphrase('yeni', 'uzun-parola'), 'locked');
});

test('web oturumu: çerezin yalnız özeti saklanır, çıkışta geçersiz', async () => {
  const s = setup();
  const w = await s.desk.startWebSession();
  assert.equal(await s.desk.webSession(w.id), w.csrf);
  assert.equal(await s.desk.webSession('baska'), null);
  assert.equal(JSON.stringify([...s.store.data]).includes(w.id), false);
  await s.desk.endWebSession(w.id);
  assert.equal(await s.desk.webSession(w.id), null);
});
