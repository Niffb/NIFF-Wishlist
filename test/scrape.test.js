// Run: npm test  (offline: only the HTML reader and price helpers are tested here)
const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, parseAmount, parseStoredPrice, formatPrice, isBlocked } = require('../lib/scrape');

const page = (head, body = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const ld = obj => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

test('JSON-LD Product inside @graph with currency', () => {
  const html = page(ld({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', name: 'Shop page' },
    { '@type': 'Product', name: 'Pioneer X Alox', image: ['/img/knife.jpg'], offers: { '@type': 'Offer', price: '59.00', priceCurrency: 'GBP' } },
  ] }));
  const r = extract(html, 'https://shop.example.com/p/1');
  assert.equal(r.title, 'Pioneer X Alox');
  assert.equal(r.image, 'https://shop.example.com/img/knife.jpg');
  assert.equal(r.amount, 59);
  assert.equal(r.currency, 'GBP');
  assert.equal(r.sources.price, 'jsonld');
});

test('AggregateOffer lowPrice, array @type and EUR', () => {
  const html = page(ld([{ '@type': ['Product', 'Thing'], name: 'Lamp', image: { url: 'https://cdn.example.com/lamp.png' },
    offers: { '@type': 'AggregateOffer', lowPrice: 1299.5, priceCurrency: 'eur' } }]));
  const r = extract(html, 'https://example.de/lamp');
  assert.equal(r.amount, 1299.5);
  assert.equal(r.currency, 'EUR');
  assert.equal(r.image, 'https://cdn.example.com/lamp.png');
});

test('ProductGroup price comes from its variants', () => {
  const html = page(ld({ '@type': 'ProductGroup', name: 'Cap', hasVariant: [
    { '@type': 'Product', name: 'Cap navy', offers: { price: 25, priceCurrency: 'GBP' } },
  ] }));
  const r = extract(html, 'https://example.com/cap');
  assert.equal(r.title, 'Cap');
  assert.equal(r.amount, 25);
});

test('priceSpecification price', () => {
  const html = page(ld({ '@type': 'Product', name: 'Book', offers: [{ priceSpecification: { price: '8.99', priceCurrency: 'GBP' } }] }));
  assert.equal(extract(html, 'https://example.com/b').amount, 8.99);
});

test('microdata price and currency', () => {
  const html = page('<title>Thing</title>', '<span itemprop="price" content="12.50"></span><meta itemprop="priceCurrency" content="GBP">');
  const r = extract(html, 'https://example.com/t');
  assert.equal(r.amount, 12.5);
  assert.equal(r.sources.price, 'microdata');
});

test('OpenGraph tags (either attribute order) and HTML entities', () => {
  const html = page(`<meta content="Tom &amp; Jerry Mug" property="og:title">
    <meta property="og:image" content="//cdn.example.com/mug.jpg">
    <meta property="product:price:amount" content="14.00"><meta property="product:price:currency" content="GBP">`);
  const r = extract(html, 'https://example.com/mug');
  assert.equal(r.title, 'Tom & Jerry Mug');
  assert.equal(r.image, 'https://cdn.example.com/mug.jpg');
  assert.equal(r.amount, 14);
  assert.equal(r.sources.price, 'meta');
});

test('Amazon page markup', () => {
  const html = page('<title>Amazon.co.uk : Powerbank</title>',
    `<span id="productTitle">  Powerbank 20000mAh 45W  </span>
     <img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/abc._AC_SL1500_.jpg" src="x.jpg">
     <div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">£22.99</span></span></div>`);
  const r = extract(html, 'https://www.amazon.co.uk/dp/B000000000');
  assert.equal(r.title, 'Powerbank 20000mAh 45W');
  assert.equal(r.image, 'https://m.media-amazon.com/images/I/abc._AC_SL1500_.jpg');
  assert.equal(r.amount, 22.99);
  assert.equal(r.sources.price, 'amazon');
});

test('shop name is trimmed from the title', () => {
  const html = page('<meta property="og:title" content="Leather Belt | Allsaints UK">');
  assert.equal(extract(html, 'https://www.allsaints.com/x').title, 'Leather Belt');
});

test('logo images are ignored', () => {
  const html = page('<meta property="og:image" content="https://example.com/static/logo.png"><title>Thing</title>');
  assert.equal(extract(html, 'https://example.com/x').image, '');
});

test('a price in the text is only a low-confidence guess', () => {
  const html = page('<meta name="description" content="Now only £30 while stocks last"><title>Thing</title>');
  const r = extract(html, 'https://example.com/x');
  assert.equal(r.amount, 30);
  assert.equal(r.sources.price, 'text');
});

test('bot-check pages are detected, real pages are not', () => {
  const challenge = page('<title>Just a moment...</title>', '<div>Checking your browser</div>'.repeat(50));
  assert.equal(isBlocked(403, challenge, extract(challenge, 'https://x.com')), true);
  assert.equal(isBlocked(200, challenge, extract(challenge, 'https://x.com')), true);
  // A real product page that merely mentions Cloudflare must not count as blocked
  const real = page(ld({ '@type': 'Product', name: 'Mug', offers: { price: 9, priceCurrency: 'GBP' } }) + '<script src="https://cdnjs.cloudflare.com/x.js"></script>');
  assert.equal(isBlocked(200, real, extract(real, 'https://x.com')), false);
});

test('price helpers', () => {
  assert.equal(parseAmount('1,299.00'), 1299);
  assert.equal(parseAmount('1.299,00'), 1299);
  assert.equal(parseAmount('£59'), 59);
  assert.equal(parseAmount(''), null);
  assert.equal(parseAmount('0'), null);
  assert.deepEqual(parseStoredPrice('£25.00'), { amount: 25, currency: 'GBP' });
  assert.deepEqual(parseStoredPrice('€12,50'), { amount: 12.5, currency: 'EUR' });
  assert.equal(formatPrice(59, 'GBP'), '£59');
  assert.equal(formatPrice(22.9, 'GBP'), '£22.90');
  assert.equal(formatPrice(10, 'USD'), '$10');
});
