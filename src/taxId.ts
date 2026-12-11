/** GİB's VKN check digit (10th) for the first nine digits. */
export function vknCheckDigit(first9: string): number {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const t = (Number(first9[i]) + 9 - i) % 10;
    let x = (t * 2 ** (9 - i)) % 9;
    if (t !== 0 && x === 0) x = 9;
    sum += x;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * VKN (10 digits) or TCKN (11, never starting with 0) whose check digits hold. Both catch every single misread
 * digit, so a typed ID that passes is either right or off in two places.
 */
export function validTaxId(id: string): boolean {
  if (/^\d{10}$/.test(id)) return vknCheckDigit(id) === Number(id[9]);
  if (!/^[1-9]\d{10}$/.test(id)) return false;
  const d = [...id].map(Number);
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  const tenth = (((odd * 7 - even) % 10) + 10) % 10;
  const eleventh = d.slice(0, 10).reduce((s, n) => s + n, 0) % 10;
  return d[9] === tenth && d[10] === eleventh;
}
