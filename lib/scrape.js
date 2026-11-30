// Product scraper: fetch a shop page several ways, then read name / photo / price from it.
// extract() is pure (HTML in, data out) so it can be tested on saved pages.
const { safeFetch } = require('./safe-fetch');

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = {
  'User-Agent': CHROME_UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-GB,en-US;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'Sec-Ch-Ua': '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};
const CURRENCY_SYMBOL = { GBP: '£', EUR: '€', USD: '$' };
const SYMBOL_CURRENCY = { '£': 'GBP', '€': 'EUR', '$': 'USD' };

const BLOCK_TITLE_RE = /just a moment|attention required|access denied|pardon our interruption|are you a robot|robot check|verify you are (a )?human|security check|captcha|request blocked|client challenge|waiting room|forbidden|not found|^error\b|^\s*$/i;

// ---------- small helpers ----------

function decodeEntities(str) {
  if (!str) return '';
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', pound: '£', euro: '€', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', trade: '™', reg: '®', copy: '©' };
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return named[e.toLowerCase()] ?? m;
  });
}

const stripTags = s => decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function absUrl(u, base) {
  if (!u || typeof u !== 'string') return '';
  u = decodeEntities(u.trim());
  if (u.startsWith('//')) u = 'https:' + u;
  try { return new URL(u, base).href; } catch { return ''; }
}

// "1,299.00", "1.299,00", "59", 59 -> number
function parseAmount(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return isFinite(raw) && raw > 0 ? raw : null;
  let s = String(raw).replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (/,\d{2}$/.test(s) && !/\.\d{2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); // 1.299,00
  else s = s.replace(/,/g, '');
  const n = parseFloat(s);
  return isFinite(n) && n > 0 ? n : null;
}

function formatPrice(amount, currency) {
  if (!amount) return '';
  const sym = CURRENCY_SYMBOL[currency] || (currency ? currency + ' ' : '£');
  return sym + (Number.isInteger(amount) ? String(amount) : amount.toFixed(2));
}

// Read a stored price string like "£59" / "£25.00" / "€12,50"
function parseStoredPrice(str) {
  if (!str) return null;
  const s = String(str).trim();
  const sym = s.match(/[£€$]/);
  const amount = parseAmount(s);
  if (!amount) return null;
  return { amount, currency: sym ? SYMBOL_CURRENCY[sym[0]] : null };
}

// ---------- extraction ----------

function getMeta(html, names) {
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re1 = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${esc}["'][^>]*?content=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*?(?:property|name|itemprop)=["']${esc}["']`, 'i');
    const m = html.match(re1) || html.match(re2);
    if (m && m[1].trim()) return decodeEntities(m[1].trim());
  }
  return '';
}

function typeIncludes(node, re) {
  const t = node && node['@type'];
  return [].concat(t || []).some(x => re.test(String(x)));
}

// Walk every JSON-LD block (arrays, @graph, nested) and return Product-like nodes.
function findJsonLdProducts(html) {
  const out = [];
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of blocks) {
    const body = block.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
    let json;
    try { json = JSON.parse(body); } catch {
      try { json = JSON.parse(body.replace(/[\u0000-\u001f]+/g, ' ')); } catch { continue; }
    }
    const seen = new Set();
    const walk = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) return node.forEach(n => walk(n, depth + 1));
      if (typeIncludes(node, /Product|ProductGroup|IndividualProduct|Vehicle|Book/i)) out.push(node);
      for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item', 'hasVariant']) {
        if (node[key]) walk(node[key], depth + 1);
      }
    };
    walk(json);
  }
  return out;
}

function offerPrice(offers) {
  const list = [].concat(offers || []);
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const spec = [].concat(o.priceSpecification || [])[0] || {};
    const amount = parseAmount(o.price ?? o.lowPrice ?? spec.price ?? (o.offers && offerPrice(o.offers)?.amount));
    const currency = o.priceCurrency || spec.priceCurrency || (o.offers && offerPrice(o.offers)?.currency) || null;
    if (amount) return { amount, currency: currency ? String(currency).toUpperCase() : null };
  }
  return null;
}

function firstImage(img, base) {
  if (!img) return '';
  if (Array.isArray(img)) { for (const i of img) { const u = firstImage(i, base); if (u) return u; } return ''; }
  if (typeof img === 'object') return absUrl(img.url || img.contentUrl || img['@id'], base);
  return absUrl(img, base);
}

function isJunkImage(u) {
  if (!u) return true;
  const l = u.toLowerCase();
  return /logo|favicon|sprite|placeholder|blank\.gif|spacer|1x1|pixel|\/icons?\//.test(l) || l.startsWith('data:');
}

/**
 * Read product data from a page's HTML. Each field records where it came from.
 * price sources: jsonld / microdata / meta / amazon are "confident"; text is a guess.
 */
function extract(html, pageUrl) {
  const r = { title: '', image: '', amount: null, currency: null, description: '', sources: {} };
  if (!html) return r;
  const host = (() => { try { return new URL(pageUrl).hostname; } catch { return ''; } })();

  // 1. JSON-LD Product
  for (const p of findJsonLdProducts(html)) {
    if (!r.title && p.name) { r.title = stripTags(p.name); r.sources.title = 'jsonld'; }
    if (!r.image) { const i = firstImage(p.image, pageUrl); if (i && !isJunkImage(i)) { r.image = i; r.sources.image = 'jsonld'; } }
    if (!r.amount) {
      const op = offerPrice(p.offers) || offerPrice(p.hasVariant && [].concat(p.hasVariant).map(v => v.offers).flat());
      if (op) { r.amount = op.amount; r.currency = op.currency; r.sources.price = 'jsonld'; }
    }
    if (!r.description && p.description) r.description = stripTags(p.description).slice(0, 300);
  }

  // 2. Amazon (no og tags; data lives in page markup)
  if (/amazon\./i.test(host)) {
    if (!r.title) { const m = html.match(/id=["']productTitle["'][^>]*>([\s\S]*?)<\//i); if (m) { r.title = stripTags(m[1]); r.sources.title = 'amazon'; } }
    if (!r.image) {
      const m = html.match(/data-old-hires=["'](https:\/\/[^"']+)["']/i) || html.match(/"hiRes"\s*:\s*"(https:\/\/[^"]+)"/i) ||
                html.match(/"large"\s*:\s*"(https:\/\/m\.media-amazon\.com[^"]+)"/i) || html.match(/id=["']landingImage["'][^>]*src=["'](https:\/\/[^"']+)["']/i);
      if (m) { r.image = m[1]; r.sources.image = 'amazon'; }
    }
    if (!r.amount) {
      const block = html.match(/id=["'](?:corePrice_feature_div|corePriceDisplay_desktop_feature_div|apex_desktop|corePrice_desktop)["'][\s\S]{0,4000}/i);
      const m = (block && block[0].match(/class=["']a-offscreen["'][^>]*>\s*([£€$])\s*([\d.,]+)/i)) ||
                html.match(/class=["']a-price[^"']*["'][^>]*>\s*<span class=["']a-offscreen["']>\s*([£€$])\s*([\d.,]+)/i);
      if (m) { r.amount = parseAmount(m[2]); r.currency = SYMBOL_CURRENCY[m[1]]; r.sources.price = 'amazon'; }
    }
  }

  // 3. Microdata (itemprop)
  if (!r.amount) {
    const m = html.match(/itemprop=["']price["'][^>]*content=["']([^"']+)["']/i) || html.match(/content=["']([^"']+)["'][^>]*itemprop=["']price["']/i);
    const amount = m && parseAmount(m[1]);
    if (amount) {
      const c = html.match(/itemprop=["']priceCurrency["'][^>]*content=["']([A-Z]{3})["']/i) || html.match(/content=["']([A-Z]{3})["'][^>]*itemprop=["']priceCurrency["']/i);
      r.amount = amount; r.currency = c ? c[1].toUpperCase() : null; r.sources.price = 'microdata';
    }
  }

  // 4. OpenGraph / product meta tags
  if (!r.title) { const t = getMeta(html, ['og:title', 'twitter:title']); if (t) { r.title = t; r.sources.title = 'meta'; } }
  if (!r.image) {
    const i = absUrl(getMeta(html, ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']), pageUrl);
    if (i && !isJunkImage(i)) { r.image = i; r.sources.image = 'meta'; }
  }
  if (!r.amount) {
    const amount = parseAmount(getMeta(html, ['product:price:amount', 'og:price:amount', 'product:sale_price:amount']));
    if (amount) {
      r.amount = amount;
      r.currency = (getMeta(html, ['product:price:currency', 'og:price:currency']) || '').toUpperCase() || null;
      r.sources.price = 'meta';
    }
  }
  if (!r.description) r.description = getMeta(html, ['og:description', 'twitter:description', 'description']).slice(0, 300);

  // 5. Last-resort title + link rel=image_src
  if (!r.title) {
    const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const v = (t && stripTags(t[1])) || (h1 && stripTags(h1[1])) || '';
    if (v) { r.title = v; r.sources.title = t ? 'title-tag' : 'h1'; }
  }
  if (!r.image) {
    const m = html.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i);
    const i = m && absUrl(m[1], pageUrl);
    if (i && !isJunkImage(i)) { r.image = i; r.sources.image = 'link'; }
  }

  // 6. Guess a price from text only if nothing structured exists (marked low confidence)
  if (!r.amount) {
    const m = (r.description + ' ' + r.title).match(/([£€$])\s?(\d[\d,]*(?:\.\d{2})?)/);
    if (m) { r.amount = parseAmount(m[2]); r.currency = SYMBOL_CURRENCY[m[1]]; r.sources.price = 'text'; }
  }

  if (r.title) r.title = cleanTitle(r.title, host);
  if (r.amount && !r.currency) r.currency = 'GBP';
  return r;
}

function cleanTitle(title, host) {
  let t = decodeEntities(title).replace(/\s+/g, ' ').trim();
  t = t.replace(/^Amazon\.[a-z.]+\s*:\s*/i, '').replace(/\s*:\s*Amazon\.[a-z.]+.*$/i, '');
  const brand = (host || '').replace(/^www\d?\.|^m\.|^uk\.|^shop\./, '').split('.')[0];
  for (const sep of [' | ', ' – ', ' — ', ' - ', ' : ']) {
    const parts = t.split(sep);
    if (parts.length > 1) {
      const last = parts[parts.length - 1].toLowerCase();
      if ((brand && last.replace(/\s/g, '').includes(brand.toLowerCase())) || /\b(official|online|store|shop|uk|website)\b/.test(last)) {
        parts.pop(); t = parts.join(sep);
      }
    }
  }
  t = t.replace(/[™®]/g, '').trim();
  return t.length > 120 ? t.slice(0, 117).trim() + '…' : t;
}

function isBlocked(status, html, data) {
  const hasProduct = !!(data && (data.amount || (data.image && data.title && !BLOCK_TITLE_RE.test(data.title))));
  if (hasProduct) return false;
  if ([401, 403, 405, 406, 429, 503, 520, 521, 522, 523, 524, 525, 526].includes(status)) return true;
  const t = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  return BLOCK_TITLE_RE.test(stripTags(t)) || html.length < 500;
}

// ---------- fetching strategies ----------

async function getHtml(url, timeoutMs) {
  const res = await safeFetch(url, { headers: BROWSER_HEADERS, timeoutMs });
  const ct = res.headers.get('content-type') || '';
  const html = /html|xml|text\/plain/i.test(ct) || !ct ? await res.text() : '';
  return { status: res.status, html, finalUrl: res.url || url };
}

// Shopify stores expose /products/<handle>.js (price in pence) even when HTML is slow or bot-checked.
async function tryShopify(url, timeoutMs) {
  const u = new URL(url);
  const m = u.pathname.match(/^(.*\/products\/[^/?#]+)/);
  if (!m) return null;
  const base = `${u.origin}${m[1].replace(/\.(js|json)$/, '')}`;
  const variantId = u.searchParams.get('variant');
  try {
    const res = await safeFetch(base + '.js', { headers: { 'User-Agent': CHROME_UA, 'Accept': 'application/json' }, timeoutMs });
    if (!res.ok) return null;
    const p = await res.json();
    if (!p || !p.title) return null;
    const variant = (variantId && (p.variants || []).find(v => String(v.id) === variantId)) || (p.variants || [])[0];
    const pence = variant ? variant.price : p.price;
    const img = (variant && variant.featured_image && variant.featured_image.src) || p.featured_image || (p.images || [])[0];
    return {
      title: stripTags(p.title), image: absUrl(img, url),
      amount: typeof pence === 'number' ? pence / 100 : parseAmount(pence),
      currency: null, // .js has no currency; filled from page/meta or defaults to GBP
      description: stripTags(p.description || '').slice(0, 300),
      sources: { title: 'shopify', image: 'shopify', price: 'shopify' },
    };
  } catch { return null; }
}

async function tryMicrolink(url) {
  try {
    const res = await safeFetch(`https://api.microlink.io/?url=${encodeURIComponent(url)}&meta=true`, { headers: { 'User-Agent': CHROME_UA }, timeoutMs: 9000 });
    if (!res.ok) return null;
    const j = await res.json();
    if (j.status !== 'success' || !j.data) return null;
    const d = j.data;
    const r = { title: d.title || '', image: d.image?.url || '', amount: null, currency: null, description: d.description || '', sources: {} };
    if (r.title && !BLOCK_TITLE_RE.test(r.title)) r.sources.title = 'microlink'; else r.title = '';
    if (r.image && !isJunkImage(r.image)) r.sources.image = 'microlink'; else r.image = '';
    return r;
  } catch { return null; }
}

function merge(into, from, via) {
  if (!from) return;
  for (const f of ['title', 'image']) {
    if (!into[f] && from[f] && from.sources[f]) { into[f] = from[f]; into.sources[f] = `${from.sources[f]}@${via}`; }
  }
  // A structured price beats a text guess.
  const conf = s => (s && !s.startsWith('text') ? 2 : s ? 1 : 0);
  if (from.amount && conf(from.sources.price) > conf(into.sources.price)) {
    into.amount = from.amount; into.currency = from.currency; into.sources.price = `${from.sources.price}@${via}`;
  } else if (into.amount && !into.currency && from.currency) {
    into.currency = from.currency;
  }
  if (!into.description && from.description) into.description = from.description;
}

const complete = r => r.title && r.image && r.amount && !String(r.sources.price).startsWith('text');

/**
 * Scrape a product URL. Tries, in order, stopping once name+photo+confident price are found:
 * Shopify JSON and the page itself (in parallel), then Microlink for a missing name/photo.
 * Shops that bot-block servers return blocked: true; the in-browser Shop button covers those.
 * @returns {{title,image,price,amount,currency,confidentPrice,description,sources,blocked,finalUrl,tried}}
 */
async function scrape(url, { deadlineMs = 20000, useMicrolink = true } = {}) {
  const started = Date.now();
  const left = () => Math.max(1000, deadlineMs - (Date.now() - started));
  const r = { title: '', image: '', amount: null, currency: null, description: '', sources: {} };
  const tried = [];
  let finalUrl = url;
  let sawBlock = false;

  // Shopify JSON and the normal page fetch run in parallel.
  const [shop, page] = await Promise.all([
    tryShopify(url, Math.min(8000, left())),
    getHtml(url, Math.min(12000, left())).catch(e => ({ error: e.message })),
  ]);
  if (shop) { tried.push('shopify:ok'); merge(r, shop, 'shopify'); }
  if (page.error) tried.push(`chrome:${page.error}`);
  else {
    finalUrl = page.finalUrl;
    const d = extract(page.html, finalUrl);
    const blocked = isBlocked(page.status, page.html, d);
    tried.push(`chrome:${page.status}${blocked ? ':blocked' : ''}`);
    if (blocked) sawBlock = true; else merge(r, d, 'page');
    // Shopify product found via redirect target (e.g. short links)
    if (!shop && finalUrl !== url && /\/products\//.test(finalUrl)) merge(r, await tryShopify(finalUrl, Math.min(6000, left())), 'shopify');
  }

  if (useMicrolink && (!r.title || !r.image) && left() > 3000) {
    const m = await tryMicrolink(finalUrl);
    tried.push(`microlink:${m ? 'ok' : 'fail'}`);
    merge(r, m, 'microlink');
  }

  if (r.amount && !r.currency) r.currency = 'GBP';
  const confidentPrice = !!r.amount && !String(r.sources.price || '').startsWith('text');
  return {
    title: r.title, image: r.image,
    price: formatPrice(r.amount, r.currency), amount: r.amount, currency: r.currency, confidentPrice,
    description: r.description, sources: r.sources,
    blocked: sawBlock && !r.title, finalUrl, tried, ms: Date.now() - started,
  };
}

module.exports = { scrape, extract, parseAmount, parseStoredPrice, formatPrice, cleanTitle, isBlocked, BROWSER_HEADERS };
