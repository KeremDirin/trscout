const fs = require('fs');
const path = require('path');
const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3000;

const MODEL = 'claude-sonnet-5-5';
const MIN_SERPER_RESULTS = 3;       // Serper'dan bundan az haber gelirse Claude web aramasına geç
const TARGET_STARTUPS = 5;          // Kullanıcıya gösterilmek istenen startup sayısı
const MIN_STARTUPS = 3;             // Bundan az startup çıkarsa eksikleri web aramasıyla tamamla
const WEB_SEARCH_MAX_USES = 3;      // Claude web aramasında en fazla arama sayısı
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 3;           // IP başına 15 dakikada en fazla yeni tarama
const DAILY_SEARCH_LIMIT = Number(process.env.DAILY_SEARCH_LIMIT) || 10; // Tüm ziyaretçiler için günlük yeni tarama sınırı
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // Aynı filtreyle yapılan tarama 24 saat önbellekten gelir
const SAMPLE_PATH = path.join(__dirname, 'data', 'sample.json');

// Yayına alınınca (Render, Railway vb.) proxy arkasında gerçek IP'yi görmek için TRUST_PROXY=1 ver.
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

app.use(express.json());
// Sadece public/ klasörü servis edilir; server.js, package.json ve .env dışarı açılmaz.
app.use(express.static(path.join(__dirname, 'public')));

// Ping servisi (UptimeRobot vb.) siteyi uyanık tutmak için buraya istek atar. API çağırmaz.
app.get('/health', (req, res) => res.json({ ok: true }));

// ─── Filtreler ───────────────────────────────────────────────────────────────
// Her filtre aramanın kendisini değiştirir: sorguya kelime ekler veya tarih aralığını belirler.

const SECTORS = {
  '':         { label: 'Tüm sektörler', q: '' },
  fintech:    { label: 'Fintech', q: 'fintech' },
  ecommerce:  { label: 'E-ticaret / D2C', q: 'ecommerce' },
  saas:       { label: 'SaaS / B2B', q: 'B2B SaaS' },
  healthtech: { label: 'Sağlık teknolojisi', q: 'healthtech' },
  edtech:     { label: 'Eğitim teknolojisi', q: 'edtech' },
  ai:         { label: 'Yapay zeka araçları', q: 'AI' },
  logistics:  { label: 'Lojistik', q: 'logistics' },
  proptech:   { label: 'Emlak teknolojisi', q: 'proptech' },
  gaming:     { label: 'Oyun', q: 'gaming' },
  hrtech:     { label: 'İK teknolojisi', q: 'HR tech' },
  climate:    { label: 'İklim / enerji', q: 'climate tech' },
  foodtech:   { label: 'Gıda teknolojisi', q: 'food tech' }
};

const REGIONS = {
  '':     { label: 'Tüm dünya', q: '' },
  us:     { label: 'ABD', q: 'US' },
  europe: { label: 'Avrupa', q: 'European' },
  asia:   { label: 'Asya', q: 'Asian' },
  mea:    { label: 'Orta Doğu ve Afrika', q: 'Middle East Africa' },
  latam:  { label: 'Latin Amerika', q: 'Latin American' }
};

const STAGES = {
  '':   { label: 'Fark etmez', queries: ['raises seed round', 'raises series A'] },
  seed: { label: 'Pre-seed ve Seed', queries: ['raises seed round', 'raises pre-seed'] },
  a:    { label: 'Series A', queries: ['raises series A', 'series A funding round'] },
  late: { label: 'Series B ve sonrası', queries: ['raises series B', 'raises series C'] }
};

const PERIODS = {
  m:  { label: 'Son 1 ay', tbs: 'qdr:m' },
  m3: { label: 'Son 3 ay', tbs: 'qdr:m3' },
  y:  { label: 'Son 1 yıl', tbs: 'qdr:y' }
};

function readFilters(query) {
  const pick = (table, value, fallback = '') => (Object.hasOwn(table, value) ? value : fallback);
  return {
    sector: pick(SECTORS, query.sector),
    region: pick(REGIONS, query.region),
    stage: pick(STAGES, query.stage),
    period: pick(PERIODS, query.period, 'm3'),
    smallTeam: query.smallTeam === '1'
  };
}

// ─── Yardımcılar ─────────────────────────────────────────────────────────────

// Kullanıcıya gösterilecek mesajı ve HTTP kodunu taşıyan hata
class AppError extends Error {
  constructor(userMessage, status = 500, detail = '') {
    super(detail || userMessage);
    this.userMessage = userMessage;
    this.status = status;
  }
}

// IP başına basit istek sınırı (ek paket gerektirmez). Sınırı aştıysa false döner.
const hits = new Map();
function takeRateLimitSlot(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) return false;
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

// Tüm ziyaretçiler için günlük yeni tarama sınırı (İstanbul saatiyle gece yarısı sıfırlanır)
const daily = { day: '', count: 0 };
function quota() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Istanbul' });
  if (daily.day !== today) {
    daily.day = today;
    daily.count = 0;
  }
  return { limit: DAILY_SEARCH_LIMIT, remaining: Math.max(0, DAILY_SEARCH_LIMIT - daily.count) };
}

// Aynı filtreyle yapılan taramalar 24 saat boyunca önbellekten, ücretsiz döner
const cache = new Map();
function getCached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.payload;
}

// Örnek rapor: sayfa açılınca gösterilir, API harcamaz
let samplePayload = null;
try {
  samplePayload = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));
} catch {
  console.log('[SAMPLE] data/sample.json yok, örnek rapor gösterilmeyecek');
}

// ─── 1. kaynak: Serper Google Haberler (ucuz) ────────────────────────────────

// Haber başlıkları "X raises $10M seed" biçiminde, şirket adını içerir.
async function searchWithSerper({ q, tbs }) {
  const response = await fetch('https://google.serper.dev/news', {
    method: 'POST',
    headers: {
      'X-API-KEY': process.env.SERPER_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ q, tbs, num: 10, gl: 'us', hl: 'en' })
  });

  if (!response.ok) {
    const body = (await response.text().catch(() => '')).slice(0, 200);
    let reason = `Serper HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) reason = 'Serper anahtarı geçersiz';
    else if (/credit/i.test(body)) reason = 'Serper kredisi bitti';
    else if (response.status === 429) reason = 'Serper istek sınırı aşıldı';
    throw new Error(`${reason} (${body})`);
  }

  const data = await response.json();
  return data?.news || [];
}

// Ücretsiz plana uygun sorgular: site:, tırnak ve OR yok
async function fetchFromSerper(filters) {
  const words = [REGIONS[filters.region].q, SECTORS[filters.sector].q].filter(Boolean).join(' ');
  const tbs = PERIODS[filters.period].tbs;
  const queries = STAGES[filters.stage].queries.map(s => ({ q: `${words} startup ${s}`.trim(), tbs }));

  // Google Haberler aynı sorguya bazen boş dönüyor: boş gelirse bir kez daha dene
  const searchWithRetry = async query => {
    const results = await searchWithSerper(query);
    if (results.length > 0) return results;
    console.log(`[SERPER] Boş sonuç, tekrar deneniyor: ${query.q}`);
    return searchWithSerper(query);
  };

  const settled = await Promise.allSettled(queries.map(searchWithRetry));
  const errors = settled.filter(s => s.status === 'rejected').map(s => s.reason?.message);
  errors.forEach(e => console.error('[SERPER]', e));

  if (errors.length === queries.length) {
    // İki sorgu da başarısız: sebebi üst katmana taşı
    throw new Error(errors[0] || 'Serper başarısız');
  }

  const seen = new Set();
  const unique = settled
    .flatMap(s => (s.status === 'fulfilled' ? s.value : []))
    .filter(item => {
      const link = item?.link || '';
      if (!link || seen.has(link)) return false;
      seen.add(link);
      return true;
    });

  console.log(`[SERPER] ${queries.map(q => q.q).join(' | ')} (${tbs}) → ${unique.length} haber`);
  return unique.slice(0, 20).map((r, i) => ({
    index: i + 1,
    title: r?.title || '',
    snippet: r?.snippet || '',
    date: r?.date || '',
    source: r?.source || '',
    url: r?.link || ''
  }));
}

// ─── Claude analizi ──────────────────────────────────────────────────────────

const OUTPUT_SCHEMA = `[
  {
    "name": "Gerçek şirket adı",
    "country": "Şirketin merkezi olduğu ülke, Türkçe",
    "foundedYear": 2024,
    "sector": "Sektör Türkçe",
    "stage": "Yatırım turu — tutar",
    "oneLiner": "Ne yaptığı, en fazla 10 kelime, Türkçe",
    "whatItDoes": "İş modeli Türkçe 2-3 cümle",
    "trOpportunity": "Türkiye fırsatı Türkçe 2-3 cümle",
    "trRisk": "En büyük risk Türkçe 1 cümle",
    "trScore": 8,
    "competitor": "Türk rakibi veya Henüz güçlü rakip yok",
    "marketSize": "Türkiye pazar büyüklüğü, rakam ver, Türkçe 1 cümle",
    "momentum": "Amerika kanıtladı",
    "momentumDetail": "Neden şimdi Türkçe 1-2 cümle",
    "barrier": "Açık pazar",
    "barrierDetail": "Sermaye ve ekip Türkçe 1-2 cümle",
    "revenueModel": "Abonelik",
    "revenueDetail": "Gelir detayı Türkçe 1-2 cümle",
    "regulatoryRisk": "orta",
    "website": ""
  }
]

momentum: "Dünyada kanıtlandı", "Dünyada da yeni", "Türkiye'de başladı"
barrier: "Açık pazar", "Orta bariyer", "Kaleli pazar"
revenueModel: "Abonelik", "Marketplace", "Finansal ürün", "Doğrudan satış", "Reklam", "İşlem ücreti"
regulatoryRisk: Türkiye'deki düzenleme yükü (BDDK, SPK, KVKK, Sağlık Bakanlığı vb.): "düşük", "orta", "yüksek"
trScore: Türkiye'ye uyarlanabilirlik, 1-10 arası tam sayı
foundedYear: bilinmiyorsa null`;

function buildPrompts({ filters, searchData, count = TARGET_STARTUPS, exclude = [] }) {
  const sector = SECTORS[filters.sector];
  const region = REGIONS[filters.region];
  const stage = STAGES[filters.stage];
  const period = PERIODS[filters.period];

  const sourceRule = searchData
    ? '1. SADECE verilen haberlerin başlık veya özetinde geçen gerçek şirket adlarını kullan. Kendi eğitim verinden şirket adı üretme.'
    : `1. web_search aracıyla ${period.label.toLowerCase()} içinde çıkmış, tek tek yatırım haberlerini ara (ör. "${[region.q, sector.q].filter(Boolean).join(' ')} startup ${stage.queries[0]}"). Liste ve rehber sayfaları yerine şirket adını başlıkta veren haberleri kullan. Hedefin istenen sayıda şirket bulmak: ilk arama yetmezse farklı kelimelerle tekrar ara. SADECE aramada bulduğun gerçek şirketleri yaz. Kendi eğitim verinden şirket adı üretme.`;

  const rules = [
    sourceRule,
    'Yatırım alan girişimi seç; yatırım fonlarını, VC şirketlerini ve sektör raporlarını şirket gibi listeleme.',
    'website alanına şirketin resmi sitesini SADECE verilerde açıkça görüyorsan yaz (https://... biçiminde). Emin değilsen boş bırak.',
    'Savunma, askeri, government-only, DoD contractor ve silah teknolojisi şirketlerini dahil etme.'
  ];
  if (filters.region) rules.push(`Sadece merkezi ${region.label} bölgesinde olan şirketleri dahil et.`);
  if (filters.stage) rules.push(`Sadece ${stage.label} aşamasında yatırım almış şirketleri dahil et.`);
  if (filters.smallTeam) {
    rules.push('Sadece Türkiye\'de 2-5 kişilik bir ekiple, lisans veya büyük sermaye gerektirmeden başlatılabilecek iş modellerini dahil et (barrier alanı "Açık pazar" olmalı).');
  }
  rules.push('Yanıtın SADECE geçerli bir JSON array olacak. Öncesinde veya sonrasında başka metin yazma.');

  const system = `Sen bir startup veri analiz motorusun. Görevin dünyada yeni yatırım almış girişimleri bulmak ve Türkiye pazarına ne kadar uyarlanabileceklerini değerlendirmek.

KESİN KURALLAR:
${rules.map((r, i) => (i === 0 ? r : `${i + 1}. ${r}`)).join('\n')}`;

  const dataBlock = searchData
    ? `YATIRIM HABERLERİ (${period.label}):\n${JSON.stringify(searchData, null, 2)}\n\n`
    : '';
  const excludeLine = exclude.length ? `Bu şirketler zaten listede, tekrar etme: ${exclude.join(', ')}\n\n` : '';

  const user = `${dataBlock}${excludeLine}Sektör: ${sector.label}
Bölge: ${region.label}
Aşama: ${stage.label}

Türkiye için en uygun ${count} şirketi seç ve analiz et. Çıktı biçimi:

${OUTPUT_SCHEMA}`;

  return { system, user };
}

async function callClaude(client, { system, user, useWebSearch }) {
  const messages = [{ role: 'user', content: user }];
  const params = {
    model: MODEL,
    max_tokens: 16000,
    // Hazır veriyi analiz etmek için düşük efor yeterli; web aramasında düşük efor ilk bulduğuyla yetiniyor
    output_config: { effort: useWebSearch ? 'medium' : 'low' },
    // Claude bir isteği güvenlik sebebiyle reddederse sunucu tarafında başka modelle tekrar dener
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages
  };
  if (useWebSearch) {
    params.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES }];
  }

  let response;
  // Uzun web araması "pause_turn" ile durabilir; kaldığı yerden devam ettir
  for (let attempt = 0; attempt < 3; attempt++) {
    response = await client.beta.messages.create(params);
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }

  if (response.stop_reason === 'refusal') {
    console.error('[CLAUDE] Reddetti:', response.stop_details?.category);
    throw new AppError('Analiz bu istek için yapılamadı. Farklı filtre dene.', 422);
  }
  if (response.stop_reason === 'max_tokens') {
    console.error('[CLAUDE] max_tokens sınırına takıldı');
  }

  const searches = response.usage?.server_tool_use?.web_search_requests || 0;
  console.log(`[CLAUDE] stop=${response.stop_reason} in=${response.usage?.input_tokens} out=${response.usage?.output_tokens} web_search=${searches}`);

  const text = response.content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('');
  if (process.env.DEBUG) console.log('[CLAUDE] Ham cevap:\n' + text);
  return parseStartups(text);
}

function parseStartups(text) {
  const clean = text.replace(/```json|```/g, '').trim();
  const match = clean.match(/\[[\s\S]*\]/);
  if (!match) {
    console.error('[PARSE] JSON bulunamadı:', clean.slice(0, 300));
    return [];
  }
  try {
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[PARSE] JSON hatalı:', err.message);
    return [];
  }
}

function validateStartups(list) {
  return list.filter(s => {
    if (!s || typeof s.name !== 'string' || s.name.trim().length < 2) return false;
    const score = Number(s.trScore);
    if (!Number.isFinite(score) || score < 1 || score > 10) return false;
    s.trScore = Math.round(score);
    const year = Number(s.foundedYear);
    s.foundedYear = s.foundedYear != null && Number.isInteger(year) && year > 1900 ? year : null;
    if (!['düşük', 'orta', 'yüksek'].includes(s.regulatoryRisk)) s.regulatoryRisk = 'orta';
    // Sadece http(s) adreslerini kabul et
    try {
      const u = new URL(s.website);
      s.website = ['http:', 'https:'].includes(u.protocol) ? u.origin : '';
    } catch {
      s.website = '';
    }
    return true;
  });
}

// Anthropic SDK hatalarını kullanıcıya anlaşılır mesaja çevir
function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err instanceof Anthropic.AuthenticationError) {
    return new AppError('Claude API anahtarı geçersiz. .env dosyasını kontrol et.', 500, err.message);
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new AppError('Claude API istek sınırına takıldı. Biraz bekleyip tekrar dene.', 503, err.message);
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new AppError("Claude API'ye bağlanılamadı. İnternet bağlantını kontrol et.", 503, err.message);
  }
  if (err instanceof Anthropic.APIError) {
    if (/credit balance|spend limit|usage limit/i.test(err.message)) {
      return new AppError('Demonun bu ayki API bütçesi doldu. Örnek rapora ve önceki taramalara göz atabilirsin.', 503, err.message);
    }
    return new AppError(`Claude API hatası (${err.status}).`, 502, err.message);
  }
  return new AppError('Beklenmeyen bir hata oluştu. Tekrar dene.', 500, err?.message);
}

// ─── ANA ROUTE ───────────────────────────────────────────────────────────────

function filterLabels(f) {
  return {
    sector: SECTORS[f.sector].label,
    region: REGIONS[f.region].label,
    stage: STAGES[f.stage].label,
    period: PERIODS[f.period].label,
    smallTeam: f.smallTeam
  };
}

app.get('/api/sample', (req, res) => {
  if (!samplePayload) return res.status(404).json({ success: false, error: 'Örnek rapor yok' });
  res.json({ ...samplePayload, quota: quota() });
});

app.get('/api/search', async (req, res) => {
  const filters = readFilters(req.query);
  const cacheKey = JSON.stringify(filters);

  // Önbellekte varsa API'ye gitmeden dön; sınırlara sayılmaz
  const cached = getCached(cacheKey);
  if (cached) {
    console.log('[CACHE] Önbellekten döndü:', cacheKey);
    return res.json({ ...cached, meta: { ...cached.meta, cached: true }, quota: quota() });
  }

  if (quota().remaining <= 0) {
    return res.status(429).json({
      success: false,
      error: 'Bugünlük yeni tarama hakkı doldu. Örnek rapor ve daha önce yapılmış taramalar açık; yarın tekrar dene.',
      quota: quota()
    });
  }
  if (!takeRateLimitSlot(req.ip || 'unknown')) {
    return res.status(429).json({
      success: false,
      error: 'Kısa sürede çok fazla tarama yaptın. 15 dakika sonra tekrar dene.',
      quota: quota()
    });
  }

  try {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new AppError('ANTHROPIC_API_KEY eksik. .env dosyasına ekle.', 500);
    }
    daily.count++; // Tarama başlarken sayılır: hata verse de API harcamış olabilir
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    console.log('[SEARCH] Filtreler:', JSON.stringify(filters));

    // AŞAMA 1: Önce Serper (ucuz). Hata verirse veya az haber dönerse Claude web aramasına geç.
    let searchData = null;
    let fallbackReason = '';
    if (!process.env.SERPER_API_KEY) {
      fallbackReason = 'Serper anahtarı yok';
    } else {
      try {
        searchData = await fetchFromSerper(filters);
        if (searchData.length < MIN_SERPER_RESULTS) {
          fallbackReason = `Serper yeterli haber bulamadı (${searchData.length})`;
          searchData = null;
        }
      } catch (err) {
        fallbackReason = err.message;
      }
    }

    // AŞAMA 2: Claude analizi
    let source = searchData ? 'serper' : 'web_search';
    if (fallbackReason) console.log(`[SEARCH] Claude web aramasına geçiliyor: ${fallbackReason}`);

    let startups = validateStartups(await callClaude(client, {
      ...buildPrompts({ filters, searchData }),
      useWebSearch: !searchData
    }));

    // Serper verisinden yeterli startup çıkmadıysa eksikleri bir kez web aramasıyla tamamla
    if (source === 'serper' && startups.length < MIN_STARTUPS) {
      const missing = TARGET_STARTUPS - startups.length;
      console.log(`[SEARCH] Serper'dan ${startups.length} startup çıktı, ${missing} tanesi web aramasıyla tamamlanıyor`);
      fallbackReason = `Serper verisinden ${startups.length} startup çıktı`;
      const extra = validateStartups(await callClaude(client, {
        ...buildPrompts({ filters, searchData: null, count: missing, exclude: startups.map(s => s.name) }),
        useWebSearch: true
      }));
      const seen = new Set(startups.map(s => s.name.trim().toLowerCase()));
      const fresh = extra.filter(s => !seen.has(s.name.trim().toLowerCase()));
      startups = [...startups, ...fresh];
      if (fresh.length) source = startups.length > fresh.length ? 'serper+web_search' : 'web_search';
    }

    if (startups.length === 0) {
      throw new AppError('Bu filtrelerle uygun startup bulunamadı. Filtreleri genişletip tekrar dene.', 422);
    }

    startups = startups.sort((a, b) => b.trScore - a.trScore).slice(0, TARGET_STARTUPS);

    console.log(`[SUCCESS] ${startups.length} startup döndürüldü (kaynak: ${source})`);
    const payload = {
      success: true,
      data: startups,
      meta: { source, fallbackReason, filters, labels: filterLabels(filters), createdAt: new Date().toISOString() }
    };
    cache.set(cacheKey, { at: Date.now(), payload });
    res.json({ ...payload, quota: quota() });
  } catch (rawErr) {
    const err = toAppError(rawErr);
    console.error('[ERROR]', err.message);
    res.status(err.status).json({ success: false, error: err.userMessage, quota: quota() });
  }
});

app.listen(PORT, () => console.log(`TRScout çalışıyor: http://localhost:${PORT}`));
