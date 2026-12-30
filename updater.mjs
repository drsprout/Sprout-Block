// Builds uk-tv-ads.txt (AdGuard browser extension/app) and uk-tv-dns.txt (AdGuard Home), and keeps them current. No dependencies; needs Node 18+.
//   node updater.mjs          check every minute and serve the list on http://127.0.0.1:8765/uk-tv-ads.txt
//   node updater.mjs --once   check once and exit
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LIST = path.join(DIR, 'uk-tv-ads.txt');
const CUSTOM = path.join(DIR, 'rules', 'custom.txt');
const DNS_LIST = path.join(DIR, 'uk-tv-dns.txt');
const DNS_CUSTOM = path.join(DIR, 'rules', 'dns.txt');
const STATE = path.join(DIR, 'state.json'); // last good rules; safe to publish
const ETAGS = path.join(DIR, 'etags.json'); // download markers; local only
const LOG = path.join(DIR, 'updater.log');
const INTERVAL = 60_000;
const PORT = 8765;

const ITV_PLAYER = 'https://player-stable-endpoint.prd.mp.itv.com/dotcom/desktop';
const ADGUARD_BASE = 'https://filters.adtidy.org/extension/chromium/filters/2.txt';

const HAGEZI_ULTIMATE = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/ultimate.txt';

export const UK_DOMAINS = [
  'itv.com', 'channel4.com', 'channel5.com', 'my5.tv', 'stv.tv', 'u.co.uk',
  'uktvplay.co.uk', 'uktvplay.uktv.co.uk', 'nowtv.com', 'sky.com', 's4c.cymru',
];

// Code our ITVX rules rely on. If any goes missing, the rules need a human to look at them.
export const ITV_ANCHORS = {
  'ad break list': 'Playlist.ContentBreaks',
  'ad break entries': '.TimeCode',
  'ad-blocker check': 'adBlockingDetection',
  'pause advert': '.PauseAd',
};
export const missingAnchors = (js) =>
  Object.entries(ITV_ANCHORS).filter(([, s]) => !js.includes(s)).map(([name]) => name);

const isUk = (d) => UK_DOMAINS.some((u) => d === u || d.endsWith('.' + u));

/** Domains a rule is limited to, or null when it is not limited to any. */
function ruleDomains(rule) {
  const cosmetic = rule.match(/^([^\s/|@#$]+?)#@?[%$?]*#/);
  if (cosmetic) return cosmetic[1].split(',');
  const option = rule.match(/[$,]domain=([^,\s]+)/);
  if (option) return option[1].split('|');
  const host = rule.match(/^(?:@@)?\|\|([a-z0-9.-]+)[\^/]/);
  return host ? [host[1]] : null;
}

/** AdGuard Base rules that mainly concern UK services. Raw JavaScript is never copied. */
export function pickUkRules(text) {
  const out = new Set();
  for (const raw of text.split('\n')) {
    const rule = raw.trim();
    if (!rule || rule.startsWith('!')) continue;
    if (/#@?%#/.test(rule) && !/#@?%#\/\/scriptlet\(/.test(rule)) continue;
    const domains = ruleDomains(rule);
    if (domains && domains.length <= 12 && domains.some(isUk)) out.add(rule);
  }
  return [...out];
}

/** Advert hosts of UK services from HaGeZi Ultimate. Only names that say they are adverts, never whole services. */
export function pickUkDnsRules(text) {
  const services = [...UK_DOMAINS, 'skymedia.co.uk', 'uktvapi.co.uk'];
  return [...new Set(text.split('\n').map((l) => l.trim()).filter((rule) => {
    const host = rule.match(/^\|\|([a-z0-9.-]+)\^$/)?.[1];
    const service = host && services.find((s) => host.endsWith('.' + s));
    if (!service) return false;
    return host.slice(0, -service.length).split('.').some((label) => /^(ads?|anno|adproxy|[a-z0-9]{1,5}ads)$/.test(label));
  }))].sort();
}

export function buildDnsList({ custom, upstream, stamp }) {
  return [
    '! Title: UK TV Ads - DNS (ITVX, Channel 4, 5, U, Sky)',
    '! Description: Advert servers of UK streaming services, for AdGuard Home.',
    `! TimeUpdated: ${stamp}`,
    '! Expires: 1 hour',
    '!',
    custom.trim(),
    '',
    '! ===== From HaGeZi Ultimate (GPL-3.0, github.com/hagezi/dns-blocklists) =====',
    ...upstream,
    '',
  ].join('\n');
}

export function buildList({ custom, upstream, player, missing, stamp }) {
  return [
    '! Title: UK TV Ads (ITVX, Channel 4, 5, STV, U and more)',
    '! Description: Blocks adverts on UK streaming sites. Keep the AdGuard Base filter on as well.',
    `! Version: ${stamp.replace(/\D/g, '').slice(0, 14)}`,
    `! TimeUpdated: ${stamp}`,
    '! Expires: 1 hour',
    `! ITVX player checked: ${player || 'unknown'}`,
    ...(missing?.length ? [`! WARNING: ITVX player changed, rules may need work: ${missing.join(', ')}`] : []),
    '!',
    custom.trim(),
    '',
    '! ===== From AdGuard Base filter (GPL-3.0, github.com/AdguardTeam/AdguardFilters) =====',
    ...upstream,
    '',
  ].join('\n');
}

const log = (msg) => {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG, line + '\n');
};
const get = (url, opts = {}) => fetch(url, { signal: AbortSignal.timeout(30_000), ...opts });
const writeAtomic = (file, text) => {
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
};

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
};
/** Writes a list unless only its timestamps would change. */
function writeList(file, text) {
  const body = (s) => s.replace(/^! (Version|TimeUpdated):.*\n/gm, '');
  if (fs.existsSync(file) && body(fs.readFileSync(file, 'utf8').replace(/\r/g, '')) === body(text)) return;
  writeAtomic(file, text);
  log(`List updated: ${path.basename(file)}`);
}

async function checkItv(state) {
  const head = await get(ITV_PLAYER, { method: 'HEAD', redirect: 'manual' });
  const location = head.headers.get('location');
  if (!location) throw new Error(`ITVX player: expected a redirect, got HTTP ${head.status}`);
  if (location === state.playerUrl) return;
  const url = new URL(location, ITV_PLAYER);
  if (!url.hostname.endsWith('.itv.com')) throw new Error(`ITVX player: unexpected host ${url.hostname}`);
  const res = await get(url);
  const js = await res.text();
  if (!res.ok || js.length < 200_000) throw new Error(`ITVX player: bad download (HTTP ${res.status}, ${js.length} chars)`);
  state.playerUrl = location;
  state.player = location.match(/\/([\d.]+)\//)?.[1] ?? location;
  state.missing = missingAnchors(js);
  log(`ITVX player is now ${state.player}. ` +
    (state.missing.length ? `NEEDS ATTENTION, not found: ${state.missing.join(', ')}` : 'Everything the rules rely on is still there.'));
}

async function checkUpstream(state, etags) {
  const res = await get(ADGUARD_BASE, { headers: etags.adguard && state.upstream.length ? { 'If-None-Match': etags.adguard } : {} });
  if (res.status === 304) return;
  const text = await res.text();
  if (!res.ok || !text.includes('! Title: AdGuard Base filter')) throw new Error(`AdGuard Base: bad download (HTTP ${res.status})`);
  const rules = pickUkRules(text);
  if (!rules.length) throw new Error('AdGuard Base: no UK rules found, keeping the previous ones');
  const old = new Set(state.upstream);
  const added = rules.filter((r) => !old.has(r));
  const removed = [...old].filter((r) => !rules.includes(r));
  if (added.length || removed.length) log(`AdGuard Base: ${added.length} UK rules added, ${removed.length} removed`);
  state.upstream = rules;
  etags.adguard = res.headers.get('etag');
}

async function checkDns(state, etags) {
  const res = await get(HAGEZI_ULTIMATE, { headers: etags.hagezi && state.dns.length ? { 'If-None-Match': etags.hagezi } : {} });
  if (res.status === 304) return;
  const text = await res.text();
  if (!res.ok || text.length < 1_000_000) throw new Error(`HaGeZi: bad download (HTTP ${res.status}, ${text.length} chars)`);
  const rules = pickUkDnsRules(text);
  if (!rules.length) throw new Error('HaGeZi: no UK hosts found, keeping the previous ones');
  if (rules.join() !== state.dns.join()) log(`HaGeZi: UK advert hosts went from ${state.dns.length} to ${rules.length}`);
  state.dns = rules;
  etags.hagezi = res.headers.get('etag');
}

export async function runOnce() {
  const { playerUrl, player, missing, upstream = [], dns = [] } = readJson(STATE);
  const state = { playerUrl, player, missing, upstream, dns };
  const etags = readJson(ETAGS);
  // A failed source keeps its last good data and is retried next time.
  const results = await Promise.allSettled([checkItv(state), checkUpstream(state, etags), checkDns(state, etags)]);
  const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  errors.forEach((e) => log(`ERROR ${e}`));

  // Never publish a list with a whole source missing.
  if (!state.upstream.length || !state.dns.length) return errors;
  const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r/g, '');
  const stamp = new Date().toISOString();
  writeList(LIST, buildList({ custom: read(CUSTOM), upstream: state.upstream, player: state.player, missing: state.missing, stamp }));
  writeList(DNS_LIST, buildDnsList({ custom: read(DNS_CUSTOM), upstream: state.dns, stamp }));
  writeAtomic(STATE, JSON.stringify(state, null, 1) + '\n');
  writeAtomic(ETAGS, JSON.stringify(etags));
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--once')) {
    process.exitCode = (await runOnce()).length ? 1 : 0;
  } else {
    http.createServer((req, res) => {
      const file = { '/uk-tv-ads.txt': LIST, '/uk-tv-dns.txt': DNS_LIST }[req.url.split('?')[0]];
      if (!file || !fs.existsSync(file)) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(file));
    }).on('error', (e) => { log(`ERROR ${e.message}`); process.exit(1); })
      .listen(PORT, '127.0.0.1', () => log(`Serving http://127.0.0.1:${PORT}/uk-tv-ads.txt`));
    for (;;) {
      await runOnce().catch((e) => log(`ERROR ${e.message}`));
      await new Promise((r) => setTimeout(r, INTERVAL));
    }
  }
}
