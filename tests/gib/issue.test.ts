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
