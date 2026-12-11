import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { parseUbl } from '../../src/gib/ubl';
import { isReturnInvoice } from '../../src/model';
import { invoiceFixture, line } from '../helpers/invoice';
import { ublXml } from '../helpers/ubl';

test("tek satırlı VKN'li faturayı ayrıştırır", () => {
  const inv = invoiceFixture({ notes: ['Yalnız: yirmi bir bin altı yüz TL'] });
  const got = parseUbl(ublXml(inv));
  assert.equal(got.ettn, inv.ettn);
  assert.equal(got.number, inv.number);
  assert.equal(got.issueDate, '2026-09-02');
  assert.equal(got.typeCode, 'SATIS');
  assert.equal(got.customer.taxId, inv.customer.taxId);
  assert.equal(got.customer.name, inv.customer.name);
  assert.equal(got.customer.taxOffice, 'Kadıköy');
  assert.equal(got.customer.address.city, 'İstanbul');
  assert.deepEqual(got.lines, inv.lines);
  assert.equal(got.payable, 21600);
  assert.deepEqual(got.notes, ['Yalnız: yirmi bir bin altı yüz TL']);
});

test('çok satırlı, karışık KDV ve miktarlı faturayı ayrıştırır', () => {
  const inv = invoiceFixture({ lines: [
    line({ name: 'Y.G İŞL. SOR.', quantity: 3, unitCode: 'MON', unitPrice: 1750, lineExtension: 5250, taxPercent: 20, taxAmount: 1050 }),
    line({ name: 'Kablo & Pabuç <set>', quantity: 1, unitCode: 'C62', unitPrice: 999.99, lineExtension: 999.99, taxPercent: 10, taxAmount: 100 }),
  ] });
  const got = parseUbl(ublXml(inv));
  assert.equal(got.lines.length, 2);
  assert.equal(got.lines[0].unitCode, 'MON');
  assert.equal(got.lines[0].quantity, 3);
  assert.equal(got.lines[1].name, 'Kablo & Pabuç <set>');
  assert.equal(got.lines[1].taxPercent, 10);
  assert.equal(got.payable, 7399.99);
});

test("TCKN'li şahıs alıcının adını Person alanından kurar", () => {
  const inv = invoiceFixture({ customer: { name: 'AYŞE NUR YILMAZ', firstName: 'AYŞE NUR', familyName: 'YILMAZ', taxId: '12345678901', address: { country: 'Türkiye' } } });
  const got = parseUbl(ublXml(inv));
  assert.equal(got.customer.name, 'AYŞE NUR YILMAZ');
  assert.equal(got.customer.firstName, 'AYŞE NUR');
  assert.equal(got.customer.familyName, 'YILMAZ');
  assert.equal(got.customer.taxId, '12345678901');
});

test('iade tespiti: tip IADE ya da notta "iade"', () => {
  assert.equal(isReturnInvoice(invoiceFixture()), false);
  assert.equal(isReturnInvoice(invoiceFixture({ typeCode: 'IADE' })), true);
  assert.equal(isReturnInvoice(invoiceFixture({ notes: ['SPR123 nolu internet siparişi İADESİ'] })), true);
});

test('Invoice kökü olmayan XML hata verir', () => {
  assert.throws(() => parseUbl('<foo/>'), /Invoice/);
});

// İsteğe bağlı: GIB_XML_DIR=<GİB'den indirilmiş XML klasörü> ile gerçek faturalar üzerinde de çalışır.
const REAL_DIR = process.env.GIB_XML_DIR ?? '';
test("gerçek GİB XML'leri: satırlar matrahı, matrah+KDV ödenecek tutarı verir", { skip: !(REAL_DIR && fs.existsSync(REAL_DIR)) && 'GIB_XML_DIR verilmedi' }, () => {
  const files = fs.readdirSync(REAL_DIR).filter((f) => f.endsWith('.xml'));
  assert.ok(files.length >= 13);
  for (const f of files) {
    const inv = parseUbl(fs.readFileSync(path.join(REAL_DIR, f), 'utf8'));
    const lineSum = inv.lines.reduce((s, l) => s + l.lineExtension, 0);
    assert.ok(Math.abs(lineSum - inv.taxExclusive) < 0.011, `${f}: satır toplamı ${lineSum} ≠ ${inv.taxExclusive}`);
    assert.ok(Math.abs(inv.taxExclusive + inv.taxTotal - inv.payable) < 0.011, `${f}: toplam tutmuyor`);
    assert.match(inv.customer.taxId, /^\d{10,11}$/, `${f}: VKN/TCKN yok`);
  }
});
