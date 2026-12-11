import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** Bindings and settings; secrets are set with `wrangler secret put`, never committed. */
export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** e-Arşiv portal user code and password (secrets) */
  GIB_USERID: string;
  GIB_PASSWORD: string;
  /** what the owner types on the sign-in page when connecting Claude (secret, 20+ characters) */
  OWNER_PASSPHRASE: string;
  /** signs the PDF links (secret, 32+ random characters) */
  LINK_SECRET: string;
  /** https://fatura.fermionenerji.com */
  PUBLIC_URL: string;
  /** leave unset for the live portal; https://earsivportaltest.efatura.gov.tr to try things out */
  GIB_BASE_URL?: string;
  /** Browser Rendering binding, used to print GİB's HTML invoice to PDF */
  BROWSER?: { quickAction(action: 'pdf', options: { html: string; pdfOptions?: Record<string, unknown> }): Promise<Response> };
}
