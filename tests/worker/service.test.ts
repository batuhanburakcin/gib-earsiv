import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { GibClient, GibListRow } from '../../src/gib/client';
import {
  createDraft, deleteDraft, Deps, InvoiceRequest, istanbulNow, previewInvoice, signedInvoice,
} from '../../src/worker/service';
import { checkPassphrase, signPdfLink, verifyPdfLink } from '../../src/worker/link';
import { Call, fakeFetch, json } from '../helpers/fetch';

/** A tiny GİB portal: login, recipient lookup, a list of rows, create, delete, download, logout. */
function portal(rows: GibListRow[]) {
  const created: any[] = [];
  const deleted: any[] = [];
  const f = fakeFetch((c: Call) => {
    if (c.url.pathname.endsWith('/assos-login')) return json(c.form.get('assoscmd') === 'logout' ? { data: 'ok' } : { token: 'T' });
    if (c.url.pathname.endsWith('/download')) {
      return new Response(zipSync({ 'f.xml': strToU8('<Invoice/>'), 'f.html': strToU8('<html>fatura</html>') }));
    }
    const cmd = c.form.get('cmd');
    const jp = JSON.parse(c.form.get('jp') ?? '{}');
    if (cmd === 'SICIL_VEYA_MERNISTEN_BILGILERI_GETIR') return json({ data: { unvan: 'ÖRNEK LTD', adi: '', soyadi: '', vergiDairesi: 'KADIKÖY' } });
    if (cmd === 'EARSIV_PORTAL_TASLAKLARI_GETIR') return json({ data: rows });
    if (cmd === 'EARSIV_PORTAL_FATURA_OLUSTUR') {
      created.push(jp);
      rows.push({ ettn: 'new-ettn', belgeNumarasi: 'GIB2026000000101', belgeTarihi: '11-12-2026', belgeTuru: 'FATURA', onayDurumu: 'Onaylanmadı', aliciVknTckn: jp.vknTckn });
      return json({ data: 'Faturanız başarıyla oluşturulmuştur.' });
    }
    if (cmd === 'EARSIV_PORTAL_FATURA_SIL') { deleted.push(jp); return json({ data: 'silindi' }); }
    return json({ error: '1', messages: [{ type: '1', text: `beklenmeyen ${cmd}` }] });
  });
  return { ...f, created, deleted };
}

const deps = (p: ReturnType<typeof portal>, extra: Partial<Deps> = {}): Deps => ({
  newClient: () => new GibClient({ fetchImpl: p.fetch, delayMs: 0, retries: 0 }),
  userid: 'u', password: 'p', now: () => new Date('2026-12-11T18:40:05Z'), ...extra,
});

const inv: InvoiceRequest = {
  date: '2026-12-11', taxId: '1234567890', partyName: 'ÖRNEK', note: 'FATURA-1040',
  lines: [
    { name: 'Bakım onarım', quantity: 1, unit: 'Adet', unitPrice: 10000, taxPercent: 20, discountPercent: 10, withholdingCode: '613', withholdingFraction: '9/10' },
    { name: 'Kablo', quantity: 50, unit: 'm', unitPrice: 40, taxPercent: 20 },
  ],
};

const signed: GibListRow = { ettn: 's-1', belgeNumarasi: 'GIB2026000000099', belgeTarihi: '11-12-2026', belgeTuru: 'FATURA', onayDurumu: 'Onaylandı', aliciVknTckn: '1234567890' };
const draft: GibListRow = { ...signed, ettn: 'd-1', belgeNumarasi: 'GIB2026000000100', onayDurumu: 'Onaylanmadı' };

test('İstanbul saati Worker UTC olsa da doğru', () => {
  assert.deepEqual(istanbulNow(new Date('2026-12-11T21:59:30Z')), { date: '2026-12-12', time: '00:59:30' });
});

test('önizleme GİB e bağlanmaz; iskonto ve tevkifat toplamları', () => {
  const r = previewInvoice(inv, new Date()) as any;
  assert.equal(r.faturaTipi, 'TEVKIFAT');
  // 9000 + 2000 = 11000 matrah; KDV 1800 + 400 = 2200; tevkifat 1800 × 0.9 = 1620
  assert.deepEqual([r.brutToplam, r.iskonto, r.matrah, r.kdv, r.tevkifat, r.odenecek], [12000, 1000, 11000, 2200, 1620, 11580]);
});

test('Odoo kesri kodla uyuşmazsa reddedilir', () => {
  assert.throws(() => previewInvoice({ ...inv, lines: [{ ...inv.lines[0], withholdingFraction: '7/10' }] }, new Date()), /%90/);
  assert.throws(() => previewInvoice({ ...inv, lines: [{ ...inv.lines[0], withholdingCode: undefined }] }, new Date()), /tevkifat kodu yok/);
});

test("taslak oluşturulur, yeni satır listeden bulunup ETTN döner; oturum kapanır", async () => {
  const p = portal([signed]);
  const r = await createDraft(deps(p), inv);
  assert.equal(r.ettn, 'new-ettn');
  assert.equal(r.belgeNumarasi, 'GIB2026000000101');
  assert.equal(p.created.length, 1);
  assert.equal(p.created[0].not, 'FATURA-1040');
  assert.equal(p.created[0].saat, '21:40:05', 'saat İstanbul');
  assert.equal(p.created[0].faturaTipi, 'TEVKIFAT');
  assert.equal(p.calls.filter((c) => c.form.get('cmd') === 'EARSIV_PORTAL_FATURA_OLUSTUR').length, 1);
  assert.equal(p.calls.at(-1)!.form.get('assoscmd'), 'logout');
});

test('imzalı faturanın belgeleri ve PDF i gelir; taslak reddedilir', async () => {
  const p = portal([signed, draft]);
  const got = await signedInvoice(deps(p, { renderPdf: async (h) => strToU8(`PDF:${h}`) }), 's-1', '2026-12-11', { pdf: true });
  assert.equal(new TextDecoder().decode(got.pdf), 'PDF:<html>fatura</html>');
  await assert.rejects(signedInvoice(deps(p), 'd-1', '2026-12-11', { pdf: false }), /imzalı değil/);
  await assert.rejects(signedInvoice(deps(p), 'yok', '2026-12-11', { pdf: false }), /bulunamadı/);
});

test('imzalı fatura silinmez; taslak silinir', async () => {
  const p = portal([signed, draft]);
  await assert.rejects(deleteDraft(deps(p), 's-1', '2026-12-11', 'hatalı'), /silinemez/);
  assert.equal(await deleteDraft(deps(p), 'd-1', '2026-12-11', 'hatalı tutar'), 'GIB2026000000100');
  assert.equal(p.deleted.length, 1);
});

test('PDF bağlantısı imzalı ve süreli', async () => {
  const link = new URL(await signPdfLink('https://fatura.fermionenerji.com', 'gizli-anahtar', 's-1', '2026-12-11', 2000));
  assert.equal(link.host, 'fatura.fermionenerji.com');
  assert.deepEqual(await verifyPdfLink(link, 'gizli-anahtar', 1000), { ettn: 's-1', date: '2026-12-11' });
  assert.equal(await verifyPdfLink(link, 'gizli-anahtar', 3000), null, 'süresi dolmuş');
  assert.equal(await verifyPdfLink(link, 'baska-anahtar', 1000), null);
  link.searchParams.set('d', '2026-12-12');
  assert.equal(await verifyPdfLink(link, 'gizli-anahtar', 1000), null, 'tarih değiştirilemez');
});

test('owner passphrase: setup problems are reported, spaces and Unicode forms are ignored', () => {
  assert.equal(checkPassphrase('anything', undefined), 'not_set');
  assert.equal(checkPassphrase('anything', '   '), 'not_set');
  assert.equal(checkPassphrase('abc1234', 'abc1234'), 'too_short');
  assert.equal(checkPassphrase('abcd1234', 'abcd1234'), 'ok');
  assert.equal(checkPassphrase(' abcd1234 ', 'abcd1234\n'), 'ok');
  assert.equal(checkPassphrase('şifre1234'.normalize('NFD'), 'şifre1234'), 'ok');
  assert.equal(checkPassphrase('abcd1235', 'abcd1234'), 'wrong');
  assert.equal(checkPassphrase('', 'abcd1234'), 'wrong');
});
