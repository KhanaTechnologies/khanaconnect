/**
 * Guard for server-side fetches of URLs that a tenant controls (product image URLs, etc.).
 *
 * Without it the API can be pointed at internal addresses (127.0.0.1, 10.x, 169.254.169.254
 * cloud metadata, other Render services) and the response relayed back to the attacker:
 * server-side request forgery (SSRF).
 *
 * - Only http(s) on the default ports, no user:pass@ in the URL.
 * - The host is resolved and every address must be public. The check runs inside the
 *   socket's DNS lookup, so a DNS answer that changes between check and connect
 *   (rebinding) is caught too.
 * - Redirects are not followed (a public URL could redirect to an internal one).
 */
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96],
  ['2001:db8::', 32], ['2002::', 16], ['100::', 64],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));

function isPublicIp(ip) {
  const family = net.isIP(ip);
  if (!family) return false;
  if (family === 6) {
    // IPv4-mapped (::ffff:10.0.0.1) → judge the embedded IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return isPublicIp(mapped[1]);
    return !blocked.check(ip, 'ipv6');
  }
  return !blocked.check(ip, 'ipv4');
}

function urlError(message) {
  const err = new Error(message);
  err.code = 'UNSAFE_URL';
  err.status = 400;
  return err;
}

/** Parse and check the URL's shape (scheme, port, credentials, literal IPs). Returns a URL. */
function assertSafeUrlShape(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw urlError('Invalid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw urlError('Only http(s) URLs are allowed');
  if (u.username || u.password) throw urlError('URLs with credentials are not allowed');
  if (u.port && !['80', '443'].includes(u.port)) throw urlError('Only default ports are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw urlError('URL has no host');
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw urlError('Internal hosts are not allowed');
  if (net.isIP(host) && !isPublicIp(host)) throw urlError('Private addresses are not allowed');
  return u;
}

/** dns.lookup replacement used by the sockets: refuses non-public answers. */
function safeLookup(hostname, options, callback) {
  const opts = typeof options === 'function' ? {} : options || {};
  const cb = typeof options === 'function' ? options : callback;
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: opts.family || 4 }];
    if (!list.length || list.some((a) => !isPublicIp(a.address))) {
      return cb(urlError(`Refusing to connect to a non-public address for ${hostname}`));
    }
    if (opts.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

const httpAgent = new http.Agent({ lookup: safeLookup });
const httpsAgent = new https.Agent({ lookup: safeLookup });

/**
 * axios.get for a tenant-supplied URL.
 * @param {import('axios').AxiosStatic} axios
 * @param {string} url
 * @param {object} [options] extra axios options (responseType, timeout, maxContentLength...)
 */
async function safeAxiosGet(axios, url, options = {}) {
  const u = assertSafeUrlShape(url);
  return axios.get(u.toString(), {
    timeout: 20000,
    ...options,
    maxRedirects: 0,
    proxy: false,
    httpAgent,
    httpsAgent,
  });
}

module.exports = { isPublicIp, assertSafeUrlShape, safeLookup, safeAxiosGet };
