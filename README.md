# gib-earsiv

GİB e-Arşiv Portal istemcisi (TypeScript, Node 20).

- `src/gib/client.ts` — portala giriş/çıkış, fatura listeleme ve indirme, taslak oluşturma, SMS ile imzalama
- `src/gib/issue.ts` — kesilecek faturanın portal verisine dönüştürülmesi
- `src/gib/ubl.ts` — GİB'den inen UBL XML'inin okunması
- `src/gib/dates.ts` — GİB tarih biçimi
- `src/gib/credentials.ts` — kullanıcı kodu ve şifre macOS Anahtar Zinciri'nde (`earsiv-gib`) tutulur; kodda şifre yoktur

`accounting` projesinden (Frappe Books entegrasyonu) ayrıldı.

```sh
npm install
npm run typecheck
npm test
```
