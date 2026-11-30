// Source of the "+ Niff's wishlist" bookmarklet. app.js fetches this file and turns it into
// the bookmark link (replacing __ORIGIN__). Runs on a shop's product page in your own browser.
(() => {
  const q = s => document.querySelector(s);
  const meta = n => (q(`meta[property="${n}"]`) || q(`meta[name="${n}"]`) || q(`meta[itemprop="${n}"]`))?.content;
  let ld = {};
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const walk = o => {
        if (!o || ld.name) return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (o['@graph']) walk(o['@graph']);
        if (/Product/.test([].concat(o['@type']).join())) ld = o;
      };
      walk(JSON.parse(s.textContent));
    } catch (e) {}
  }
  const pick = x => Array.isArray(x) ? pick(x[0]) : (x && typeof x === 'object' ? x.url || x.contentUrl : x);
  let img = pick(ld.image) || meta('og:image') || meta('twitter:image') || q('link[rel="image_src"]')?.href ||
    q('#landingImage')?.getAttribute('data-old-hires') || q('#landingImage')?.src;
  if (!img) {
    let best = 0;
    for (const g of document.images) {
      const area = g.naturalWidth * g.naturalHeight;
      if (g.naturalWidth >= 200 && area > best) { best = area; img = g.currentSrc || g.src; }
    }
  }
  if (img) img = new URL(img, location.href).href;
  const variants = [].concat(ld.hasVariant || []).map(v => v.offers).filter(Boolean);
  const offer = [].concat(ld.offers || variants[0] || [])[0] || {};
  let amount = offer.price || offer.lowPrice || (offer.priceSpecification || {}).price ||
    meta('product:price:amount') || meta('og:price:amount') || q('[itemprop="price"]')?.getAttribute('content');
  let currency = offer.priceCurrency || meta('product:price:currency') || meta('og:price:currency') || 'GBP';
  let price = amount ? (({ GBP: '£', EUR: '€', USD: '$' })[currency] || currency + ' ') + amount : '';
  if (!price) price = (q('#corePrice_feature_div .a-offscreen') || q('.a-price .a-offscreen'))?.textContent.trim() || '';
  const name = ld.name || meta('og:title') || q('#productTitle')?.innerText || q('h1')?.innerText || document.title;
  const data = { u: location.href, n: (name || '').trim().slice(0, 150), i: img || '', p: price };
  const target = '__ORIGIN__/#add=' + encodeURIComponent(JSON.stringify(data));
  if (!window.open(target, '_blank')) location.href = target;
})();
