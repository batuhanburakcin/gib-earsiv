import { createHash } from 'crypto';
import { gibDate } from './dates';
import { Recipient } from './client';

export class IssueError extends Error {}

/** Books units → GİB (UN/ECE) unit codes, as the portal's unit list uses them. */
export const CODE_BY_UNIT: Record<string, string> = {
  Adet: 'C62', Unit: 'C62', Birim: 'C62', Metre: 'MTR', Meter: 'MTR', Metrekare: 'MTK', Gün: 'DAY', Day: 'DAY',
  Saat: 'HUR', Hour: 'HUR', Ay: 'MON', Kg: 'KGM', Kiloluk: 'KGM', Gram: 'GRM', Gramlık: 'GRM',
};

export interface IssueLine { name: string; quantity: number; unit: string; rate: number; taxPercent: number }
export interface IssueAddress { street?: string; city?: string; district?: string; postalCode?: string }
export interface IssueInput {
  date: Date;
  /** HH:mm:ss */
  time: string;
  taxId: string;
  recipient: Recipient;
  partyName: string;
  address: IssueAddress;
  lines: IssueLine[];
}
export interface IssueLineValues { lineExtension: number; taxAmount: number }
export interface IssueForm { form: Record<string, unknown>; lines: IssueLineValues[]; taxExclusive: number; taxTotal: number; payable: number }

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

/**
 * The portal's "Fatura Oluştur" form for a plain TRY sale. Amounts follow GİB's own arithmetic:
 * line amount = round2(qty × price), line VAT = round2(amount × rate), totals are sums of those.
 */
export function buildIssueForm(input: IssueInput): IssueForm {
  if (!/^\d{10,11}$/.test(input.taxId)) throw new IssueError(`Alıcının VKN/TCKN'si geçersiz: "${input.taxId}"`);
  const names = recipientNames(input);
  const values: IssueLineValues[] = [];
  const lineCents: bigint[] = [];
  const taxCents: bigint[] = [];
  const table = input.lines.map((l) => {
    const code = CODE_BY_UNIT[l.unit];
    if (!code) throw new IssueError(`"${l.unit}" biriminin GİB karşılığı tanımlı değil (${l.name})`);
    if (!(l.quantity > 0)) throw new IssueError(`Miktar sıfırdan büyük olmalı (${l.name})`);
    if (!(l.rate >= 0)) throw new IssueError(`Birim fiyat negatif olamaz (${l.name})`);
    if (!(l.taxPercent > 0)) throw new IssueError(`KDV %0 satır desteklenmiyor (istisna sebebi gerekir): ${l.name}`);
    // quantity ≤ 3 decimals, price ≤ 6 decimals, rate ≤ 2 decimals: product in 1e-9 units → kuruş, half-up
    const lineK = halfUpDiv(scaled(l.quantity, 3) * scaled(l.rate, 6), 10n ** 7n);
    const taxK = halfUpDiv(lineK * scaled(l.taxPercent, 2), 10_000n);
    lineCents.push(lineK);
    taxCents.push(taxK);
    values.push({ lineExtension: kurus(lineK), taxAmount: kurus(taxK) });
    return {
      malHizmet: l.name, miktar: plain(l.quantity), birim: code, birimFiyat: plain(l.rate), fiyat: money(lineK),
      iskontoOrani: '0', iskontoTutari: '0', iskontoNedeni: '', malHizmetTutari: money(lineK),
      kdvOrani: plain(l.taxPercent), vergiOrani: '0', kdvTutari: money(taxK), vergininKdvTutari: '0',
      ozelMatrahTutari: '0', hesaplananotvtevkifatakatkisi: '0',
    };
  });
  const lineSum = lineCents.reduce((s, k) => s + k, 0n);
  const taxSum = taxCents.reduce((s, k) => s + k, 0n);
  const taxExclusive = kurus(lineSum);
  const taxTotal = kurus(taxSum);
  const payable = kurus(lineSum + taxSum);
  const a = input.address;
  const form: Record<string, unknown> = {
    // empty, as the portal's own form sends it: GİB generates the ETTN
    faturaUuid: '', belgeNumarasi: '', faturaTarihi: gibDate(input.date), saat: input.time,
    paraBirimi: 'TRY', dovzTLkur: '0', faturaTipi: 'SATIS', hangiTip: '5000/30000',
    vknTckn: input.taxId, ...names,
    binaAdi: '', binaNo: '', kapiNo: '', kasabaKoy: '', vergiDairesi: input.recipient.vergiDairesi,
    ulke: 'Türkiye', bulvarcaddesokak: a.street ?? '', irsaliyeNumarasi: '', irsaliyeTarihi: '',
    mahalleSemtIlce: a.district ?? '', sehir: a.city ?? '', postaKodu: a.postalCode ?? '',
    tel: '', fax: '', eposta: '', websitesi: '', iadeTable: [], vergiCesidi: ' ',
    malHizmetTable: table, tip: 'İskonto',
    matrah: money(lineSum), malhizmetToplamTutari: money(lineSum), toplamIskonto: '0',
    hesaplanankdv: money(taxSum), vergilerToplami: money(taxSum), vergilerDahilToplamTutar: money(lineSum + taxSum), odenecekTutar: money(lineSum + taxSum),
    not: '', siparisNumarasi: '', siparisTarihi: '', fisNo: '', fisTarihi: '', fisSaati: ' ', fisTipi: ' ', zRaporNo: '', okcSeriNo: '',
  };
  return { form, lines: values, taxExclusive, taxTotal, payable };
}

/** What a portal draft was built from; a resumed run compares it with the Books draft as it is now. */
export function draftFingerprint(d: { date: Date; taxId: string; lines: IssueLine[] }): string {
  const key = JSON.stringify([gibDate(d.date), d.taxId, d.lines.map((l) => [l.name, l.quantity, l.unit, Number(l.rate.toFixed(6)), l.taxPercent])]);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}
