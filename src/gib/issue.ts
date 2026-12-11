import { createHash } from 'node:crypto';
import { gibDate } from './dates';
import { Recipient } from './client';
import { withholdingPercent } from './withholding';

export class IssueError extends Error {}

/** Books units → GİB (UN/ECE) unit codes, as the portal's unit list uses them. */
export const CODE_BY_UNIT: Record<string, string> = {
  Adet: 'C62', Unit: 'C62', Birim: 'C62', Metre: 'MTR', Meter: 'MTR', Metrekare: 'MTK', Gün: 'DAY', Day: 'DAY',
  Saat: 'HUR', Hour: 'HUR', Ay: 'MON', Kg: 'KGM', Kiloluk: 'KGM', Gram: 'GRM', Gramlık: 'GRM',
  // Odoo unit names (Fermion's Odoo, Turkish UI)
  Units: 'C62', m: 'MTR', mm: 'MMT', 'm²': 'MTK', ml: 'MLT', L: 'LTR', g: 'GRM', kg: 'KGM', t: 'TNE',
  Dakika: 'D61', KWH: 'KWH', kWh: 'KWH', "6'lı Paket": 'PA',
};

export interface IssueLine {
  name: string; quantity: number; unit: string; rate: number; taxPercent: number;
  /** Line discount as a percent of qty × price (Odoo's "İndirim %"). Give this or discountAmount, not both. */
  discountPercent?: number;
  /** Line discount in TRY. */
  discountAmount?: number;
  discountReason?: string;
  /** GİB KDV tevkifat code (601–627 partial, 801–825 full); makes the invoice a TEVKIFAT invoice. */
  withholdingCode?: string;
}
export interface IssueAddress { street?: string; city?: string; district?: string; postalCode?: string }
/** A discount on the whole invoice; spread over the lines in proportion to their amounts. */
export interface InvoiceDiscount { percent?: number; amount?: number; reason?: string }
/** KDV exemption for an invoice whose lines all carry KDV %0 (e.g. 301, 350). */
export interface KdvExemption { code: string; reason: string }
export interface IssueInput {
  date: Date;
  /** HH:mm:ss */
  time: string;
  taxId: string;
  recipient: Recipient;
  partyName: string;
  address: IssueAddress;
  lines: IssueLine[];
  /** free text shown on the invoice (the portal's "Not" field) */
  note?: string;
  /** ISO 4217; only TRY is issued here */
  currency?: string;
  invoiceDiscount?: InvoiceDiscount;
  exemption?: KdvExemption;
}
export interface IssueLineValues { lineExtension: number; taxAmount: number; discount?: number; withholding?: number }
export interface IssueForm {
  form: Record<string, unknown>; lines: IssueLineValues[];
  /** sum of qty × price before discounts */
  gross: number; discountTotal: number;
  /** matrah: sum of line amounts after discounts */
  taxExclusive: number; taxTotal: number; withholdingTotal: number;
  /** what the buyer pays: matrah + KDV − tevkifat */
  payable: number;
}

/** KDV rates the portal's form offers. */
export const KDV_RATES = [0, 1, 8, 10, 18, 20];

/** Exact decimal arithmetic in integer units (floats round some half-kuruş values down). */
const scaled = (n: number, decimals: number) => BigInt(Math.round(n * 10 ** decimals));
const halfUpDiv = (a: bigint, b: bigint) => (a * 2n + b) / (2n * b);
const kurus = (k: bigint) => Number(k) / 100;
const money = (k: bigint) => `${k / 100n}.${String(k % 100n).padStart(2, '0')}`;
const plain = (n: number) => String(Number(n.toFixed(6)));

function recipientNames(input: IssueInput): { aliciUnvan: string; aliciAdi: string; aliciSoyadi: string } {
  if (input.taxId.length === 10) return { aliciUnvan: input.recipient.unvan || input.partyName.trim(), aliciAdi: '', aliciSoyadi: '' };
  const words = input.partyName.trim().split(/\s+/).filter(Boolean);
  const adi = input.recipient.adi || words.slice(0, -1).join(' ');
  const soyadi = input.recipient.soyadi || (words.length > 1 ? words[words.length - 1] : '');
  if (!adi || !soyadi) throw new IssueError(`TCKN'li alıcı için ad ve soyad gerekli (${input.partyName})`);
  return { aliciUnvan: '', aliciAdi: adi, aliciSoyadi: soyadi };
}

interface Priced { line: IssueLine; code: string; grossK: bigint; discK: bigint; reason: string }

function priceLine(l: IssueLine): Priced {
  const code = CODE_BY_UNIT[l.unit];
  if (!code) throw new IssueError(`"${l.unit}" biriminin GİB karşılığı tanımlı değil (${l.name})`);
  if (!(l.quantity > 0)) throw new IssueError(`Miktar sıfırdan büyük olmalı (${l.name})`);
  if (!(l.rate >= 0)) throw new IssueError(`Birim fiyat negatif olamaz (${l.name})`);
  if (!KDV_RATES.includes(l.taxPercent)) throw new IssueError(`KDV oranı ${KDV_RATES.join(', ')} olabilir; "${l.taxPercent}" geçersiz (${l.name})`);
  // quantity ≤ 3 decimals, price ≤ 6 decimals: product in 1e-9 units → kuruş, half-up
  const grossK = halfUpDiv(scaled(l.quantity, 3) * scaled(l.rate, 6), 10n ** 7n);
  const hasPct = l.discountPercent !== undefined && l.discountPercent !== 0;
  const hasAmt = l.discountAmount !== undefined && l.discountAmount !== 0;
  if (hasPct && hasAmt) throw new IssueError(`İskonto için yüzde ya da tutar verin, ikisini birden değil (${l.name})`);
  let discK = 0n;
  if (hasPct) {
    if (!(l.discountPercent! > 0 && l.discountPercent! <= 100)) throw new IssueError(`İskonto yüzdesi 0 ile 100 arasında olmalı (${l.name})`);
    discK = halfUpDiv(grossK * scaled(l.discountPercent!, 2), 10_000n);
  } else if (hasAmt) {
    if (!(l.discountAmount! > 0)) throw new IssueError(`İskonto tutarı negatif olamaz (${l.name})`);
    discK = scaled(l.discountAmount!, 2);
    if (discK > grossK) throw new IssueError(`İskonto satır tutarından büyük (${l.name})`);
  }
  return { line: l, code, grossK, discK, reason: discK ? (l.discountReason ?? '') : '' };
}

/**
 * Spreads a whole-invoice discount over the lines in proportion to their amounts after line discounts,
 * in kuruş; the rounding remainder goes to the largest line. The portal has only line discounts.
 */
function spreadInvoiceDiscount(lines: Priced[], d: InvoiceDiscount): void {
  const hasPct = d.percent !== undefined && d.percent !== 0;
  const hasAmt = d.amount !== undefined && d.amount !== 0;
  if (!hasPct && !hasAmt) return;
  if (hasPct && hasAmt) throw new IssueError('Fatura geneli iskonto için yüzde ya da tutar verin, ikisini birden değil');
  const nets = lines.map((p) => p.grossK - p.discK);
  const total = nets.reduce((a, b) => a + b, 0n);
  let wantK: bigint;
  if (hasPct) {
    if (!(d.percent! > 0 && d.percent! <= 100)) throw new IssueError('Fatura geneli iskonto yüzdesi 0 ile 100 arasında olmalı');
    wantK = halfUpDiv(total * scaled(d.percent!, 2), 10_000n);
  } else {
    if (!(d.amount! > 0)) throw new IssueError('Fatura geneli iskonto tutarı negatif olamaz');
    wantK = scaled(d.amount!, 2);
  }
  if (wantK > total) throw new IssueError('Fatura geneli iskonto, satırların toplamından büyük');
  if (wantK === 0n) return;
  let given = 0n;
  const shares = nets.map((n) => {
    const s = total === 0n ? 0n : (wantK * n) / total;
    given += s;
    return s;
  });
  let big = 0;
  nets.forEach((n, i) => { if (n > nets[big]) big = i; });
  shares[big] += wantK - given;
  const reason = d.reason?.trim() || 'Fatura geneli iskonto';
  lines.forEach((p, i) => {
    if (!shares[i]) return;
    p.discK += shares[i];
    p.reason = p.reason ? `${p.reason}; ${reason}` : reason;
  });
}

/**
 * The portal's "Fatura Oluştur" form for a TRY sale, with optional line and whole-invoice discounts,
 * KDV tevkifat, and KDV %0 with an exemption. Amounts follow GİB's own arithmetic, per line in kuruş, half-up:
 * gross = qty × price, discount = gross × % (or the amount given), amount = gross − discount,
 * VAT = amount × rate, tevkifat = VAT × code's percent; totals are sums of those.
 */
export function buildIssueForm(input: IssueInput): IssueForm {
  if (!/^\d{10,11}$/.test(input.taxId)) throw new IssueError(`Alıcının VKN/TCKN'si geçersiz: "${input.taxId}"`);
  if (!input.lines.length) throw new IssueError('Faturada satır yok');
  const currency = (input.currency ?? 'TRY').trim().toUpperCase();
  if (currency !== 'TRY' && currency !== 'TL') {
    throw new IssueError(`Yalnız TL fatura kesilebiliyor; ${currency} faturayı GİB portalında elle, döviz kuruyla kesin`);
  }
  const names = recipientNames(input);
  const priced = input.lines.map(priceLine);
  if (input.invoiceDiscount) spreadInvoiceDiscount(priced, input.invoiceDiscount);

  const zero = priced.filter((p) => p.line.taxPercent === 0);
  let exemptNote = '';
  if (zero.length) {
    const ex = input.exemption;
    if (!ex || !/^\d{3}$/.test(ex.code.trim()) || !ex.reason.trim()) {
      throw new IssueError('KDV %0 satır için GİB istisna kodu (3 hane, ör. 301) ve sebebi gerekli');
    }
    if (zero.length !== priced.length) throw new IssueError('KDV %0 ve KDV\'li satırlar aynı faturada olamaz; ayrı fatura kesin');
    if (priced.some((p) => p.line.withholdingCode)) throw new IssueError('KDV istisnalı faturada tevkifat olamaz');
    exemptNote = `KDV İstisna: ${ex.code.trim()} - ${ex.reason.trim()}`;
  } else if (input.exemption) {
    throw new IssueError('İstisna kodu yalnız tüm satırları KDV %0 olan faturada kullanılır');
  }

  const values: IssueLineValues[] = [];
  let grossSum = 0n, discSum = 0n, netSum = 0n, taxSum = 0n, whSum = 0n;
  const table = priced.map(({ line: l, code, grossK, discK, reason }) => {
    const discPct = grossK === 0n || !discK ? 0 : Number(((Number(discK) / Number(grossK)) * 100).toFixed(2));
    const netK = grossK - discK;
    const taxK = halfUpDiv(netK * scaled(l.taxPercent, 2), 10_000n);
    let whK = 0n;
    let whPct = 0;
    if (l.withholdingCode) {
      whPct = withholdingPercent(l.withholdingCode);
      whK = halfUpDiv(taxK * BigInt(whPct), 100n);
    }
    grossSum += grossK; discSum += discK; netSum += netK; taxSum += taxK; whSum += whK;
    const v: IssueLineValues = { lineExtension: kurus(netK), taxAmount: kurus(taxK) };
    if (discK) v.discount = kurus(discK);
    if (whK) v.withholding = kurus(whK);
    values.push(v);
    const row: Record<string, unknown> = {
      malHizmet: l.name, miktar: plain(l.quantity), birim: code, birimFiyat: plain(l.rate), fiyat: money(grossK),
      iskontoArttm: 'İskonto', iskontoOrani: discK ? plain(discPct) : '0', iskontoTutari: discK ? money(discK) : '0',
      iskontoNedeni: reason, malHizmetTutari: money(netK),
      kdvOrani: plain(l.taxPercent), vergiOrani: '0', kdvTutari: money(taxK), vergininKdvTutari: '0',
      ozelMatrahTutari: '0', hesaplananotvtevkifatakatkisi: '0',
    };
    if (l.withholdingCode) {
      // 9015 is GİB's tax code for KDV tevkifat
      Object.assign(row, { tevkifatKodu: String(l.withholdingCode).trim(), V9015Orani: String(whPct), V9015Tutari: money(whK) });
    }
    return row;
  });
  const a = input.address;
  const faturaTipi = zero.length ? 'ISTISNA' : whSum > 0n ? 'TEVKIFAT' : 'SATIS';
  const note = [exemptNote, input.note ?? ''].filter(Boolean).join(' | ');
  const form: Record<string, unknown> = {
    // empty, as the portal's own form sends it: GİB generates the ETTN
    faturaUuid: '', belgeNumarasi: '', faturaTarihi: gibDate(input.date), saat: input.time,
    paraBirimi: 'TRY', dovzTLkur: '0', faturaTipi, hangiTip: '5000/30000',
    vknTckn: input.taxId, ...names,
    binaAdi: '', binaNo: '', kapiNo: '', kasabaKoy: '', vergiDairesi: input.recipient.vergiDairesi,
    ulke: 'Türkiye', bulvarcaddesokak: a.street ?? '', irsaliyeNumarasi: '', irsaliyeTarihi: '',
    mahalleSemtIlce: a.district ?? '', sehir: a.city ?? '', postaKodu: a.postalCode ?? '',
    tel: '', fax: '', eposta: '', websitesi: '', iadeTable: [], vergiCesidi: ' ',
    malHizmetTable: table, tip: 'İskonto',
    matrah: money(netSum), malhizmetToplamTutari: money(grossSum), toplamIskonto: money(discSum),
    // tevkifat is not part of vergilerToplami; it only lowers what the buyer pays
    hesaplanankdv: money(taxSum), vergilerToplami: money(taxSum), vergilerDahilToplamTutar: money(netSum + taxSum),
    odenecekTutar: money(netSum + taxSum - whSum),
    not: note, siparisNumarasi: '', siparisTarihi: '', fisNo: '', fisTarihi: '', fisSaati: ' ', fisTipi: ' ', zRaporNo: '', okcSeriNo: '',
  };
  return {
    form, lines: values, gross: kurus(grossSum), discountTotal: kurus(discSum),
    taxExclusive: kurus(netSum), taxTotal: kurus(taxSum), withholdingTotal: kurus(whSum), payable: kurus(netSum + taxSum - whSum),
  };
}

/** What a portal draft was built from; a resumed run compares it with the Books draft as it is now. */
export function draftFingerprint(d: { date: Date; taxId: string; lines: IssueLine[] }): string {
  const key = JSON.stringify([gibDate(d.date), d.taxId, d.lines.map((l) => {
    const k: unknown[] = [l.name, l.quantity, l.unit, Number(l.rate.toFixed(6)), l.taxPercent];
    // only present when used, so fingerprints of plain lines stay as they were
    if (l.discountPercent || l.discountAmount) k.push(['d', l.discountPercent ?? 0, l.discountAmount ?? 0]);
    if (l.withholdingCode) k.push(['w', l.withholdingCode]);
    return k;
  })]);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}
