import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { GibClient, GibError, GibSessionError } from '../../src/gib/client';
import { fakeFetch, json } from '../helpers/fetch';

const login = () => json({ token: 'TOK123', redirectUrl: 'index.jsp' });
const row = { ettn: 'e-1', belgeNumarasi: 'GIB2026000000999', belgeTarihi: '02-09-2026', belgeTuru: 'FATURA', onayDurumu: 'Onaylandı', aliciVknTckn: '1234567890', aliciUnvanAdSoyad: 'ÖRNEK ALICI' };

test('login, listIssued ve logout doğru alanları gönderir', async () => {
  const { fetch, calls } = fakeFetch((c, n) => (n === 0 ? login() : c.url.pathname.endsWith('dispatch') ? json({ data: [row] }) : json({ data: { redirectUrl: 'login.html' } })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('12345678', 'secret');
  const rows = await gib.listIssued(new Date(2026, 8, 1), new Date(2026, 8, 7));
  await gib.logout();
  assert.deepEqual(rows, [row]);
  assert.equal(calls[0].form.get('assoscmd'), 'anologin');
  assert.equal(calls[0].form.get('sifre2'), 'secret');
  const d = calls[1].form;
  assert.equal(d.get('cmd'), 'EARSIV_PORTAL_TASLAKLARI_GETIR');
  assert.equal(d.get('pageName'), 'RG_BASITTASLAKLAR');
  assert.equal(d.get('token'), 'TOK123');
  assert.deepEqual(JSON.parse(d.get('jp')!), { baslangic: '01/09/2026', bitis: '07/09/2026', hangiTip: '5000/30000', table: [] });
  assert.equal(calls[2].form.get('assoscmd'), 'logout');
  assert.equal(calls[2].form.get('token'), 'TOK123');
});

test('listReceived hourlySearchInterval=NONE gönderir', async () => {
  const { fetch, calls } = fakeFetch((c, n) => (n === 0 ? login() : json({ data: [] })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await gib.listReceived(new Date(2026, 8, 1), new Date(2026, 8, 7));
  assert.equal(calls[1].form.get('cmd'), 'EARSIV_PORTAL_ADIMA_KESILEN_BELGELERI_GETIR');
  assert.equal(JSON.parse(calls[1].form.get('jp')!).hourlySearchInterval, 'NONE');
});

test('liste satırındaki hata (7 gün sınırı) GibError olur', async () => {
  const { fetch } = fakeFetch((c, n) => (n === 0 ? login() : json({ data: [{ error: 'Seçilen tarih aralığı 7 günden fazla olamaz!' }] })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await assert.rejects(gib.listIssued(new Date(2026, 0, 1), new Date(2026, 1, 1)), (e: Error) => e instanceof GibError && /7 günden/.test(e.message));
});

test('oturum hatası (type 4) GibSessionError olur', async () => {
  const { fetch } = fakeFetch((c, n) => (n === 0 ? login() : json({ error: '1', messages: [{ type: 4, text: 'Oturum zaman aşımı' }] })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await assert.rejects(gib.listIssued(new Date(), new Date()), GibSessionError);
});

test('başarısız giriş şifreyi mesajda göstermez', async () => {
  const { fetch } = fakeFetch(() => json({ error: '1', messages: [{ type: 1, text: 'Kullanıcı adı veya şifre hatalı' }] }));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await assert.rejects(gib.login('u', 'secret-pass'), (e: Error) => /hatalı/.test(e.message) && !e.message.includes('secret-pass'));
});

test('download ZIP içinden XML ve HTML döndürür', async () => {
  const zip = new AdmZip();
  zip.addFile('e-1_f.xml', Buffer.from('<Invoice/>'));
  zip.addFile('e-1_f.html', Buffer.from('<html>GİB</html>'));
  const { fetch, calls } = fakeFetch((c, n) => (n === 0 ? login() : new Response(zip.toBuffer(), { headers: { 'Content-Type': 'application/json' } })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  const doc = await gib.download(row);
  assert.equal(doc.xml, '<Invoice/>');
  assert.equal(doc.html, '<html>GİB</html>');
  assert.equal(calls[1].url.searchParams.get('cmd'), 'EARSIV_PORTAL_BELGE_INDIR');
  assert.equal(calls[1].url.searchParams.get('onayDurumu'), 'Onaylandı');
});

test("download ZIP olmayan cevapta GibError verir, token'ı sızdırmaz", async () => {
  const { fetch } = fakeFetch((c, n) => (n === 0 ? login() : new Response('')));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await assert.rejects(gib.download(row), (e: Error) => e instanceof GibError && !e.message.includes('TOK123'));
});

test('ağ hatası tekrar denenir', async () => {
  const { fetch, calls } = fakeFetch((c, n) => {
    if (n === 0) return login();
    if (n === 1) throw new TypeError('fetch failed');
    return json({ data: [] });
  });
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  assert.deepEqual(await gib.listIssued(new Date(), new Date()), []);
  assert.equal(calls.length, 3);
});

test('girişsiz logout bir şey yapmaz', async () => {
  const { fetch, calls } = fakeFetch(() => json({}));
  await new GibClient({ fetchImpl: fetch, delayMs: 0 }).logout();
  assert.equal(calls.length, 0);
});

test('indirmede oturum düşmüşse (ZIP yerine oturum hatası) GibSessionError verir', async () => {
  const { fetch } = fakeFetch((c, n) => (n === 0 ? login() : json({ error: '1', messages: [{ type: 4, text: 'Oturum zaman aşımı' }] })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await assert.rejects(gib.download(row), GibSessionError);
});

test('companyInfo GİB kullanıcı bilgisinden şirket VKN ve ünvanını verir', async () => {
  const { fetch, calls } = fakeFetch((c, n) => (n === 0 ? login() : json({ data: { vknTckn: '1111111111', unvan: 'ÖRNEK ŞİRKET LTD', ad: '', soyad: '' } })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  assert.deepEqual(await gib.companyInfo(), { taxId: '1111111111', name: 'ÖRNEK ŞİRKET LTD' });
  assert.equal(calls[1].form.get('cmd'), 'EARSIV_PORTAL_KULLANICI_BILGILERI_GETIR');
});

test('companyInfo VKN yoksa hata verir', async () => {
  const { fetch } = fakeFetch((c, n) => (n === 0 ? login() : json({ data: {} })));
  const gib = new GibClient({ fetchImpl: fetch, delayMs: 0 });
  await gib.login('u', 'p');
  await assert.rejects(gib.companyInfo(), /VKN/);
});

const loggedIn = async (handler: (c: import('../helpers/fetch').Call, n: number) => Response | Promise<Response>) => {
  const f = fakeFetch((c, n) => (n === 0 ? login() : handler(c, n)));
  const gib = new GibClient({ fetchImpl: f.fetch, delayMs: 0 });
  await gib.login('u', 'p');
  return { gib, calls: f.calls };
};
const jpOf = (c: import('../helpers/fetch').Call) => JSON.parse(c.form.get('jp')!);

test('lookupRecipient VKN/TCKN ile ünvan, ad, soyad, vergi dairesi getirir', async () => {
  const { gib, calls } = await loggedIn(() => json({ data: { unvan: 'ÖRNEK LTD ', adi: '', soyadi: '', vergiDairesi: 'KADIKÖY' } }));
  assert.deepEqual(await gib.lookupRecipient('1234567890'), { unvan: 'ÖRNEK LTD', adi: '', soyadi: '', vergiDairesi: 'KADIKÖY' });
  assert.equal(calls[1].form.get('cmd'), 'SICIL_VEYA_MERNISTEN_BILGILERI_GETIR');
  assert.deepEqual(jpOf(calls[1]), { vknTcknn: '1234567890' });
});

test('createDraft formu gönderir, başarı mesajını döndürür; başka cevapta hata verir', async () => {
  const ok = await loggedIn(() => json({ data: 'Faturanız başarıyla oluşturulmuştur.' }));
  assert.match(await ok.gib.createDraft({ faturaUuid: 'x' }), /başarıyla/);
  assert.equal(ok.calls[1].form.get('cmd'), 'EARSIV_PORTAL_FATURA_OLUSTUR');
  assert.equal(ok.calls[1].form.get('pageName'), 'RG_BASITFATURA');
  assert.deepEqual(jpOf(ok.calls[1]), { faturaUuid: 'x' });
  const bad = await loggedIn(() => json({ data: 'Fatura tarihi hatalı' }));
  await assert.rejects(bad.gib.createDraft({}), /Fatura tarihi hatalı/);
});

test('yazma komutları ağ hatasında tekrar denenmez (iki taslak oluşmasın)', async () => {
  const { gib, calls } = await loggedIn(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(gib.createDraft({ faturaUuid: 'x' }));
  assert.equal(calls.length, 2);
});

test('deleteDraft satırı ve gerekçeyi gönderir', async () => {
  const { gib, calls } = await loggedIn(() => json({ data: 'silindi' }));
  await gib.deleteDraft(row, 'vazgeçildi');
  assert.equal(calls[1].form.get('cmd'), 'EARSIV_PORTAL_FATURA_SIL');
  assert.deepEqual(jpOf(calls[1]), { silinecekler: [row], aciklama: 'vazgeçildi' });
});

test('phoneNumber kayıtlı telefonu verir; yoksa ya da hata mesajı gelirse anlaşılır hata', async () => {
  assert.equal(await (await loggedIn(() => json({ data: { telefon: '5051234567' } }))).gib.phoneNumber(), '5051234567');
  await assert.rejects((await loggedIn(() => json({ data: { telefon: '' } }))).gib.phoneNumber(), /telefon/);
  await assert.rejects((await loggedIn(() => json({ data: { errorMsg: 'Sistem hatası' } }))).gib.phoneNumber(), /Sistem hatası/);
});

test('sendSmsCode telefonu gönderir, oid döndürür', async () => {
  const { gib, calls } = await loggedIn(() => json({ data: { oid: 'OID-9' } }));
  assert.equal(await gib.sendSmsCode('5051234567'), 'OID-9');
  assert.equal(calls[1].form.get('cmd'), 'EARSIV_PORTAL_SMSSIFRE_GONDER');
  assert.equal(calls[1].form.get('pageName'), 'RG_SMSONAY');
  assert.deepEqual(jpOf(calls[1]), { CEPTEL: '5051234567', KCEPTEL: false, TIP: '' });
});

test('verifySmsCode kod, oid ve taslak satırıyla imzalar; sonuc 1 değilse mesajla hata', async () => {
  const ok = await loggedIn(() => json({ data: { sonuc: '1', msg: 'İşlem başarılı' } }));
  await ok.gib.verifySmsCode('123456', 'OID-9', [row]);
  assert.equal(ok.calls[1].form.get('cmd'), '0lhozfib5410mp');
  assert.deepEqual(jpOf(ok.calls[1]), { SIFRE: '123456', OID: 'OID-9', OPR: 1, DATA: [row] });
  const bad = await loggedIn(() => json({ data: { sonuc: '0', msg: 'Hatalı şifre' } }));
  await assert.rejects(bad.gib.verifySmsCode('000000', 'OID-9', [row]), /Hatalı şifre/);
});
