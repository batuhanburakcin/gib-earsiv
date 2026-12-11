import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { signPdfLink } from './link';
import {
  createDraft, deleteDraft, Deps, InvoiceRequest, listInvoices, previewInvoice, signedInvoice,
} from './service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD');

const line = z.object({
  name: z.string().min(1).describe('Ürün/hizmet adı'),
  quantity: z.number().positive(),
  unit: z.string().describe("Odoo birim adı (Adet, m, Gün, Saat, m², kg, KWH, L, …)"),
  unitPrice: z.number().nonnegative().describe('KDV hariç birim fiyat, TRY'),
  taxPercent: z.number().positive().describe('KDV oranı, ör. 20'),
  discountPercent: z.number().optional().describe("Odoo satırındaki İndirim %"),
  discountAmount: z.number().optional().describe('İskonto tutarı TRY (yüzde yerine)'),
  discountReason: z.string().optional(),
  withholdingCode: z.string().optional().describe('GİB KDV tevkifat kodu: 601–627 kısmi, 801–825 tam'),
  withholdingFraction: z.string().optional().describe('Odoo vergisindeki tevkifat oranı, ör. "7/10"; koda karşı kontrol edilir'),
});

const invoice = z.object({
  date: day,
  time: z.string().regex(/^\d{2}:\d{2}:\d{2}$/).optional().describe('HH:mm:ss, yoksa İstanbul saatiyle şimdi'),
  taxId: z.string().regex(/^\d{10,11}$/).describe('Alıcı VKN (10) veya TCKN (11)'),
  partyName: z.string().min(1).describe('Odoo cari adı'),
  address: z.object({
    street: z.string().optional(), district: z.string().optional(), city: z.string().optional(), postalCode: z.string().optional(),
  }).optional(),
  note: z.string().optional().describe('Faturanın not alanı, ör. Odoo fatura numarası'),
  lines: z.array(line).min(1),
});

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, ...text(e instanceof Error ? e.message : String(e)) });

async function run(fn: () => Promise<unknown>) {
  try {
    return text(await fn());
  } catch (e) {
    return fail(e);
  }
}

export interface ToolConfig { deps: Deps; publicUrl: string; linkSecret: string; nowSec(): number }

export function buildServer(cfg: ToolConfig): McpServer {
  const server = new McpServer({ name: 'fermion-gib-earsiv', version: '0.2.0' });
  const { deps } = cfg;

  server.registerTool('gib_preview_invoice', {
    description: "Bir faturanın GİB'e gidecek tutarlarını hesaplar (iskonto, KDV, tevkifat, ödenecek). GİB'e bağlanmaz, hiçbir şey oluşturmaz.",
    inputSchema: invoice,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => run(async () => previewInvoice(args as InvoiceRequest, deps.now())));

  server.registerTool('gib_create_draft', {
    description: "e-Arşiv portalında İMZASIZ fatura taslağı oluşturur ve ETTN'yi döner. Taslağı imzalamak (SMS) kullanıcının işidir. "
      + 'Aynı fatura için iki kez çağırmayın: önce gib_list_invoices ile o günün taslaklarına bakın. '
      + "ETTN bulunamazsa 'candidates' döner; tekrar denemeyin.",
    inputSchema: invoice,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => run(() => createDraft(deps, args as InvoiceRequest)));

  server.registerTool('gib_list_invoices', {
    description: "Portalda düzenlenen faturaları ve taslakları listeler (ETTN, belge no, alıcı, onay durumu). En fazla 100 günlük aralık; portal 7'şer günlük parçalarla okunur.",
    inputSchema: z.object({ from: day, to: day }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ from, to }) => run(() => listInvoices(deps, from, to)));

  server.registerTool('gib_invoice_pdf', {
    description: "İmzalı bir faturanın PDF'ine 3 gün geçerli bir bağlantı verir (telefonda açıp WhatsApp'tan paylaşmak için). İmzasız taslaklar için çalışmaz.",
    inputSchema: z.object({ ettn: z.string().min(1), date: day.describe('Fatura tarihi, YYYY-MM-DD') }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ ettn, date }) => run(async () => {
    const inv = await signedInvoice(deps, ettn, date, { pdf: false });
    const expires = cfg.nowSec() + 3 * 24 * 3600;
    return { belgeNumarasi: inv.row.belgeNumarasi, pdf: await signPdfLink(cfg.publicUrl, cfg.linkSecret, ettn, date, expires), gecerlilik: '3 gün' };
  }));

  server.registerTool('gib_delete_draft', {
    description: 'İmzasız bir taslağı portaldan siler. Geri alınamaz; çağırmadan önce kullanıcının onayını alın. İmzalı faturalar silinemez.',
    inputSchema: z.object({ ettn: z.string().min(1), date: day, reason: z.string().min(3) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ ettn, date, reason }) => run(async () => ({ silindi: await deleteDraft(deps, ettn, date, reason) })));

  return server;
}
