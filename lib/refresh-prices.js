// Daily price check (Vercel Cron -> /api/refresh-prices, or the admin "Refresh prices" button).
// Only writes a new price when it is confident, in the same currency, and actually different.
const { scrape, parseStoredPrice, formatPrice } = require('./scrape');

const CONCURRENCY = 4;
const DEADLINE_MS = 50000; // stay under the function's 60s maxDuration

// Price history lives in the note as "[PH:{orig,prev,hist}]" (read by app.js).
function splitPriceHistory(note) {
  const text = note || '';
  const idx = text.indexOf('[PH:');
  if (idx === -1) return { cleanNote: text, meta: null };
  const after = text.substring(idx + 4);
  let depth = 0;
  for (let i = 0; i < after.length; i++) {
    if (after[i] === '{') depth++;
    else if (after[i] === '}' && --depth === 0 && after[i + 1] === ']') {
      try {
        const meta = JSON.parse(after.substring(0, i + 1));
        return { cleanNote: (text.substring(0, idx) + text.substring(idx + 4 + i + 2)).trim(), meta };
      } catch { break; }
    }
  }
  return { cleanNote: text, meta: null };
}

// Decide whether a scrape result should replace the stored price. Exported for tests.
function priceChange(storedPrice, result) {
  if (!result || !result.confidentPrice || !result.amount) return null;
  const old = parseStoredPrice(storedPrice);
  if (old) {
    if (old.currency && result.currency && old.currency !== result.currency) return null; // e.g. US page for a UK item
    if (Math.abs(old.amount - result.amount) < 0.005) return null; // "£59" vs "£59.00" is not a change
    // Guard against obviously wrong reads (e.g. a bundle or a "from £1" price): ignore >5x swings
    if (result.amount > old.amount * 5 || result.amount < old.amount / 5) return null;
  }
  return formatPrice(result.amount, result.currency || (old && old.currency) || 'GBP');
}

async function refreshPrices({ supabaseUrl, supabaseKey, fetchImpl = fetch, scrapeImpl = scrape }) {
  const started = Date.now();
  const headers = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' };
  const res = await fetchImpl(`${supabaseUrl}/rest/v1/wishlist?select=*`, { headers });
  if (!res.ok) return { error: `Could not load items (${res.status})` };
  const items = (await res.json()).filter(i => i.url && !i.is_received && i.reserved_by !== '__RECEIVED__');

  const summary = { total: items.length, updated: 0, verified: 0, failed: 0, skipped: 0, changes: [] };
  const queue = [...items];
  const now = Date.now();

  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      if (Date.now() - started > DEADLINE_MS) { summary.skipped++; continue; }
      try {
        const left = DEADLINE_MS - (Date.now() - started);
        const r = await scrapeImpl(item.url, { deadlineMs: Math.max(3000, Math.min(15000, left)), useMicrolink: false });
        if (!r.confidentPrice) { summary.failed++; continue; }
        const newPrice = priceChange(item.price, r);
        if (!newPrice) { summary.verified++; continue; }
        const { cleanNote, meta } = splitPriceHistory(item.note);
        const hist = Array.isArray(meta?.hist) ? meta.hist : [];
        if (hist.length === 0 && item.price) hist.push({ price: item.price, date: item.created_at || now });
        hist.push({ price: newPrice, date: now });
        const ph = { orig: meta?.orig || item.price || newPrice, prev: item.price || '', hist };
        const updates = { price: newPrice, note: `${cleanNote} [PH:${JSON.stringify(ph)}]`.trim() };
        const patch = await fetchImpl(`${supabaseUrl}/rest/v1/wishlist?id=eq.${encodeURIComponent(item.id)}`, {
          method: 'PATCH', headers, body: JSON.stringify(updates),
        });
        if (patch.ok) {
          summary.updated++;
          summary.changes.push({ name: item.name, from: item.price, to: newPrice });
        } else {
          summary.failed++;
          console.warn(`[prices] save failed for "${item.name}": ${patch.status}`);
        }
      } catch (err) {
        summary.failed++;
        console.warn(`[prices] could not check "${item.name}": ${err.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  summary.ms = Date.now() - started;
  console.log('[prices] done', JSON.stringify(summary));
  return summary;
}

module.exports = { refreshPrices, priceChange, splitPriceHistory };
