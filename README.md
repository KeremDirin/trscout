# TRScout 🇺🇸→🇹🇷

Amerika'da yatırım almış startupları Türkiye pazarına uygunluğuna göre analiz eden AI destekli araştırma aracı.

## Özellikler
- **Pazar Momentumu** — Dünyada yeni, Amerika'da kanıtlanmış veya son fırsat analizi
- **Giriş Bariyeri** — Açık pazar, orta bariyer veya kaleli pazar tespiti
- **Türkiye Uygunluk Skoru** (1-10) — Her startup için TR fit analizi
- **Regülasyon Riski** — Sektöre göre otomatik BDDK/KVKK/SPK risk tespiti
- **Pazar Büyüklüğü, Rakip ve Gelir Modeli** detayları

## Teknolojiler
- Node.js + Express
- Anthropic Claude API (claude-sonnet-5-5) + Claude web araması
- Serper (Google arama API'si)
- Vanilla HTML/CSS/JS

## Nasıl arar?
1. Önce Serper ile güncel yatırım haberlerini çeker (ucuz).
2. Serper hata verirse, kredisi biterse ya da yeterli sonuç bulamazsa Claude'un kendi web aramasına geçer.
3. Claude bulunan şirketleri Türkiye pazarı açısından analiz eder.

## Lokalde çalıştırma
Node.js 22.9 veya üstü gerekir.

```
npm install
cp .env.example .env   # sonra .env içine anahtarları yaz
npm start
```

Tarayıcıda http://localhost:3000 adresini aç.
