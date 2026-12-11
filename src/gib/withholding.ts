/**
 * KDV tevkifat codes as GİB lists them (KDV Genel Uygulama Tebliği I/C-2.1.3).
 * 6xx are partial withholdings (the rate is the share of the VAT the buyer withholds),
 * 8xx are full (10/10) withholdings.
 */
export const WITHHOLDING_PERCENT: Record<string, number> = {
  '601': 40, '602': 90, '603': 70, '604': 50, '605': 50, '606': 90, '607': 90, '608': 90, '609': 70, '610': 90,
  '611': 90, '612': 90, '613': 90, '614': 50, '615': 70, '616': 50, '617': 70, '618': 70, '619': 70, '620': 70,
  '621': 90, '622': 90, '623': 50, '624': 20, '625': 30, '626': 20, '627': 50,
  ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [String(801 + i), 100])),
};

export class WithholdingError extends Error {}

/** Percent of the line's VAT the buyer withholds for a GİB tevkifat code. */
export function withholdingPercent(code: string): number {
  const p = WITHHOLDING_PERCENT[String(code).trim()];
  if (p === undefined) throw new WithholdingError(`"${code}" geçerli bir KDV tevkifat kodu değil`);
  return p;
}

/**
 * Checks a code against a fraction as Odoo names its tax groups ("WH 20% (7/10)" → 7/10 = %70),
 * so a wrong code can't slip through when the invoice already says how much is withheld.
 */
export function checkWithholdingFraction(code: string, numerator: number, denominator = 10): void {
  const expected = Math.round((numerator / denominator) * 100);
  const actual = withholdingPercent(code);
  if (actual !== expected) {
    throw new WithholdingError(`Tevkifat kodu ${code} %${actual} tevkifat demek, faturadaki oran ${numerator}/${denominator} (%${expected})`);
  }
}
