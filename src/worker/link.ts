/** Short-lived signed links to a signed invoice's PDF, so it can be opened on a phone and shared. */
const enc = new TextEncoder();

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison. */
export function sameString(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export const MIN_PASSPHRASE = 8;

/** Same text however it was typed: Unicode NFC (macOS can send decomposed ş, ı, ğ) and no outer spaces. */
function normalizePassphrase(s: string): string {
  return s.normalize('NFC').trim();
}

export type PassphraseCheck = 'ok' | 'not_set' | 'too_short' | 'wrong';

/** Compares what the owner typed with the configured OWNER_PASSPHRASE. A missing or short setting fails closed. */
export function checkPassphrase(typed: string, configured: string | undefined): PassphraseCheck {
  const want = normalizePassphrase(configured ?? '');
  if (!want) return 'not_set';
  if ([...want].length < MIN_PASSPHRASE) return 'too_short';
  return sameString(normalizePassphrase(typed), want) ? 'ok' : 'wrong';
}

export async function signPdfLink(base: string, secret: string, ettn: string, date: string, expires: number): Promise<string> {
  const sig = await hmac(secret, `${ettn}|${date}|${expires}`);
  const u = new URL(`/pdf/${encodeURIComponent(ettn)}`, base);
  u.search = new URLSearchParams({ d: date, exp: String(expires), sig }).toString();
  return u.toString();
}

export async function verifyPdfLink(url: URL, secret: string, nowSec: number): Promise<{ ettn: string; date: string } | null> {
  const m = /^\/pdf\/([^/]+)$/.exec(url.pathname);
  const date = url.searchParams.get('d') ?? '';
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') ?? '';
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(exp) || exp < nowSec) return null;
  const ettn = decodeURIComponent(m[1]);
  if (!sameString(sig, await hmac(secret, `${ettn}|${date}|${exp}`))) return null;
  return { ettn, date };
}
