// SSRF-safe fetch: only public http(s) hosts, checked at connect time (no DNS rebinding).
// Copied from the Livs Wishlist scraper.
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { pipeline, PassThrough } = require('stream');

const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

// Allow-list of public addresses. Anything outside it (private, loopback, link-local,
// CGNAT, multicast, IPv4-mapped/compatible/NAT64 IPv6, ULA, site-local...) is refused.
const blockedV4 = new net.BlockList();
for (const [net4, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blockedV4.addSubnet(net4, prefix, 'ipv4');

const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new net.BlockList();
for (const [net6, prefix] of [
  ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], // Teredo, documentation, 6to4 (embed IPv4)
]) blockedV6.addSubnet(net6, prefix, 'ipv6');

function isPublicIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !blockedV4.check(ip, 'ipv4');
  if (family === 6) return globalV6.check(ip, 'ipv6') && !blockedV6.check(ip, 'ipv6');
  return false;
}

// Runs inside the socket connect, so the address checked is the address used (no DNS rebinding).
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return callback(err);
    const bad = addrs.find(a => !isPublicIp(a.address));
    if (bad || addrs.length === 0) return callback(new Error('Host not allowed'));
    if (options.all) return callback(null, addrs);
    callback(null, addrs[0].address, addrs[0].family);
  });
}

// Cheap up-front check for a clear 400; the real enforcement is safeLookup at connect time.
async function assertPublicUrl(urlStr) {
  const u = new URL(urlStr);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new Error('Host not allowed');
  } else {
    const addrs = await dns.promises.lookup(host, { all: true });
    if (addrs.length === 0 || addrs.some(a => !isPublicIp(a.address))) throw new Error('Host not allowed');
  }
  return u;
}

function requestOnce(urlStr, headers, signal) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    // IP literals skip DNS lookup entirely, so check them here.
    if (net.isIP(host) && !isPublicIp(host)) return reject(new Error('Host not allowed'));
    const lib = u.protocol === 'https:' ? https : http;
    // `signal` carries the overall deadline: aborting it destroys the request and its response.
    const req = lib.get(u, {
      headers: { 'Accept-Encoding': 'gzip, deflate, br', ...headers },
      lookup: safeLookup,
      signal,
    }, res => {
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      const decoder = enc === 'gzip' ? zlib.createGunzip()
        : enc === 'deflate' ? zlib.createInflate()
        : enc === 'br' ? zlib.createBrotliDecompress()
        : new PassThrough();
      const chunks = [];
      let size = 0;
      decoder.on('data', c => {
        size += c.length;
        if (size > MAX_BODY_BYTES) { decoder.destroy(new Error('Response too large')); return; }
        chunks.push(c);
      });
      // pipeline settles on end, error, abort or truncation, so this promise always settles.
      pipeline(res, decoder, err => {
        if (err) return reject(err);
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: name => res.headers[name.toLowerCase()] ?? null },
          text: async () => body,
          json: async () => JSON.parse(body),
        });
      });
    });
    req.on('error', reject);
  });
}

// fetch-like GET that follows redirects itself; every hop goes through safeLookup.
async function safeFetch(urlStr, options = {}) {
  // One deadline for the whole request, including every redirect hop and the body download.
  const signal = AbortSignal.timeout(options.timeoutMs || FETCH_TIMEOUT_MS);
  let current = urlStr;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed');
    const res = await requestOnce(current, options.headers || {}, signal);
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }
    res.url = current;
    return res;
  }
  throw new Error('Too many redirects');
}

module.exports = { safeFetch, assertPublicUrl, isPublicIp };
