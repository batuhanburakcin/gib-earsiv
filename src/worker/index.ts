import OAuthProvider, { AuthorizationError, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp/server';
import { depsFor } from './deps';
import type { Env } from './env';
import { MIN_PASSPHRASE, signPdfLink, verifyPdfLink } from './link';
import { invoicePdf } from './service';
import { signDesk } from './signObject';
import { isSignPath, signPage } from './signPage';
import { buildServer } from './tools';

const clientIp = (req: Request) => req.headers.get('CF-Connecting-IP') ?? 'bilinmiyor';
const escape = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const html = (body: string, status = 200, headers = new Headers()) => {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}input{width:100%;padding:.6rem;font-size:1rem}button{padding:.6rem 1.2rem;font-size:1rem;margin-right:.5rem}</style>
${body}`, { status, headers });
};

function consentPage(d: ConsentDescription, handle: string, error = ''): string {
  return `<title>Fermion Enerji e-Arşiv</title>
<h1>${escape(d.clientName)} e-Arşiv faturalarına erişmek istiyor</h1>
<p>${d.clientDomain ? `Yayıncı: <strong>${escape(d.clientDomain)}</strong>.` : 'Bu uygulama kendini kaydetti; adı doğrulanmadı.'}
Erişim <strong>${escape(d.redirectHost)}</strong> adresine gönderilecek.</p>
${d.redirectIsLoopback ? '<p><strong>Erişim bilgisayarınızdaki bir uygulamaya gidecek.</strong> Girişi az önce oradan başlattıysanız devam edin.</p>' : ''}
<p>İzin verirseniz bu uygulama GİB portalında taslak fatura oluşturabilir, kestiğiniz ve size kesilen faturaları okuyabilir, PDF hazırlayabilir ve onayınızla iptal ya da itiraz talebi açabilir. İmza (SMS) yine sizde kalır.</p>
${error ? `<p style="color:#b00">${escape(error)}</p>` : ''}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label>Sahip parolası<br><input type="password" name="passphrase" autocomplete="current-password" required></label>
<p><button name="decision" value="approve">İzin ver</button><button name="decision" value="deny" formnovalidate>Reddet</button></p>
</form>`;
}

async function authorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return html(consentPage(details, consent.handle), 200, consent.headers);
    }
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const form = await req.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // same passphrase as the signing page, so wrong guesses here and there count together
    const check = await signDesk(env).tryPassphrase(clientIp(req), String(form.get('passphrase') ?? ''));
    if (check === 'not_set' || check === 'too_short') {
      // a setup problem on the owner's side; nobody can sign in until it is fixed
      const why = check === 'not_set'
        ? 'Cloudflare\'de <code>OWNER_PASSPHRASE</code> tanımlı değil.'
        : `Cloudflare'deki <code>OWNER_PASSPHRASE</code> en az ${MIN_PASSPHRASE} karakter olmalı.`;
      return html(`<h1>Kurulum eksik</h1><p>${why} Worker &gt; Settings &gt; Variables and Secrets altında Secret olarak girin, sonra bağlantıyı Claude'dan yeniden başlatın.</p>`, 500);
    }
    if (check === 'locked') {
      return html('<h1>Çok fazla yanlış deneme</h1><p>Biraz bekleyip bağlantıyı Claude\'dan yeniden başlatın.</p>', 429);
    }
    if (check === 'wrong') {
      await new Promise((r) => setTimeout(r, 1500)); // slows guessing
      // the handle is single-use only once approved/denied, so the owner can retry on the same page
      return html('<h1>Parola yanlış</h1><p>Geri dönüp tekrar deneyin, ya da bağlantıyı Claude\'dan yeniden başlatın.</p>', 403);
    }
    const approved = await oauth.approveConsent(req, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: 'owner', metadata: {}, scope: approved.request.scope, props: { owner: true },
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      const msg = e instanceof AuthorizationError ? e.description : 'Uygulama doğrulanamadı.';
      return html(`<h1>Giriş tamamlanamadı</h1><p>${escape(msg ?? '')}</p><p>Bağlantıyı Claude'dan yeniden başlatın.</p>`, 400);
    }
    throw e;
  }
}

async function pdf(req: Request, env: Env): Promise<Response> {
  if (!env.LINK_SECRET) return new Response('Not found', { status: 404 });
  const ok = await verifyPdfLink(new URL(req.url), env.LINK_SECRET, Math.floor(Date.now() / 1000));
  if (!ok) return new Response('Bağlantının süresi dolmuş ya da geçersiz.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const inv = await invoicePdf(depsFor(env), ok.ettn, ok.date, ok.kind);
  return new Response(inv.pdf, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${inv.belgeNumarasi.replace(/[^A-Za-z0-9_-]/g, '')}.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

const site = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/authorize') return authorize(req, env);
    if (isSignPath(url.pathname)) {
      return signPage(req, {
        desk: signDesk(env),
        ip: clientIp(req),
        pdfLink: (ettn, date) => (env.LINK_SECRET
          ? signPdfLink(env.PUBLIC_URL, env.LINK_SECRET, ettn, date, Math.floor(Date.now() / 1000) + 3 * 24 * 3600)
          : Promise.resolve(undefined)),
      });
    }
    if (url.pathname.startsWith('/pdf/') && req.method === 'GET') {
      try {
        return await pdf(req, env);
      } catch (e) {
        return new Response(`PDF hazırlanamadı: ${e instanceof Error ? e.message : String(e)}`, { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    }
    if (url.pathname === '/') return new Response('Fermion Enerji e-Arşiv bağlayıcısı', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  },
};

const mcp = {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const host = new URL(env.PUBLIC_URL).hostname;
    const handler = createMcpHandler(() => buildServer({
      deps: depsFor(env), publicUrl: env.PUBLIC_URL, linkSecret: env.LINK_SECRET, nowSec: () => Math.floor(Date.now() / 1000),
    }), { route: '/mcp', allowedHostnames: [host, 'localhost', '127.0.0.1'] });
    return handler(req, env, ctx);
  },
};

export { SignObject } from './signObject';

let provider: OAuthProvider<Env> | undefined;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const base = env.PUBLIC_URL.replace(/\/$/, '');
    provider ??= new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcp,
      defaultHandler: site,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: { resource: `${base}/mcp`, authorization_servers: [base], resource_name: 'Fermion Enerji e-Arşiv' },
    });
    return provider.fetch(req, env, ctx);
  },
};
