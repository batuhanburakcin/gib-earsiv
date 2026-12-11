const pad = (n: number) => String(n).padStart(2, '0');

/** dd/MM/yyyy — the format the portal's list commands expect. */
export const gibDate = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
export const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

export function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

export function parseIsoDate(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`Geçersiz tarih (YYYY-AA-GG bekleniyor): ${s}`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** Inclusive windows of at most 7 calendar days covering [from, to]; the portal rejects longer ranges. */
export function weekWindows(from: Date, to: Date): Array<[Date, Date]> {
  const out: Array<[Date, Date]> = [];
  const end = startOfDay(to);
  for (let start = startOfDay(from); start <= end; start = addDays(start, 7)) {
    const stop = addDays(start, 6);
    out.push([start, stop < end ? stop : end]);
  }
  return out;
}
