const test = require('node:test');
const assert = require('node:assert/strict');
const { priceChange, splitPriceHistory, refreshPrices } = require('../lib/refresh-prices');

const r = (amount, currency = 'GBP', confidentPrice = true) => ({ amount, currency, confidentPrice });

test('priceChange only reports real, confident, same-currency changes', () => {
  assert.equal(priceChange('£59', r(59)), null);          // same number, different format
  assert.equal(priceChange('£59.00', r(59)), null);
  assert.equal(priceChange('£59', r(49.99)), '£49.99');
  assert.equal(priceChange('£59', r(49.99, 'USD')), null); // currency mismatch
  assert.equal(priceChange('£59', r(49, 'GBP', false)), null); // text guess
  assert.equal(priceChange('£59', r(1)), null);            // implausible swing
  assert.equal(priceChange('', r(20)), '£20');             // no stored price yet
  assert.equal(priceChange('£20', null), null);
});

test('splitPriceHistory keeps the user note and reads history', () => {
  const note = 'Size M [PH:{"orig":"£30","prev":"£30","hist":[{"price":"£30","date":1}]}]';
  const { cleanNote, meta } = splitPriceHistory(note);
  assert.equal(cleanNote, 'Size M');
  assert.equal(meta.orig, '£30');
  assert.deepEqual(splitPriceHistory('plain'), { cleanNote: 'plain', meta: null });
});

test('refreshPrices writes only changed prices and skips received items', async () => {
  const rows = [
    { id: 1, name: 'Knife', url: 'https://a/1', price: '£59', note: '', created_at: 5 },
    { id: 2, name: 'Cap', url: 'https://a/2', price: '£25.00', note: 'navy', created_at: 5 },
    { id: 3, name: 'Perfume', url: 'https://a/3', price: '£90', reserved_by: '__RECEIVED__' },
    { id: 4, name: 'Blocked', url: 'https://a/4', price: '£10' },
  ];
  const patches = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'PATCH') { patches.push({ url, body: JSON.parse(opts.body) }); return { ok: true }; }
    return { ok: true, json: async () => rows };
  };
  const prices = { 'https://a/1': r(59), 'https://a/2': r(19.5), 'https://a/4': { confidentPrice: false } };
  const scrapeImpl = async url => { if (url === 'https://a/3') throw new Error('should be skipped'); return prices[url]; };
  const s = await refreshPrices({ supabaseUrl: 'https://db', supabaseKey: 'k', fetchImpl, scrapeImpl });
  assert.equal(s.total, 3);
  assert.equal(s.updated, 1);
  assert.equal(s.verified, 1);
  assert.equal(s.failed, 1);
  assert.equal(patches.length, 1);
  assert.match(patches[0].url, /id=eq\.2$/);
  assert.equal(patches[0].body.price, '£19.50');
  assert.match(patches[0].body.note, /^navy \[PH:/);
  assert.deepEqual(Object.keys(patches[0].body).sort(), ['note', 'price']);
});
