import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { GibClient, GibListRow } from '../../src/gib/client';
import {
  cancelRequest, Deps, htmlText, invoicePdf, issuedInvoiceDetails, listReceivedInvoices, listRequests, objectionRequest,
  previewInvoice, receivedInvoiceDetails, setSessionSleep,
} from '../../src/worker/service';
import { signPdfLink, verifyPdfLink } from '../../src/worker/link';
import { Call, fakeFetch, json } from '../helpers/fetch';
import { invoiceFixture, line } from '../helpers/invoice';
import { ublXml } from '../helpers/ubl';

setSessionSleep(async () => undefined);

const issued: GibListRow = { ettn: 's-1', belgeNumarasi: 'GIB2026000000099', belgeTarihi: '11-12-2026', belgeTuru: 'FATURA', onayDurumu: 'Onaylandı', aliciVknTckn: '1234567890' };
const draft: GibListRow = { ...issued, ettn: 'd-1', belgeNumarasi: 'GIB2026000000100', onayDurumu: 'Onaylanmadı' };
const inbound: GibListRow = {
  ettn: 'r-1', belgeNumarasi: 'ABC2026000000007', belgeTarihi: '10-12-2026', belgeTuru: 'FATURA', onayDurumu: 'Onaylandı',
  saticiVknTckn: '1111111111', saticiUnvanAdSoyad: 'ÖRNEK SATICI', faturaOid: '555', toplamTutar: '1200',
};
const viaIntegrator: GibListRow = { ...inbound, ettn: 'x-1', belgeNumarasi: 'ENT2026000000003', faturaOid: '777' };
const supplierInvoice = invoiceFixture({ ettn: 'r-1', number: 'ABC2026000000007', lines: [line({ name: 'Sigorta', quantity: 2, unitPrice: 500, lineExtension: 1000, taxAmount: 200 })] });

interface Opts { downloadFails?: boolean; externalFails?: boolean }

/** GİB portal with issued and received documents; records every write. */
function portal(o: Opts = {}) {
  const writes: Array<{ cmd: string; page: string; jp: any }> = [];
  const f = fakeFetch((c: Call) => {
    if (c.url.pathname.endsWith('/assos-login')) return json(c.form.get('assoscmd') === 'logout' ? { data: 'ok' } : { token: 'T' });
    if (c.url.pathname.endsWith('/download')) {
      if (o.downloadFails) return new Response('');
      const xml = c.url.searchParams.get('ettn') === 'r-1' ? ublXml(supplierInvoice) : ublXml(invoiceFixture({ ettn: 's-1', number: 'GIB2026000000099' }));
      return new Response(zipSync({ 'f.xml': strToU8(xml), 'f.html': strToU8('<html><td>Sigorta</td></html>') }));
    }
    const cmd = String(c.form.get('cmd'));
    const page = String(c.form.get('pageName'));
    const jp = JSON.parse(c.form.get('jp') ?? '{}');
    switch (cmd) {
      case 'EARSIV_PORTAL_TASLAKLARI_GETIR': return json({ data: [issued, draft] });
      case 'EARSIV_PORTAL_ADIMA_KESILEN_BELGELERI_GETIR': return json({ data: [inbound] });
      case 'EARSIV_PORTAL_ENTEGRATOR_ADIMA_DUZENLENENLER_SORGULA':
        return o.externalFails ? json({ error: '1', messages: [{ type: '1', text: 'Bu işlem için yetkiniz yok' }] }) : json({ data: [viaIntegrator] });
      case 'EARSIV_PORTAL_FATURA_GETIR':
        return json({ data: { belgeNumarasi: 'GIB2026000000100', faturaTipi: 'SATIS', aliciUnvan: 'ÖRNEK LTD', vknTckn: '1234567890', matrah: '100.00', hesaplanankdv: '20.00', odenecekTutar: '120.00', malHizmetTable: [{ malHizmet: 'Priz', miktar: '1', birim: 'C62', birimFiyat: '100', malHizmetTutari: '100.00', kdvOrani: '20', kdvTutari: '20.00' }] } });
      case 'EARSIV_PORTAL_FATURA_GOSTER': return json({ data: '<html><style>x{}</style><tr><td>Sigorta</td><td>1.000,00 &amp; KDV</td></tr></html>' });
      case 'EARSIV_PORTAL_GELEN_IPTAL_ITIRAZ_TALEPLERINI_GETIR': return json({ data: [{ ettn: 's-1', iptalItiraz: '0', iptalItirazOid: '9' }] });
      case 'EARSIV_PORTAL_IPTAL_TALEBI_OLUSTUR':
      case 'EARSIV_PORTAL_ITIRAZ_TALEBI_OLUSTUR':
        writes.push({ cmd, page, jp });
        return json({ data: 'Talebiniz başarıyla oluşturuldu.' });
      default: return json({ error: '1', messages: [{ type: '1', text: `beklenmeyen ${cmd}` }] });
    }
  });
  return { ...f, writes };
}

const deps = (p: ReturnType<typeof portal>, extra: Partial<Deps> = {}): Deps => ({
  newClient: () => new GibClient({ fetchImpl: p.fetch, delayMs: 0, retries: 0 }),
  userid: 'u', password: 'p', now: () => new Date('2026-12-11T18:40:05Z'), ...extra,
});

test('gelen faturalar: portal ve entegratör satırları kaynaklarıyla, 7 günlük parçalarla', async () => {
  const p = portal();
  const r = await listReceivedInvoices(deps(p), '2026-12-01', '2026-12-11');
  assert.deepEqual(r.faturalar.map((x) => [x.ettn, x.kaynak]), [['r-1', 'portal'], ['x-1', 'entegratör']]);
  assert.deepEqual(r.uyarilar, []);
  const ext = p.calls.filter((c) => c.form.get('cmd') === 'EARSIV_PORTAL_ENTEGRATOR_ADIMA_DUZENLENENLER_SORGULA');
  assert.equal(ext.length, 2, '11 gün = 2 parça');
  assert.equal(ext[0].form.get('pageName'), 'RG_ALICI_ENTEGRATOR');
  assert.deepEqual(JSON.parse(ext[0].form.get('jp')!), { baslangic: '01/12/2026', bitis: '07/12/2026', saticiVknTckn: '', belgeTuru: '', faturaNo: '' });
  assert.equal(p.calls.at(-1)!.form.get('assoscmd'), 'logout');
});

test('entegratör listesi okunamazsa portal listesi yine gelir, uyarı Türkçe ve bir kez', async () => {
  const p = portal({ externalFails: true });
  const r = await listReceivedInvoices(deps(p), '2026-12-01', '2026-12-11');
  assert.deepEqual(r.faturalar.map((x) => x.ettn), ['r-1']);
  assert.equal(r.uyarilar.length, 1);
  assert.match(r.uyarilar[0], /Entegratör.*yetkiniz yok.*izin vermedi/);
  assert.equal(p.calls.filter((c) => c.form.get('cmd') === 'EARSIV_PORTAL_ENTEGRATOR_ADIMA_DUZENLENENLER_SORGULA').length, 1, 'ikinci parçada tekrar denenmez');
});

test('gelen faturanın satıcısı, satırları ve toplamları imzalı XML den okunur', async () => {
  const d = await receivedInvoiceDetails(deps(portal()), 'r-1', '2026-12-10') as any;
  assert.equal(d.kaynak, 'imzalı XML');
  assert.equal(d.geldigiYer, 'portal');
  assert.equal(d.satici.ad, 'ÖRNEK SATICI');
  assert.deepEqual(d.satirlar.map((l: any) => [l.ad, l.miktar, l.tutar, l.kdv]), [['Sigorta', 2, 1000, 200]]);
  assert.deepEqual([d.matrah, d.kdv, d.odenecek], [1000, 200, 1200]);
});

test('XML inmezse gelen faturanın portal görünümü metne çevrilir; bulunamazsa açık hata', async () => {
  const p = portal({ downloadFails: true });
  const d = await receivedInvoiceDetails(deps(p), 'r-1', '2026-12-10') as any;
  assert.equal(d.kaynak, 'portal görünümü');
  assert.match(d.metin, /Sigorta \| 1\.000,00 & KDV/);
  assert.equal(p.calls.find((c) => c.form.get('cmd') === 'EARSIV_PORTAL_FATURA_GOSTER')!.form.get('pageName'), 'RG_ALICI_TASLAKLAR');
  await assert.rejects(receivedInvoiceDetails(deps(p), 'yok', '2026-12-10'), /size kesilmiş yok ETTN'li belge bulunamadı/);
});

test('kesilen faturanın detayı: imzalıda XML, XML yoksa portal formu', async () => {
  const signedD = await issuedInvoiceDetails(deps(portal()), 's-1', '2026-12-11') as any;
  assert.equal(signedD.kaynak, 'imzalı XML');
  assert.equal(signedD.durum, 'Onaylandı');
  const d = await issuedInvoiceDetails(deps(portal({ downloadFails: true })), 'd-1', '2026-12-11') as any;
  assert.equal(d.kaynak, 'portal formu');
  assert.deepEqual(d.satirlar, [{ ad: 'Priz', miktar: 1, birim: 'C62', birimFiyat: 100, iskonto: undefined, tutar: 100, kdvOrani: 20, kdv: 20 }]);
  assert.deepEqual([d.matrah, d.kdv, d.odenecek], [100, 20, 120]);
});

test('gelen faturanın PDF i ve imzalı bağlantısı', async () => {
  const p = portal();
  const got = await invoicePdf(deps(p, { renderPdf: async (h) => strToU8(`PDF:${h}`) }), 'r-1', '2026-12-10', 'received');
  assert.equal(new TextDecoder().decode(got.pdf), 'PDF:<html><td>Sigorta</td></html>');
  const link = new URL(await signPdfLink('https://f.example', 'k', 'r-1', '2026-12-10', 2000, 'received'));
  assert.deepEqual(await verifyPdfLink(link, 'k', 1000), { ettn: 'r-1', date: '2026-12-10', kind: 'received' });
  link.searchParams.delete('k');
  assert.equal(await verifyPdfLink(link, 'k', 1000), null, 'tür değiştirilemez');
});

test('iptal talebi yalnız imzalı kendi faturasına, bir kez gönderilir', async () => {
  const p = portal();
  const r = await cancelRequest(deps(p), 's-1', '2026-12-11', 'Hatalı tutar');
  assert.equal(r.belgeNumarasi, 'GIB2026000000099');
  assert.equal(p.writes.length, 1);
  assert.equal(p.writes[0].page, 'RG_TASLAKLAR');
  assert.deepEqual(p.writes[0].jp, { ettn: 's-1', onayDurumu: 'Onaylandı', belgeTuru: 'FATURA', talepAciklama: 'Hatalı tutar' });
  await assert.rejects(cancelRequest(deps(p), 'd-1', '2026-12-11', 'Hatalı'), /imzalı değil.*silinerek/);
  await assert.rejects(cancelRequest(deps(p), 's-1', '2026-12-11', ' '), /sebebi/);
  assert.equal(p.writes.length, 1);
});

test('itiraz talebi gelen faturanın GİB kaydıyla ve dayanak belgeyle gider', async () => {
  const p = portal();
  await objectionRequest(deps(p), { ettn: 'x-1', date: '2026-12-10', method: 'KEP', referenceId: 'KEP-42', referenceDate: '2026-12-11', reason: 'Hizmet alınmadı' });
  assert.equal(p.writes[0].page, 'RG_ALICI_TASLAKLAR');
  assert.deepEqual(p.writes[0].jp, {
    ettn: 'x-1', faturaOid: '777', toplamTutar: '1200.00', saticiVknTckn: '1111111111', belgeNumarasi: 'ENT2026000000003',
    onayDurumu: 'Onaylandı', belgeTuru: 'FATURA', itirazYontemi: 'KEP', referansBelgeId: 'KEP-42', referansBelgeTarihi: '11/12/2026',
    talepAciklama: 'Hizmet alınmadı',
  });
  await assert.rejects(objectionRequest(deps(p), { ettn: 'x-1', date: '2026-12-10', method: 'KEP', referenceId: ' ', referenceDate: '2026-12-11', reason: 'x yok' }), /numarası gerekli/);
});

test('gelen iptal/itiraz talepleri listelenir', async () => {
  const rows = await listRequests(deps(portal()), '2026-12-01', '2026-12-11');
  assert.deepEqual(rows, [{ ettn: 's-1', iptalItiraz: '0', iptalItirazOid: '9' }]);
});

test('HTML metne çevrilirken etiketler ve stiller atılır, uzun metin kesilir', () => {
  assert.equal(htmlText('<p>a&nbsp;b</p><script>x</script><p>&#350;&#x15f;</p>'), 'a b\nŞş');
  assert.equal(htmlText('x'.repeat(30), 10), `${'x'.repeat(10)}…`);
});

const base = { date: '2026-12-11', taxId: '1234567890', partyName: 'ÖRNEK' };

test('fatura geneli iskonto satırlara orantılı dağılır, kuruş farkı en büyük satıra', () => {
  const r = previewInvoice({
    ...base, invoiceDiscountAmount: 100,
    lines: [
      { name: 'A', quantity: 1, unit: 'Adet', unitPrice: 1000, taxPercent: 20 },
      { name: 'B', quantity: 1, unit: 'Adet', unitPrice: 500, taxPercent: 20, discountPercent: 10 },
      { name: 'C', quantity: 1, unit: 'Adet', unitPrice: 100, taxPercent: 20 },
    ],
  }, new Date()) as any;
  // net 1000 + 450 + 100 = 1550; 100 TL: 64,51 + 29,03 + 6,45 = 99,99 → +0,01 to A
  assert.deepEqual(r.satirlar.map((l: any) => l.discount), [64.52, 50 + 29.03, 6.45]);
  assert.deepEqual([r.iskonto, r.matrah], [150, 1450]);
  assert.equal(r.kdv, 290);
  const pct = previewInvoice({ ...base, invoiceDiscountPercent: 10, lines: [{ name: 'A', quantity: 2, unit: 'Adet', unitPrice: 50, taxPercent: 10 }] }, new Date()) as any;
  assert.deepEqual([pct.matrah, pct.kdv, pct.odenecek], [90, 9, 99]);
  assert.throws(() => previewInvoice({ ...base, invoiceDiscountAmount: 5000, lines: [{ name: 'A', quantity: 1, unit: 'Adet', unitPrice: 10, taxPercent: 20 }] }, new Date()), /toplamından büyük/);
});

test('KDV %0: istisna kodu ve sebebi şart, ISTISNA tipiyle ve notta; karışık oran ve döviz reddedilir', () => {
  const zero = { name: 'İhraç', quantity: 1, unit: 'Adet', unitPrice: 1000, taxPercent: 0 };
  assert.throws(() => previewInvoice({ ...base, lines: [zero] }, new Date()), /istisna kodu/);
  const r = previewInvoice({ ...base, exemptionCode: '301', exemptionReason: '11/1-a Mal ihracatı', lines: [zero] }, new Date()) as any;
  assert.deepEqual([r.faturaTipi, r.kdv, r.odenecek], ['ISTISNA', 0, 1000]);
  assert.throws(() => previewInvoice({ ...base, exemptionCode: '301', exemptionReason: 'x', lines: [zero, { ...zero, taxPercent: 20 }] }, new Date()), /aynı faturada olamaz/);
  assert.throws(() => previewInvoice({ ...base, exemptionCode: '301', exemptionReason: 'x', lines: [{ ...zero, taxPercent: 20 }] }, new Date()), /yalnız tüm satırları KDV %0/);
  assert.throws(() => previewInvoice({ ...base, lines: [{ ...zero, taxPercent: 15 }] }, new Date()), /KDV oranı 0, 1, 8, 10, 18, 20/);
  assert.throws(() => previewInvoice({ ...base, currency: 'EUR', lines: [{ ...zero, taxPercent: 20 }] }, new Date()), /Yalnız TL.*EUR/);
  const ok = previewInvoice({ ...base, currency: 'try', lines: [{ ...zero, taxPercent: 1 }] }, new Date()) as any;
  assert.equal(ok.kdv, 10);
});
