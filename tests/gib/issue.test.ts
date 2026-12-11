import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildIssueForm, CODE_BY_UNIT, IssueError, IssueInput } from '../../src/gib/issue';

const base: IssueInput = {
  date: new Date(2026, 9, 12), time: '14:05:09', taxId: '1234567890',
  recipient: { unvan: 'ÖRNEK TURİZM LTD', adi: '', soyadi: '', vergiDairesi: 'KADIKÖY' },
  partyName: 'ÖRNEK', address: {},
  lines: [
    { name: 'Kablo', quantity: 25, unit: 'Metre', rate: 333.7, taxPercent: 20 },
    { name: 'Priz', quantity: 6, unit: 'Adet', rate: 237, taxPercent: 20 },
    { name: 'İşçilik', quantity: 4, unit: 'Gün', rate: 2500, taxPercent: 20 },
  ],
};

test('satırlar ve toplamlar GİB gibi hesaplanır; form alanları doldurulur', () => {
  const r = buildIssueForm(base);
  assert.deepEqual(r.lines, [{ lineExtension: 8342.5, taxAmount: 1668.5 }, { lineExtension: 1422, taxAmount: 284.4 }, { lineExtension: 10000, taxAmount: 2000 }]);
  assert.equal(r.taxExclusive, 19764.5);
  assert.equal(r.taxTotal, 3952.9);
  assert.equal(r.payable, 23717.4);
  const f = r.form as any;
  assert.equal(f.faturaUuid, '', 'ETTN GİB tarafından üretilir, gönderilmez');
  assert.equal(f.faturaTarihi, '12/10/2026');
  assert.equal(f.saat, '14:05:09');
  assert.equal(f.faturaTipi, 'SATIS');
  assert.equal(f.paraBirimi, 'TRY');
  assert.equal(f.vknTckn, '1234567890');
  assert.equal(f.aliciUnvan, 'ÖRNEK TURİZM LTD');
  assert.equal(f.vergiDairesi, 'KADIKÖY');
  assert.deepEqual([f.matrah, f.malhizmetToplamTutari, f.hesaplanankdv, f.vergilerToplami, f.vergilerDahilToplamTutar, f.odenecekTutar], ['19764.50', '19764.50', '3952.90', '3952.90', '23717.40', '23717.40']);
  assert.deepEqual(f.malHizmetTable.map((x: any) => [x.malHizmet, x.miktar, x.birim, x.birimFiyat, x.fiyat, x.malHizmetTutari, x.kdvOrani, x.kdvTutari]), [
    ['Kablo', '25', 'MTR', '333.7', '8342.50', '8342.50', '20', '1668.50'],
    ['Priz', '6', 'C62', '237', '1422.00', '1422.00', '20', '284.40'],
    ['İşçilik', '4', 'DAY', '2500', '10000.00', '10000.00', '20', '2000.00'],
  ]);
});

test('KDV satır bazında kuruşa yuvarlanır (1750,33 × %20 → 350,07)', () => {
  const r = buildIssueForm({ ...base, lines: [{ name: 'X', quantity: 1, unit: 'Adet', rate: 1750.33, taxPercent: 20 }] });
  assert.deepEqual(r.lines, [{ lineExtension: 1750.33, taxAmount: 350.07 }]);
  assert.equal(r.payable, 2100.4);
});

test("VKN'de ünvan GİB'den, yoksa cari adından; TCKN'de ad/soyad GİB'den, yoksa cari adından", () => {
  assert.equal((buildIssueForm({ ...base, recipient: { unvan: '', adi: '', soyadi: '', vergiDairesi: '' } }).form as any).aliciUnvan, 'ÖRNEK');
  const p = buildIssueForm({ ...base, taxId: '12345678901', recipient: { unvan: '', adi: 'AYŞE', soyadi: 'YILMAZ', vergiDairesi: '' } }).form as any;
  assert.deepEqual([p.aliciAdi, p.aliciSoyadi, p.aliciUnvan], ['AYŞE', 'YILMAZ', '']);
  const q = buildIssueForm({ ...base, taxId: '12345678901', partyName: 'AYŞE NUR YILMAZ', recipient: { unvan: '', adi: '', soyadi: '', vergiDairesi: '' } }).form as any;
  assert.deepEqual([q.aliciAdi, q.aliciSoyadi], ['AYŞE NUR', 'YILMAZ']);
});

test('desteklenmeyen girdiler GİB e gitmeden reddedilir', () => {
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...base.lines[0], unit: 'Kutu' }] }), (e: Error) => e instanceof IssueError && /Kutu/.test(e.message));
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...base.lines[0], taxPercent: 0 }] }), /KDV %0/);
  assert.throws(() => buildIssueForm({ ...base, taxId: '123' }), /VKN\/TCKN/);
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...base.lines[0], quantity: 0 }] }), /miktar/i);
  assert.throws(() => buildIssueForm({ ...base, taxId: '12345678901', partyName: 'TEK', recipient: { unvan: '', adi: '', soyadi: '', vergiDairesi: '' } }), /ad ve soyad/);
});

test('yarım kuruşlar yukarı yuvarlanır (2,5 × 33,33 → 83,33; 99,95 × %10 → 10,00)', () => {
  const a = buildIssueForm({ ...base, lines: [{ name: 'Kablo', quantity: 2.5, unit: 'Metre', rate: 33.33, taxPercent: 20 }] });
  assert.equal(a.lines[0].lineExtension, 83.33);
  const b = buildIssueForm({ ...base, lines: [{ name: 'X', quantity: 1, unit: 'Adet', rate: 99.95, taxPercent: 10 }] });
  assert.equal(b.lines[0].taxAmount, 10);
});

test('kesilen faturada Metrekare GİB e MTK olarak gider', () => {
  assert.equal(CODE_BY_UNIT.Metrekare, 'MTK');
});

test('satır iskontosu yüzde ya da tutar olarak düşülür; KDV iskontolu tutardan hesaplanır', () => {
  const r = buildIssueForm({ ...base, lines: [
    { name: 'Kablo', quantity: 25, unit: 'Metre', rate: 333.7, taxPercent: 20, discountPercent: 10, discountReason: 'Kampanya' },
    { name: 'Priz', quantity: 6, unit: 'Adet', rate: 237, taxPercent: 20, discountAmount: 22 },
  ] });
  // 8342.50 − 834.25 = 7508.25 → KDV 1501.65; 1422 − 22 = 1400 → KDV 280
  assert.deepEqual(r.lines, [
    { lineExtension: 7508.25, taxAmount: 1501.65, discount: 834.25 },
    { lineExtension: 1400, taxAmount: 280, discount: 22 },
  ]);
  assert.deepEqual([r.gross, r.discountTotal, r.taxExclusive, r.taxTotal, r.payable], [9764.5, 856.25, 8908.25, 1781.65, 10689.9]);
  const f = r.form as any;
  assert.equal(f.faturaTipi, 'SATIS');
  assert.deepEqual([f.malhizmetToplamTutari, f.toplamIskonto, f.matrah, f.vergilerDahilToplamTutar, f.odenecekTutar], ['9764.50', '856.25', '8908.25', '10689.90', '10689.90']);
  assert.deepEqual(f.malHizmetTable.map((x: any) => [x.fiyat, x.iskontoOrani, x.iskontoTutari, x.iskontoNedeni, x.malHizmetTutari, x.kdvTutari]), [
    ['8342.50', '10', '834.25', 'Kampanya', '7508.25', '1501.65'],
    ['1422.00', '1.55', '22.00', '', '1400.00', '280.00'],
  ]);
});

test('tevkifatlı satır faturayı TEVKIFAT yapar; tevkifat ödenecekten düşer, vergi toplamına girmez', () => {
  const r = buildIssueForm({ ...base, lines: [
    { name: 'Bakım onarım', quantity: 1, unit: 'Adet', rate: 10000, taxPercent: 20, withholdingCode: '613' },
    { name: 'Malzeme', quantity: 2, unit: 'Adet', rate: 500, taxPercent: 20 },
  ] });
  // 613 = %90 (9/10): 2000 × 0.9 = 1800
  assert.equal(r.withholdingTotal, 1800);
  assert.equal(r.taxTotal, 2200);
  assert.equal(r.payable, 11000 + 2200 - 1800);
  const f = r.form as any;
  assert.equal(f.faturaTipi, 'TEVKIFAT');
  assert.deepEqual([f.vergilerToplami, f.vergilerDahilToplamTutar, f.odenecekTutar], ['2200.00', '13200.00', '11400.00']);
  assert.deepEqual([f.malHizmetTable[0].tevkifatKodu, f.malHizmetTable[0].V9015Orani, f.malHizmetTable[0].V9015Tutari], ['613', '90', '1800.00']);
  assert.equal(f.malHizmetTable[1].tevkifatKodu, undefined);
});

test('iskonto ve tevkifat birlikte: tevkifat iskontolu KDV üzerinden', () => {
  const r = buildIssueForm({ ...base, lines: [{ name: 'Yapım işi', quantity: 1, unit: 'Adet', rate: 1000, taxPercent: 20, discountPercent: 5, withholdingCode: '601' }] });
  // 950 → KDV 190 → %40 = 76
  assert.deepEqual(r.lines, [{ lineExtension: 950, taxAmount: 190, discount: 50, withholding: 76 }]);
  assert.equal(r.payable, 1064);
});

test('Odoo birim adları GİB koduna çevrilir', () => {
  assert.deepEqual(['Adet', 'm', 'Gün', 'Saat', 'm²', 'kg', 'KWH', 'L'].map((u) => CODE_BY_UNIT[u]), ['C62', 'MTR', 'DAY', 'HUR', 'MTK', 'KGM', 'KWH', 'LTR']);
});

test('hatalı iskonto ve tevkifat reddedilir', () => {
  const l = base.lines[1];
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...l, discountPercent: 10, discountAmount: 5 }] }), /ikisini birden/);
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...l, discountPercent: 120 }] }), /0 ile 100/);
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...l, discountAmount: 99999 }] }), /büyük/);
  assert.throws(() => buildIssueForm({ ...base, lines: [{ ...l, withholdingCode: '699' }] }), /tevkifat kodu/);
});
