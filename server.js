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
const RATE_LIMIT_MAX = 10;          // IP başına 15 dakikada en fazla tarama

// Yayına alınınca (Railway vb.) proxy arkasında gerçek IP'yi görmek için TRUST_PROXY=1 ver.
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

app.use(express.json());
// Sadece public/ klasörü servis edilir; server.js, package.json ve .env dışarı açılmaz.
app.use(express.static(path.join(__dirname, 'public')));

// ─── Yardımcılar ─────────────────────────────────────────────────────────────

// Kullanıcıya gösterilecek mesajı ve HTTP kodunu taşıyan hata
class AppError extends Error {
  constructor(userMessage, status = 500, detail = '') {
    super(detail || userMessage);
    this.userMessage = userMessage;
    this.status = status;
  }
}

// Yıllar koda gömülü değil, bugünün tarihinden hesaplanır
function yearWindow() {
  const current = new Date().getFullYear();
  return {
    current,
    previous: current - 1,
    newsCutoff: current - 1,      // Bundan eski yıl geçen haberler elenir
    foundedCutoff: current - 3    // Bundan önce kurulan şirketler elenir
  };
}

// IP başına basit istek sınırı (ek paket gerektirmez)
const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || 'unknown';
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    return res.status(429).json({
      success: false,
      error: 'Çok fazla tarama yaptın. Birkaç dakika sonra tekrar dene.'
    });
  }
  recent.push(now);
  hits.set(ip, recent);
  next();
}

const SECTOR_LABELS = {
  fintech: 'fintech', ecommerce: 'ecommerce D2C', saas: 'B2B SaaS',
  healthtech: 'healthtech', edtech: 'edtech', ai: 'AI tools',
  logistics: 'logistics', proptech: 'proptech', gaming: 'gaming', hrtech: 'HR tech'
};

const REGULATION = {
  fintech: 'yüksek', healthtech: 'yüksek',
  ecommerce: 'orta', logistics: 'orta', proptech: 'orta',
  saas: 'düşük', ai: 'düşük', edtech: 'düşük', gaming: 'düşük', hrtech: 'düşük'
};

const MOMENTUM = {
  proven: 'proven in USA, no strong competitor in Turkey yet — ideal entry window',
  pioneer: 'very early stage globally, pioneer opportunity, high risk high reward',
  moving: 'Turkey market just starting, 1-2 players appeared, last entry window'
};

const BARRIER = {
  open: 'low barrier, solo founder MVP possible in weeks',
  mid: 'medium barrier, network or tech advantage required',
  fortress: 'high barrier — license or large capital needed, but highly protected market'
};

// ─── 1. kaynak: Serper (ucuz) ────────────────────────────────────────────────

// Google Haberler araması: başlıklar "X raises $10M seed" biçiminde, şirket adı içerir.
// tbs: qdr:m = son 1 ay, qdr:y = son 1 yıl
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

// Metindeki en büyük yıl eşikten küçükse eski haber sayılır; yıl yoksa dahil edilir
function filterFreshResults(results, cutoffYear) {
  return results.filter(item => {
    const text = `${item?.title || ''} ${item?.snippet || ''}`;
    const years = [...text.matchAll(/\b(20\d{2})\b/g)].map(m => parseInt(m[1], 10));
    if (years.length === 0) return true;
    const isOld = Math.max(...years) < cutoffYear;
    if (isOld) console.log(`[FILTER] Eski haber elendi: ${(item?.title || '').slice(0, 60)}`);
    return !isOld;
  });
}

// Ücretsiz plana uygun sorgular: site:, tırnak ve OR yok
async function fetchFromSerper(sectorKey) {
  const y = yearWindow();
  const label = SECTOR_LABELS[sectorKey] || '';
  const queries = [
    { q: `${label} startup raises seed round`.trim(), tbs: 'qdr:m' },
    { q: `${label} startup raises series A`.trim(), tbs: 'qdr:y' }
  ];

  // Google Haberler aynı sorguya bazen boş dönüyor: boş gelirse son 1 yılla bir kez daha dene
  const searchWithRetry = async query => {
    const results = await searchWithSerper(query);
    if (results.length > 0 || query.tbs === 'qdr:y') return results;
    console.log(`[SERPER] Boş sonuç, son 1 yılla tekrar deneniyor: ${query.q}`);
    return searchWithSerper({ ...query, tbs: 'qdr:y' });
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

  const fresh = filterFreshResults(unique, y.newsCutoff);
  console.log(`[SERPER] ${unique.length} sonuçtan ${fresh.length} taze kaldı`);
  return fresh.slice(0, 20).map((r, i) => ({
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
    "sector": "Sektör Türkçe",
    "stage": "Yatırım turu — tutar",
    "oneLiner": "Ne yaptığı max 10 kelime Türkçe",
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
    "hype": "sessiz",
    "kurulus_yili": 2025,
    "website": ""
  }
]

momentum: "Amerika kanıtladı", "Dünyada da yeni", "Tren hareket etti"
barrier: "Açık pazar", "Orta bariyer", "Kaleli pazar"
revenueModel: "Abonelik", "Marketplace", "Finansal ürün", "Doğrudan satış"
hype: "sessiz", "yükselen", "zirve"
trScore: 1-10 arası tam sayı`;

function buildPrompts({ sectorKey, momentum, barrier, searchData, count = TARGET_STARTUPS, exclude = [] }) {
  const y = yearWindow();
  const sectorText = SECTOR_LABELS[sectorKey] || 'tüm sektörler';

  const sourceRule = searchData
    ? '1. SADECE verilen arama sonuçlarının title veya snippet alanlarında geçen gerçek şirket adlarını kullan. Kendi eğitim verinden şirket adı üretme.'
    : `1. web_search aracıyla son birkaç aya ait tek tek yatırım haberlerini ara (ör. "${SECTOR_LABELS[sectorKey] || ''} startup raises seed round", "... raises series A"). Liste ve rehber sayfaları yerine şirket adını başlıkta veren haberleri kullan. Hedefin istenen sayıda şirket bulmak: ilk arama yetmezse farklı kelimelerle tekrar ara. SADECE aramada bulduğun gerçek şirketleri yaz. Kendi eğitim verinden şirket adı üretme.`;

  const system = `Sen bir startup veri analiz motorusun.

KESİN KURALLAR:
${sourceRule}
2. website alanına şirketin resmi sitesini SADECE verilerde açıkça görüyorsan yaz (https://... biçiminde). Emin değilsen boş bırak.
3. Savunma, askeri, government-only, DoD contractor ve silah teknolojisi şirketlerini dahil etme.
4. Kuruluş yılı ${y.foundedCutoff} öncesi olan şirketleri ekleme. Kuruluş yılı tespit edilemiyorsa dahil et ve kurulus_yili alanını null yap.
5. Yanıtın SADECE geçerli bir JSON array olacak. Öncesinde veya sonrasında başka metin yazma.`;

  const dataBlock = searchData
    ? `CANLI ARAMA VERİSİ:\n${JSON.stringify(searchData, null, 2)}\n\n`
    : '';

  const user = `${dataBlock}FİLTRELER:
- Sektör: ${sectorText}
- Momentum: ${MOMENTUM[momentum] || 'herhangi'}
- Bariyer: ${BARRIER[barrier] || 'herhangi'}
${exclude.length ? `- Bu şirketler zaten listede, tekrar etme: ${exclude.join(', ')}\n` : ''}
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
  const { foundedCutoff } = yearWindow();
  return list.filter(s => {
    if (!s || typeof s.name !== 'string' || s.name.trim().length <= 2) return false;
    const score = Number(s.trScore);
    if (!Number.isFinite(score) || score < 1 || score > 10) return false;
    s.trScore = Math.round(score);
    const year = Number(s.kurulus_yili);
    if (s.kurulus_yili != null && Number.isFinite(year) && year < foundedCutoff) {
      console.log(`[FILTER] Kuruluş yılı elendi (${year}): ${s.name}`);
      return false;
    }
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
    if (/credit balance/i.test(err.message)) {
      return new AppError("Claude API bakiyesi bitti. Anthropic Console'dan kredi yükle.", 503, err.message);
    }
    return new AppError(`Claude API hatası (${err.status}).`, 502, err.message);
  }
  return new AppError('Beklenmeyen bir hata oluştu. Tekrar dene.', 500, err?.message);
}

// ─── ANA ROUTE ───────────────────────────────────────────────────────────────

app.get('/api/search', rateLimit, async (req, res) => {
  const { sector = '', momentum = '', barrier = '' } = req.query;
  const sectorKey = Object.hasOwn(SECTOR_LABELS, sector) ? sector : '';

  try {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new AppError('ANTHROPIC_API_KEY eksik. .env dosyasına ekle.', 500);
    }
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    // AŞAMA 1: Önce Serper (ucuz). Hata verirse veya az sonuç dönerse Claude web aramasına geç.
    let searchData = null;
    let fallbackReason = '';
    if (!process.env.SERPER_API_KEY) {
      fallbackReason = 'Serper anahtarı yok';
    } else {
      try {
        searchData = await fetchFromSerper(sectorKey);
        if (searchData.length < MIN_SERPER_RESULTS) {
          fallbackReason = `Serper yeterli taze sonuç bulamadı (${searchData.length})`;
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
      ...buildPrompts({ sectorKey, momentum, barrier, searchData }),
      useWebSearch: !searchData
    }));

    // Serper verisinden yeterli startup çıkmadıysa eksikleri bir kez web aramasıyla tamamla
    if (source === 'serper' && startups.length < MIN_STARTUPS) {
      const missing = TARGET_STARTUPS - startups.length;
      console.log(`[SEARCH] Serper'dan ${startups.length} startup çıktı, ${missing} tanesi web aramasıyla tamamlanıyor`);
      fallbackReason = `Serper verisinden ${startups.length} startup çıktı`;
      const extra = validateStartups(await callClaude(client, {
        ...buildPrompts({
          sectorKey, momentum, barrier, searchData: null,
          count: missing,
          exclude: startups.map(s => s.name)
        }),
        useWebSearch: true
      }));
      const seen = new Set(startups.map(s => s.name.trim().toLowerCase()));
      const fresh = extra.filter(s => !seen.has(s.name.trim().toLowerCase()));
      startups = [...startups, ...fresh].slice(0, TARGET_STARTUPS);
      if (fresh.length) source = startups.length > fresh.length ? 'serper+web_search' : 'web_search';
    }

    if (startups.length === 0) {
      throw new AppError('Bu filtrelerle uygun startup bulunamadı. Farklı filtre dene.', 422);
    }

    const regulatoryRisk = REGULATION[sectorKey] || 'orta';
    startups.forEach(s => { s.regulatoryRisk = regulatoryRisk; });

    console.log(`[SUCCESS] ${startups.length} startup döndürüldü (kaynak: ${source})`);
    res.json({ success: true, data: startups, meta: { source, fallbackReason } });
  } catch (rawErr) {
    const err = toAppError(rawErr);
    console.error('[ERROR]', err.message);
    res.status(err.status).json({ success: false, error: err.userMessage });
  }
});

app.listen(PORT, () => console.log(`TRScout çalışıyor: http://localhost:${PORT}`));
