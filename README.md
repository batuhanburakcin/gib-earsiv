# gib-earsiv

GİB e-Arşiv Portal istemcisi (TypeScript) ve onu Claude'a bağlayan Cloudflare Worker.

- `src/gib/client.ts` — portala giriş/çıkış, fatura listeleme ve indirme, taslak oluşturma, SMS ile imzalama
- `src/gib/issue.ts` — kesilecek faturanın portal verisine dönüştürülmesi (satır iskontosu, KDV tevkifatı)
- `src/gib/withholding.ts` — KDV tevkifat kodları (601–627 kısmi, 801–825 tam) ve oranları
- `src/gib/ubl.ts` — GİB'den inen UBL XML'inin okunması
- `src/gib/dates.ts` — GİB tarih biçimi
- `src/gib/credentials.ts` — Mac'te kullanıcı kodu ve şifre Anahtar Zinciri'nde (`earsiv-gib`) tutulur; kodda şifre yoktur
- `src/worker/` — Cloudflare Worker: `https://fatura.fermionenerji.com/mcp` adresinde Claude bağlayıcısı (MCP, OAuth)

```sh
npm install
npm run typecheck
npm test
```

## Claude bağlayıcısı (fatura.fermionenerji.com)

Claude, Odoo'daki onaylı müşteri faturasını okur ve bu bağlayıcıyla GİB'de **imzasız taslak** oluşturur. İmza (SMS) her zaman sizde kalır: taslağı kendi imza sayfanızda (`/imza`) ya da portalda siz imzalarsınız. İmzalı faturanın PDF'ini de bağlayıcı hazırlar.

| Araç | Ne yapar |
| --- | --- |
| `gib_preview_invoice` | Tutarları hesaplar (satır ve fatura geneli iskonto, KDV, tevkifat, KDV %0 istisna, ödenecek). GİB'e bağlanmaz. |
| `gib_create_draft` | Portalda imzasız taslak oluşturur; ETTN'yi, belge numarasını ve imza sayfasının adresini döner. Aynı fatura için tekrar denemez. Yalnız TL. |
| `gib_list_invoices` | Kesilen faturaları ve taslakları listeler (en fazla 100 gün, 7'şer günlük parçalarla). İmzasızlarda imza sayfasının adresi de gelir. |
| `gib_invoice_details` | Kesilen bir faturanın satırlarını, KDV ve toplamlarını okur (XML, yoksa portal formu, yoksa görünüm metni). |
| `gib_list_received_invoices` | Size kesilen e-Arşiv faturalarını listeler: portaldan ve entegratörden gelenler (en fazla 100 gün). |
| `gib_received_invoice_details` | Size kesilen bir faturanın satıcısını, satırlarını ve toplamlarını okur. |
| `gib_invoice_pdf` | İmzalı faturanın (kesilen ya da `received: true` ile gelen) PDF'ine 3 gün geçerli, imzalı bir bağlantı verir. |
| `gib_cancel_request` | İmzalı kendi faturanız için alıcıya iptal talebi açar. Yalnız açık onayınızla. |
| `gib_objection_request` | Size kesilen faturaya itiraz kaydı açar (noter, taahhütlü mektup, telgraf ya da KEP bildirimiyle). Yalnız açık onayınızla. |
| `gib_list_requests` | Faturalarınız için size gelen iptal ve itiraz taleplerini listeler. |
| `gib_delete_draft` | İmzasız taslağı siler. İmzalı fatura silinmez. |

İskonto: Odoo satırındaki "İndirim %" `discountPercent` olarak gelir; tutar olarak iskonto için `discountAmount`. Tevkifat: Odoo vergisindeki oran (ör. `WH 20% (9/10)` → `9/10`) ve GİB kodu (ör. `613`) birlikte verilir; kod oranla uyuşmazsa fatura reddedilir.

### İmza sayfası (fatura.fermionenerji.com/imza)

Portala girmeden, telefondan imza:

1. Claude'un verdiği bağlantıyı açın, `OWNER_PASSPHRASE` parolasını girin (telefona kaydederseniz Face ID doldurur).
2. Taslağı ve tutarını görün, **SMS gönder**'e basın.
3. Gelen kodu yazıp **Faturayı imzala**'ya basın. PDF bağlantısı sonuç sayfasındadır.

- SMS'i isteyen, kodu alan ya da imzalayan bir Claude aracı yoktur; bu adımlar yalnız sayfadadır.
- SMS ve kod aynı GİB oturumunda gider. GİB tek oturuma izin verdiği için oturum imzadan, vazgeçmeden ya da 5 dakikadan sonra kapatılır; o arada Claude'un GİB araçları bekler.
- İmza körlemesine tekrar denenmez: cevap gelmezse faturanın durumu okunur ve olduğu gibi gösterilir. Kod yalnız GİB oturumu düştüğü için reddedildiyse ve taslak hâlâ imzasızsa bir kez daha gönderilir.
- Durum bir Durable Object'te (`SIGN_DESK`, ücretsiz planda var) tutulur; ilk `wrangler deploy` kendisi kurar.

### Kurulum (bir kez)

1. **Kodu bağlayın.** İki yoldan biri:
   - Cloudflare panelinde Workers & Pages > Create > Import a repository > `gib-earsiv`. Build komutu boş, deploy komutu `npx wrangler deploy`. Her `main` güncellemesinde kendisi yükler.
   - Ya da GitHub Actions: depoda Settings > Secrets and variables > Actions altına `CLOUDFLARE_API_TOKEN` (Cloudflare'de "Edit Cloudflare Workers" şablonuyla oluşturulan token) ve `CLOUDFLARE_ACCOUNT_ID` ekleyin. `.github/workflows/deploy.yml` her `main` güncellemesinde test edip yükler.

   İlk yüklemede `OAUTH_KV` deposu kendiliğinden oluşur ve `fatura.fermionenerji.com` alan adı Worker'a bağlanır.

2. **Gizli değerleri girin.** Cloudflare panelinde Worker > Settings > Variables and Secrets > Add, tür "Secret":
   - `GIB_USERID`, `GIB_PASSWORD` — e-Arşiv portal kullanıcı kodu ve şifresi
   - `OWNER_PASSPHRASE` — Claude'u bağlarken ve imza sayfasında gireceğiniz parola (en az 8 karakter; baştaki ve sondaki boşluklar yok sayılır)
   - `LINK_SECRET` — PDF bağlantılarını imzalamak için rastgele en az 32 karakter

   (Terminalden: `npx wrangler secret put GIB_USERID` vb.) Bu değerler depoya hiç yazılmaz.

3. **Portal.** `wrangler.jsonc` içindeki `GIB_BASE_URL` canlı e-Arşiv portalını gösterir. Denemek için `https://earsivportaltest.efatura.gov.tr` yapıp test kullanıcısını girebilirsiniz.

4. **Claude'a ekleyin.** Claude > Ayarlar > Bağlayıcılar > Özel bağlayıcı ekle, adres `https://fatura.fermionenerji.com/mcp`. Açılan sayfada `OWNER_PASSPHRASE` parolasını girip izin verin.

### PDF

GİB faturanın HTML görünümünü verir; Worker bunu Cloudflare Browser Rendering ile A4 PDF'e çevirir. Ücretsiz planda günde 10 dakika tarayıcı süresi var; bir fatura birkaç saniye sürer.

### Güvenlik

- Bağlayıcıya yalnız `OWNER_PASSPHRASE` parolasını bilen bağlanabilir (OAuth, PKCE).
- İmza sayfası aynı parolayı ister; oturum 30 dakika sürer. 15 dakikada 5 yanlış denemeden sonra o adres kilitlenir (bağlayıcı girişiyle ortak sayılır).
- SMS kodu kaydedilmez ve günlüğe yazılmaz.
- GİB şifresi yalnız Cloudflare'de gizli değer olarak durur; Claude görmez.
- PDF bağlantısı 3 gün geçerli ve imzalıdır; bağlantıyı alan herkes o faturayı görebilir.
- Taslak oluşturma çağrısı hiçbir zaman tekrar denenmez; yeni taslak listeden bulunur.
