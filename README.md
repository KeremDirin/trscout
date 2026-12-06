# TRScout 🌍→🇹🇷

Dünyada yeni yatırım almış girişimleri bulup Türkiye pazarına ne kadar uyarlanabileceklerini analiz eden AI destekli araştırma aracı.

**Canlı demo:** https://trscout.onrender.com
(Ücretsiz sunucuda çalışır; uzun süre ziyaret olmadıysa ilk açılış 30-50 saniye sürebilir.)

## Filtreler
Her filtre aramanın kendisini değiştirir:
- **Sektör** — fintech, SaaS, sağlık, lojistik, iklim ve diğerleri
- **Bölge** — tüm dünya, ABD, Avrupa, Asya, Orta Doğu ve Afrika, Latin Amerika
- **Yatırım aşaması** — pre-seed/seed, Series A, Series B ve sonrası
- **Zaman aralığı** — son 1 ay, 3 ay veya 1 yıl içindeki yatırım haberleri
- **Küçük ekiple başlanabilir** — lisans veya büyük sermaye gerektirmeyen iş modelleri

## Her dosyada
- **Türkiye uyum skoru** (1-10)
- Ne yaptığı, Türkiye fırsatı, pazar büyüklüğü, Türkiye'deki rakip
- Neden şimdi, giriş bariyeri, gelir modeli, en büyük risk
- Türkiye'deki regülasyon yükü (BDDK, SPK, KVKK vb.)

## Teknolojiler
- Node.js + Express
- Anthropic Claude API (claude-sonnet-5-5) + Claude web araması
- Serper (Google arama API'si)
- Vanilla HTML/CSS/JS

## Nasıl arar?
1. Önce Serper ile güncel yatırım haberlerini çeker (ucuz).
2. Serper hata verirse, kredisi biterse ya da yeterli sonuç bulamazsa Claude'un kendi web aramasına geçer.
3. Claude bulunan şirketleri Türkiye pazarı açısından analiz eder.

## Demo korumaları
- Sayfa açılınca API harcamayan bir **örnek rapor** gösterilir (`data/sample.json`).
- Aynı filtreyle yapılan taramalar 24 saat **önbellekten** döner.
- Günde en fazla `DAILY_SEARCH_LIMIT` (varsayılan 10) yeni tarama, IP başına 15 dakikada 3 tarama.

## Lokalde çalıştırma
Node.js 22.9 veya üstü gerekir.

```
npm install
cp .env.example .env   # sonra .env içine anahtarları yaz
npm start
```

Tarayıcıda http://localhost:3000 adresini aç.
