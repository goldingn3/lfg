import express from 'express';
import cors from 'cors';
import fetch from 'node-fetch';

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());
app.use(express.static('public')); // serve frontend HTML from /public folder

// ─── API ENDPOINTS ───────────────────────────────────────────────────────────
const DEDUST = 'https://api.dedust.io/v2';
const STON   = 'https://api.ston.fi/v1';
const TONAPI = 'https://tonapi.io/v2';
const GECKO  = 'https://api.geckoterminal.com/api/v2';

const TIMEOUT_MS = 15000;

async function apiFetch(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    clearTimeout(timer);
    console.warn('[fetch fail]', url.split('?')[0], e.message);
    return null;
  }
}

// ─── CACHE ───────────────────────────────────────────────────────────────────
const cache = {
  tonPrice:   { data: null, ts: 0, ttl: 60_000 },
  pairs:      { data: null, ts: 0, ttl: 30_000 },
  enriched:   { data: {}, ts: 0, ttl: 60_000 },
  charts:     new Map(), // key → { data, ts }
  trades:     new Map(), // address → { data, ts }
};
const CHART_TTL  = 30_000;
const TRADES_TTL = 15_000;

function isFresh(entry) {
  return entry.data !== null && (Date.now() - entry.ts) < entry.ttl;
}

// ─── TON PRICE ───────────────────────────────────────────────────────────────
async function fetchTonPrice() {
  let price = 0;
  const d = await apiFetch(`${TONAPI}/rates?tokens=ton&currencies=usd`);
  if (d?.rates?.TON?.prices?.USD) price = +d.rates.TON.prices.USD;
  if (!price) {
    const cg = await apiFetch('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd');
    if (cg?.['the-open-network']?.usd) price = cg['the-open-network'].usd;
  }
  return price || 5.5;
}

// ─── DEDUST ──────────────────────────────────────────────────────────────────
async function fetchDeDust(tonPrice) {
  const raw = await apiFetch(`${DEDUST}/pools`);
  if (!raw || !Array.isArray(raw)) return [];
  const results = [];
  for (const p of raw) {
    try {
      if (!p.assets?.length === 2 || !p.reserves?.length === 2) continue;
      const a0 = p.assets[0], a1 = p.assets[1];
      const ns = a0.type === 'native' ? 0 : (a1.type === 'native' ? 1 : -1);
      if (ns === -1) continue;
      const jAsset = p.assets[1 - ns];
      const meta = jAsset.metadata;
      if (!meta?.symbol) continue;
      const tonRes = parseFloat(p.reserves[ns]) || 0;
      const jRes   = parseFloat(p.reserves[1 - ns]) || 0;
      if (tonRes < 1e6 || jRes < 1) continue;
      const dec    = +meta.decimals || 9;
      const tonFmt = tonRes / 1e9;
      const jFmt   = jRes / Math.pow(10, dec);
      if (!jFmt) continue;
      const priceInTon = tonFmt / jFmt;
      const priceUsd   = priceInTon * tonPrice;
      if (!isFinite(priceUsd) || priceUsd <= 0 || priceUsd > 1e12) continue;
      const liquidity  = tonFmt * 2 * tonPrice;
      const vol24h     = (parseFloat(p.stats?.volume?.[0]) || 0) / 1e9 * tonPrice;
      results.push({
        id: p.address, source: 'dedust', dex: 'dedust',
        name: meta.symbol, base: meta.symbol, quote: 'TON',
        baseAddress: jAsset.address || '', pairAddress: p.address,
        logoUrl: meta.image || meta.logo || meta.icon || meta.image_url || null,
        priceUsd, priceInTon, liquidity, volume24h: vol24h, mcap: 0,
        change5m: null, change1h: null, change6h: null, change24h: null,
        poolType: p.type || 'volatile', tradeFee: p.tradeFee || '0.25',
      });
    } catch {}
  }
  return results;
}

// ─── STON.fi ─────────────────────────────────────────────────────────────────
async function fetchSton(tonPrice) {
  const [assetsResp, poolsResp] = await Promise.all([
    apiFetch(`${STON}/assets`),
    apiFetch(`${STON}/pools`),
  ]);
  if (!poolsResp?.pool_list || !assetsResp?.asset_list) return [];

  const amap = {};
  for (const a of assetsResp.asset_list) {
    if (a.contract_address) amap[a.contract_address] = a;
    if (a.kind === 'Ton' || a.symbol === 'TON') amap['ton'] = a;
  }
  const TON_ADDR = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
  const results = [];
  for (const p of poolsResp.pool_list) {
    try {
      const a0 = amap[p.token0_address];
      const a1 = amap[p.token1_address];
      const t0isTon = p.token0_address === TON_ADDR || (a0?.kind === 'Ton');
      const t1isTon = p.token1_address === TON_ADDR || (a1?.kind === 'Ton');
      if (!t0isTon && !t1isTon) continue;
      const jAsset = t0isTon ? a1 : a0;
      const qAsset = t0isTon ? a0 : a1;
      if (!jAsset?.symbol) continue;
      const priceUsd = parseFloat(jAsset.dex_usd_price || jAsset.default_price_usd) || 0;
      const liq = parseFloat(p.lp_total_supply_usd) || 0;
      const vol = parseFloat(p.stats?.volume_usd) || 0;
      if (priceUsd <= 0 && liq < 1) continue;
      const c24 = parseFloat(jAsset.price_change_24h) || null;
      results.push({
        id: 'ston_' + p.address, source: 'ston', dex: 'ston.fi',
        name: jAsset.symbol, base: jAsset.symbol, quote: qAsset?.symbol || 'TON',
        baseAddress: jAsset.contract_address || '', pairAddress: p.address,
        logoUrl: jAsset.image || jAsset.image_url || jAsset.icon || jAsset.logo_url || null,
        priceUsd, priceInTon: tonPrice > 0 ? priceUsd / tonPrice : 0,
        liquidity: liq, volume24h: vol, mcap: 0,
        change5m: null, change1h: null, change6h: null, change24h: c24,
        poolType: 'volatile', tradeFee: '0.3',
      });
    } catch {}
  }
  return results;
}

// ─── GECKO ENRICH ────────────────────────────────────────────────────────────
async function enrichWithGecko(pairs) {
  const top = [...pairs].sort((a, b) => b.liquidity - a.liquidity).slice(0, 100);
  const addrs = top.map(p => p.pairAddress).filter(Boolean);
  if (!addrs.length) return;

  const batches = [];
  for (let i = 0; i < addrs.length; i += 30) batches.push(addrs.slice(i, i + 30));

  // ALL batches in parallel
  await Promise.allSettled(batches.map(async batch => {
    const d = await apiFetch(`${GECKO}/networks/ton/pools/multi/${batch.join(',')}`);
    const list = d?.data || [];
    list.forEach(pool => {
      const attr = pool.attributes || {};
      const addr = attr.address || '';
      const pair = pairs.find(p => p.pairAddress === addr);
      if (!pair) return;
      const ch = attr.price_change_percentage || {};
      if (ch.m5  != null) pair.change5m  = parseFloat(ch.m5);
      if (ch.h1  != null) pair.change1h  = parseFloat(ch.h1);
      if (ch.h6  != null) pair.change6h  = parseFloat(ch.h6);
      if (ch.h24 != null) pair.change24h = parseFloat(ch.h24);
      if (attr.volume_usd?.h24)  pair.volume24h = parseFloat(attr.volume_usd.h24);
      if (attr.reserve_in_usd)   pair.liquidity = parseFloat(attr.reserve_in_usd);
    });
  }));
}

// ─── LOGO ENRICH ─────────────────────────────────────────────────────────────
async function enrichLogos(pairs) {
  const missing = pairs.filter(p => !p.logoUrl && p.baseAddress).slice(0, 60);
  const batches = [];
  for (let i = 0; i < missing.length; i += 10) batches.push(missing.slice(i, i + 10));

  await Promise.allSettled(batches.map(batch =>
    Promise.allSettled(batch.map(async p => {
      const d = await apiFetch(`${TONAPI}/jettons/${encodeURIComponent(p.baseAddress)}`);
      const img = d?.metadata?.image || d?.image?.url || d?.preview || null;
      if (img) p.logoUrl = img;
    }))
  ));
}

// ─── MAIN CACHE REFRESH ──────────────────────────────────────────────────────
let isRefreshing = false;

async function refreshPairs() {
  if (isRefreshing) return;
  isRefreshing = true;
  const start = Date.now();
  console.log('[cache] Refreshing pairs...');
  try {
    // All 3 in parallel
    const [tonPrice, , ] = await Promise.all([
      fetchTonPrice().then(p => { cache.tonPrice.data = p; cache.tonPrice.ts = Date.now(); return p; }),
      Promise.resolve(), Promise.resolve()
    ]);

    const [dd, st] = await Promise.all([
      fetchDeDust(tonPrice),
      fetchSton(tonPrice),
    ]);

    let pairs = [...dd, ...st].filter(p => p.liquidity > 5 || p.volume24h > 1);

    // Enrich in parallel
    await Promise.allSettled([
      enrichWithGecko(pairs),
      enrichLogos(pairs),
    ]);

    cache.pairs.data = pairs;
    cache.pairs.ts = Date.now();
    console.log(`[cache] Done: ${pairs.length} pairs in ${Date.now() - start}ms`);
  } catch (e) {
    console.error('[cache] Refresh error:', e.message);
  }
  isRefreshing = false;
}

// ─── CHART CACHE ─────────────────────────────────────────────────────────────
async function getChart(address, period, agg, limit) {
  const key = `${address}|${period}|${agg}|${limit}`;
  const cached = cache.charts.get(key);
  if (cached && Date.now() - cached.ts < CHART_TTL) return cached.data;

  const tryFetch = async (p, a, l, dir = 'base') => {
    const url = `${GECKO}/networks/ton/pools/${address}/ohlcv/${p}?aggregate=${a}&limit=${l}&currency=usd&token=${dir}`;
    const d = await apiFetch(url);
    const raw = d?.data?.attributes?.ohlcv_list;
    if (!raw || raw.length < 2) return null;
    const map = new Map();
    raw.forEach(([t, o, h, l2, c, v]) => { if (!map.has(t)) map.set(t, { t: t * 1000, o: +o, h: +h, l: +l2, c: +c, v: +v }); });
    const result = [...map.values()].sort((a2, b) => a2.t - b.t);
    return result.length >= 2 ? result : null;
  };

  // All strategies in parallel
  const results = await Promise.allSettled([
    tryFetch(period, agg, limit, 'base'),
    tryFetch(period, agg, limit, 'quote'),
    period === 'minute' && agg > 1 ? tryFetch('minute', 1, 500, 'base') : Promise.resolve(null),
    period !== 'day'               ? tryFetch('day', 1, 365, 'base')    : Promise.resolve(null),
  ]);

  let data = null;
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value?.length >= 2) { data = r.value; break; }
  }

  if (data) cache.charts.set(key, { data, ts: Date.now() });
  return data;
}

// ─── TRADES CACHE ────────────────────────────────────────────────────────────
async function getTrades(address, source) {
  const cached = cache.trades.get(address);
  if (cached && Date.now() - cached.ts < TRADES_TTL) return cached.data;

  const results = await Promise.allSettled([
    apiFetch(`${GECKO}/networks/ton/pools/${address}/trades?limit=100`),
    source === 'dedust' ? apiFetch(`${DEDUST}/pools/${address}/trades`) : Promise.resolve(null),
  ]);

  const data = { gecko: null, dedust: null };
  if (results[0].status === 'fulfilled') data.gecko = results[0].value;
  if (results[1].status === 'fulfilled') data.dedust = results[1].value;

  cache.trades.set(address, { data, ts: Date.now() });
  return data;
}

// ─── HTTP ROUTES ─────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    pairs: cache.pairs.data?.length || 0,
    pairsAge: cache.pairs.ts ? Math.round((Date.now() - cache.pairs.ts) / 1000) + 's' : 'never',
    tonPrice: cache.tonPrice.data,
  });
});

// All pairs — instant from cache
app.get('/api/pairs', async (req, res) => {
  if (!isFresh(cache.pairs)) {
    // First request — refresh now and wait
    await refreshPairs();
  }
  res.json({
    pairs: cache.pairs.data || [],
    tonPrice: cache.tonPrice.data || 5.5,
    updatedAt: cache.pairs.ts,
  });
});

// TON price
app.get('/api/price', async (req, res) => {
  if (!isFresh(cache.tonPrice)) {
    cache.tonPrice.data = await fetchTonPrice();
    cache.tonPrice.ts = Date.now();
  }
  res.json({ price: cache.tonPrice.data });
});

// Chart OHLCV
app.get('/api/chart/:address', async (req, res) => {
  const { address } = req.params;
  const period = req.query.period || 'hour';
  const agg    = parseInt(req.query.agg) || 1;
  const limit  = parseInt(req.query.limit) || 500;
  const data = await getChart(address, period, agg, limit);
  res.json({ candles: data || [], cached: true });
});

// Trades
app.get('/api/trades/:address', async (req, res) => {
  const { address } = req.params;
  const source = req.query.source || '';
  const data = await getTrades(address, source);
  res.json(data);
});

// ─── BACKGROUND REFRESH ──────────────────────────────────────────────────────
// Kick off initial load immediately
refreshPairs();
// Then refresh every 30 seconds
setInterval(refreshPairs, 30_000);

app.listen(PORT, () => {
  console.log(`\n🚀 TON Screener backend running on http://localhost:${PORT}`);
  console.log(`   /api/pairs   — all pools (cached, auto-refresh 30s)`);
  console.log(`   /api/chart/:address — OHLCV chart data`);
  console.log(`   /api/trades/:address — live trades`);
  console.log(`   /api/health  — cache status\n`);
});
