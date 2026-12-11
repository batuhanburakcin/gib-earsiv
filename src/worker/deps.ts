import { GibClient } from '../gib/client';
import type { Env } from './env';
import type { Deps } from './service';

export async function renderPdf(env: Env, html: string): Promise<Uint8Array> {
  if (!env.BROWSER) throw new Error('BROWSER bağlantısı yok');
  const res = await env.BROWSER.quickAction('pdf', { html, pdfOptions: { format: 'a4', printBackground: true } });
  if (!res.ok) throw new Error(`PDF oluşturulamadı (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
  return new Uint8Array(await res.arrayBuffer());
}

export function depsFor(env: Env): Deps {
  if (!env.GIB_USERID || !env.GIB_PASSWORD) throw new Error('GIB_USERID / GIB_PASSWORD tanımlı değil (wrangler secret put)');
  return {
    newClient: () => new GibClient({ baseUrl: env.GIB_BASE_URL || undefined }),
    userid: env.GIB_USERID,
    password: env.GIB_PASSWORD,
    now: () => new Date(),
    renderPdf: env.BROWSER ? (html) => renderPdf(env, html) : undefined,
  };
}
