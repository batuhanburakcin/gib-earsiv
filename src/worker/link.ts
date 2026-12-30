/** Short-lived signed links to a signed invoice's PDF (issued or received), so it can be opened on a phone and shared. */
import type { InvoiceKind } from './service';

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

/** YYYY-MM-DD from the portal's dd-MM-yyyy (or dd/MM/yyyy). */
export function rowDate(belgeTarihi: unknown): string | undefined {
  const m = /^(\d{2})[-/.](\d{2})[-/.](\d{4})/.exec(String(belgeTarihi ?? '').trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : undefined;
}

/** The owner's signing page, opened on one draft. Carries no secret: the page asks for the passphrase. */
export function signPageUrl(base: string, ettn?: string, date?: string): string {
  const u = new URL('/imza', base);
  if (ettn) u.searchParams.set('ettn', ettn);
  if (ettn && date) u.searchParams.set('d', date);
  return u.toString();
}

/** Issued-invoice links sign `ettn|date|exp` (as before); received ones add `|r` and carry k=r. */
const payload = (ettn: string, date: string, exp: number, kind: InvoiceKind) => `${ettn}|${date}|${exp}${kind === 'received' ? '|r' : ''}`;

export async function signPdfLink(base: string, secret: string, ettn: string, date: string, expires: number, kind: InvoiceKind = 'issued'): Promise<string> {
  const sig = await hmac(secret, payload(ettn, date, expires, kind));
  const u = new URL(`/pdf/${encodeURIComponent(ettn)}`, base);
  const q: Record<string, string> = { d: date, exp: String(expires), sig };
  if (kind === 'received') q.k = 'r';
  u.search = new URLSearchParams(q).toString();
  return u.toString();
}

export async function verifyPdfLink(url: URL, secret: string, nowSec: number): Promise<{ ettn: string; date: string; kind: InvoiceKind } | null> {
  const m = /^\/pdf\/([^/]+)$/.exec(url.pathname);
  const date = url.searchParams.get('d') ?? '';
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') ?? '';
  const kind: InvoiceKind = url.searchParams.get('k') === 'r' ? 'received' : 'issued';
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(exp) || exp < nowSec) return null;
  const ettn = decodeURIComponent(m[1]);
  if (!sameString(sig, await hmac(secret, payload(ettn, date, exp, kind)))) return null;
  return { ettn, date, kind };
}
