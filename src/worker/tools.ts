import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { rowDate, signPageUrl, signPdfLink } from './link';
import { OBJECTION_METHODS } from '../gib/client';
import {
  cancelRequest, createDraft, deleteDraft, Deps, InvoiceRequest, issuedInvoiceDetails, listInvoices, listReceivedInvoices,
  listRequests, objectionRequest, previewInvoice, receivedInvoiceDetails, signedInvoice, UNSIGNED,
} from './service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD');

const line = z.object({
  name: z.string().min(1).describe('Ürün/hizmet adı'),
  quantity: z.number().positive(),
  unit: z.string().describe("Odoo birim adı (Adet, m, Gün, Saat, m², kg, KWH, L, …)"),
  unitPrice: z.number().nonnegative().describe('KDV hariç birim fiyat, TRY'),
  taxPercent: z.number().min(0).describe('KDV oranı: 0, 1, 8, 10, 18 veya 20. 0 ise faturada exemptionCode/exemptionReason gerekir'),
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
  currency: z.string().optional().describe('Para birimi; yalnız TRY kesilir, başkası açık hata verir'),
  invoiceDiscountPercent: z.number().optional().describe('Fatura geneli iskonto %; satırlara tutarlarıyla orantılı dağıtılır'),
  invoiceDiscountAmount: z.number().optional().describe('Fatura geneli iskonto tutarı TRY (Odoo\'daki indirim satırı); yüzde yerine'),
  invoiceDiscountReason: z.string().optional(),
  exemptionCode: z.string().optional().describe('KDV %0 satırlar için GİB istisna kodu, ör. 301, 350'),
  exemptionReason: z.string().optional().describe('İstisna sebebi, ör. "11/1-a Mal ihracatı"'),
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
  const server = new McpServer({ name: 'fermion-gib-earsiv', version: '0.4.0' });
  const { deps } = cfg;

  server.registerTool('gib_preview_invoice', {
    description: "Bir faturanın GİB'e gidecek tutarlarını hesaplar (iskonto, KDV, tevkifat, ödenecek). GİB'e bağlanmaz, hiçbir şey oluşturmaz.",
    inputSchema: invoice,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => run(async () => previewInvoice(args as InvoiceRequest, deps.now())));

  server.registerTool('gib_create_draft', {
    description: "e-Arşiv portalında İMZASIZ fatura taslağı oluşturur ve ETTN'yi döner. Taslağı imzalamak (SMS) kullanıcının işidir. "
      + 'Aynı fatura için iki kez çağırmayın: önce gib_list_invoices ile o günün taslaklarına bakın. '
      + "ETTN bulunamazsa 'candidates' döner; tekrar denemeyin. "
      + "Dönen 'imzaAdresi'ni kullanıcıya verin: SMS'i orada kendisi ister ve kodu orada kendisi yazar. SMS kodunu sohbette istemeyin, almayın.",
    inputSchema: invoice,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => run(async () => {
    const r = await createDraft(deps, args as InvoiceRequest);
    return { ...r, imzaAdresi: signPageUrl(cfg.publicUrl, r.ettn, args.date) };
  }));

  server.registerTool('gib_list_invoices', {
    description: "Portalda düzenlenen faturaları ve taslakları listeler (ETTN, belge no, alıcı, onay durumu). En fazla 100 günlük aralık; portal 7'şer günlük parçalarla okunur. "
      + "İmzasız taslaklarda kullanıcının SMS ile imzalayacağı 'imzaAdresi' de döner.",
    inputSchema: z.object({ from: day, to: day }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ from, to }) => run(async () => (await listInvoices(deps, from, to)).map((r) => (
    r.onayDurumu === UNSIGNED ? { ...r, imzaAdresi: signPageUrl(cfg.publicUrl, r.ettn, rowDate(r.belgeTarihi)) } : r
  ))));

  server.registerTool('gib_invoice_details', {
    description: 'Kesilen (imzalı ya da taslak) bir faturanın satırlarını, KDV ve toplamlarını okur. Önce imzalı XML, olmazsa portal formu, o da olmazsa portal görünümünün metni döner.',
    inputSchema: z.object({ ettn: z.string().min(1), date: day.describe('Fatura tarihi, YYYY-MM-DD') }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ ettn, date }) => run(() => issuedInvoiceDetails(deps, ettn, date)));

  server.registerTool('gib_list_received_invoices', {
    description: "Size (Fermion Enerji'ye) kesilen e-Arşiv faturalarını listeler: GİB portalından kesilenler (kaynak: portal) ve entegratör üzerinden gelenler (kaynak: entegratör). "
      + "En fazla 100 günlük aralık; 7'şer günlük parçalarla okunur. Okunamayan kısım 'uyarilar'da yazar. e-Fatura (e-Arşiv olmayan) gelen faturalar burada görünmez.",
    inputSchema: z.object({ from: day, to: day }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ from, to }) => run(() => listReceivedInvoices(deps, from, to)));

  server.registerTool('gib_received_invoice_details', {
    description: 'Size kesilmiş bir faturanın satıcısını, satırlarını, KDV ve toplamlarını okur (önce imzalı XML, olmazsa portal görünümünün metni).',
    inputSchema: z.object({ ettn: z.string().min(1), date: day.describe('Fatura tarihi, YYYY-MM-DD') }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ ettn, date }) => run(() => receivedInvoiceDetails(deps, ettn, date)));

  server.registerTool('gib_invoice_pdf', {
    description: "İmzalı bir faturanın PDF'ine 3 gün geçerli bir bağlantı verir (telefonda açıp WhatsApp'tan paylaşmak için). "
      + "Size kesilmiş bir fatura için received: true verin. İmzasız taslaklar için çalışmaz.",
    inputSchema: z.object({
      ettn: z.string().min(1), date: day.describe('Fatura tarihi, YYYY-MM-DD'),
      received: z.boolean().optional().describe('Size kesilmiş fatura ise true'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ ettn, date, received }) => run(async () => {
    const expires = cfg.nowSec() + 3 * 24 * 3600;
    if (received) {
      // checks the document is there before handing out a link
      const d = await receivedInvoiceDetails(deps, ettn, date);
      return { belgeNumarasi: d.belgeNumarasi, pdf: await signPdfLink(cfg.publicUrl, cfg.linkSecret, ettn, date, expires, 'received'), gecerlilik: '3 gün' };
    }
    const inv = await signedInvoice(deps, ettn, date, { pdf: false });
    return { belgeNumarasi: inv.row.belgeNumarasi, pdf: await signPdfLink(cfg.publicUrl, cfg.linkSecret, ettn, date, expires), gecerlilik: '3 gün' };
  }));

  server.registerTool('gib_delete_draft', {
    description: 'İmzasız bir taslağı portaldan siler. Geri alınamaz; çağırmadan önce kullanıcının onayını alın. İmzalı faturalar silinemez.',
    inputSchema: z.object({ ettn: z.string().min(1), date: day, reason: z.string().min(3) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ ettn, date, reason }) => run(async () => ({ silindi: await deleteDraft(deps, ettn, date, reason) })));

  server.registerTool('gib_cancel_request', {
    description: 'Kestiğiniz İMZALI bir fatura için GİB üzerinden alıcıya iptal talebi açar; alıcı kabul ederse fatura iptal olur. '
      + 'Geri alınamaz ve alıcıya gider: YALNIZ kullanıcı bu fatura için açıkça "iptal talebi aç" dediğinde, fatura no ve sebebi ona gösterip onayını aldıktan sonra çağırın. '
      + 'İmzasız taslaklar için gib_delete_draft kullanılır.',
    inputSchema: z.object({ ettn: z.string().min(1), date: day, reason: z.string().min(3).describe('İptal sebebi') }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ ettn, date, reason }) => run(() => cancelRequest(deps, ettn, date, reason)));

  server.registerTool('gib_objection_request', {
    description: 'Size kesilmiş bir faturaya GİB üzerinden itiraz kaydı açar. İtiraz önce satıcıya noter, taahhütlü mektup, telgraf ya da KEP ile bildirilmiş olmalı; o bildirimin numarası ve tarihi verilir. '
      + 'Geri alınamaz ve satıcıya gider: YALNIZ kullanıcı bu fatura için açıkça "itiraz et" dediğinde, fatura no, yöntem, dayanak belge ve sebebi ona gösterip onayını aldıktan sonra çağırın.',
    inputSchema: z.object({
      ettn: z.string().min(1), date: day.describe('Faturanın tarihi'),
      method: z.enum(OBJECTION_METHODS as [string, ...string[]]).describe('İtirazın satıcıya bildirildiği yol'),
      referenceId: z.string().min(1).describe('Noter/KEP/mektup bildiriminin numarası'),
      referenceDate: day.describe('Bildirimin tarihi'),
      reason: z.string().min(3).describe('İtiraz sebebi'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (a) => run(() => objectionRequest(deps, a as any)));

  server.registerTool('gib_list_requests', {
    description: 'Kestiğiniz faturalar için size gelen iptal ve itiraz taleplerini listeler. En fazla 100 günlük aralık.',
    inputSchema: z.object({ from: day, to: day }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ from, to }) => run(() => listRequests(deps, from, to)));

  return server;
}
