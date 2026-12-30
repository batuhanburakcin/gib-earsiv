import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** Bindings and settings; secrets are set with `wrangler secret put`, never committed. */
export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** e-Arşiv portal user code and password (secrets) */
  GIB_USERID: string;
  GIB_PASSWORD: string;
  /** what the owner types when connecting Claude and on the signing page (secret, 8+ characters) */
  OWNER_PASSPHRASE: string;
  /** signs the PDF links (secret, 32+ random characters) */
  LINK_SECRET: string;
  /** https://fatura.fermionenerji.com */
  PUBLIC_URL: string;
  /** leave unset for the live portal; https://earsivportaltest.efatura.gov.tr to try things out */
  GIB_BASE_URL?: string;
  /** the single object behind the signing page (/imza): open GİB session, pending SMS, sign-in limits */
  SIGN_DESK: DurableObjectNamespace;
  /** Browser Rendering binding, used to print GİB's HTML invoice to PDF */
  BROWSER?: { quickAction(action: 'pdf', options: { html: string; pdfOptions?: Record<string, unknown> }): Promise<Response> };
}
