// metrics-tab.js — Lighter: injects a "Metrics" tab next to Price / Funding / Details
// showing daily historical metrics for the active market:
//   - Open Interest (USD + % of Hyperliquid via 0xArchive + live metaAndAssetCtxs; 1-sided / 2-sided switch)
//   - Fees (Lighter maker + taker USD + estimated % of Hyperliquid via HL candleSnapshot volume * bps)
//   - Liquidation Volume (Lighter USD + % of Hyperliquid via 0xArchive /liquidations/{symbol}/volume)
//   - Liquidation Fees (Lighter USD standalone)
//   - Funding overlay on Open Interest: Lighter /fundings + Hyperliquid fundingHistory, stacked in a lower pane
//   - 24H range (OI only): hourly buckets. Lighter only keeps daily OI history, so hourly Lighter OI comes
//     from snapshots this script records off the shared market_stats WebSocket while a Lighter tab is open.
//
// Open interest conventions (verified live):
//   - Lighter exchangeMetrics (kind=open_interest): double-sided USD -> divide by 2 for 1-sided
//   - Lighter orderBookDetails: open_interest * mark_price is 1-sided USD (open_interest_usd is 2-sided)
//   - Hyperliquid metaAndAssetCtxs & 0xArchive: open_interest is double-sided base coins -> (oi / 2) * mark_price for 1-sided USD
// All internal OI series are stored canonically as 1-sided USD so ratios can never suffer a 2x mismatch.

(function () {
    "use strict";

    const BACKEND = window._PP_lighterBackend;
    if (!BACKEND) return;

    const API = BACKEND.api;
    const HL_INFO_API = "https://api.hyperliquid.xyz/info";
    const HL_DEXES = ["", "xyz", "vntl"];
    const lighterFetch = (url, opts) => (window._PP_lighterFetch ? window._PP_lighterFetch(url, opts) : fetch(url, opts));

    const TICK_MS = 500;
    const MARKETS_TTL_MS = 60_000;
    const LIGHTER_HIST_TTL_MS = 5 * 60_000;
    const HL_LIVE_TTL_MS = 60_000;
    const HL_VOL_TTL_MS = 5 * 60_000;
    const HL_HIST_RECHECK_MS = 6 * 60 * 60_000;
    const DAY_MS = 86_400_000;
    const HOUR_MS = 3_600_000;

    const PREFS_KEY = "pp_metrics_prefs";
    const API_KEY_STORAGE = "pp_0xarchive_key";
    const HL_OI_CACHE_KEY = "pp_hl_oi_daily";
    const HL_LIQ_CACHE_KEY = "pp_hl_liq_daily";
    const HL_VOL_CACHE_KEY = "pp_hl_vol_daily";
    const HL_FEE_RATE_CACHE_KEY = "pp_hl_fee_rate_cache";
    const HL_FEE_SAMPLE_TTL_MS = 24 * 60 * 60_000;
    const DEFAULT_HL_FEE_BPS = 3.5;
    const SITE_SUFFIX = BACKEND.isMainnet ? "" : "_robinhood";
    const LEGACY_LIGHTER_OI_HOURLY_KEY = `pp_lighter_oi_hourly${SITE_SUFFIX}`;
    const LIGHTER_OI_HOURLY_KEY = `pp_lighter_oi_hourly_v2${SITE_SUFFIX}`;
    const OI_HOURLY_KEEP_MS = 8 * DAY_MS;
    const OI_RECORD_INTERVAL_MS = 60_000;
    const FUNDING_CACHE_KEY = "pp_funding_hist";
    const FUNDING_REFRESH_MS = 5 * 60_000;
    const FUNDING_HOURS_KEEP_MS = 32 * DAY_MS;
    const HL_OI_HOURLY_TTL_MS = 10 * 60_000;
    const LIGHTER_FUNDING_PAGE = 750; // /fundings returns at most the latest 750 rows <= end_timestamp
    const HL_FUNDING_PAGE = 500;      // fundingHistory returns at most 500 rows >= startTime

    const METRICS = [
        { id: "oi",       label: "Open Interest", usdLabel: "OI (USD)",       hlLabel: "% of HL",        color: "#2a78d6", chartType: "line", hasHl: true,  hlSource: "0xarchive_oi",  hasSideMode: true  },
        { id: "fees",     label: "Fees",          usdLabel: "Fees (USD)",     hlLabel: "% of HL (est.)", color: "#2a78d6", chartType: "bar",  hasHl: true,  hlSource: "hl_candle_est", hasSideMode: false },
        { id: "liqVol",   label: "Liq Volume",    usdLabel: "Liq Vol (USD)",  hlLabel: "% of HL",        color: "#d85a28", chartType: "bar",  hasHl: true,  hlSource: "0xarchive_liq", hasSideMode: false },
        { id: "liqFees",  label: "Liq Fees",      usdLabel: "Liq Fees (USD)", hlLabel: null,             color: "#8b7cf6", chartType: "bar",  hasHl: false, hlSource: null,            hasSideMode: false },
        { id: "proDepth", label: "Pro Depth",     isProDepth: true,           hasHl: false,              hasSideMode: false },
    ];
    const METRIC_BY_ID = Object.fromEntries(METRICS.map((m) => [m.id, m]));

    const RANGES = [
        { id: "24H", days: 1, hourly: true, oiOnly: true },
        { id: "7D", days: 7 },
        { id: "30D", days: 30 },
        { id: "90D", days: 90 },
        { id: "1Y", days: 365 },
        { id: "ALL", days: Infinity },
    ];
    const VALID_RANGES = new Set(RANGES.map((r) => r.id));

    const HL_PCT_COLOR = "#1baf7a";
    const FUND_L_COLOR = "#e3a33b";
    const FUND_H_COLOR = "#a78bfa";
    const FUND_DELTA_COLOR = "#2dd4bf";

    const state = {
        open: false,
        market: null, // { id, symbol, isPerp, liveOi1Usd }
        prefs: {
            metric: "oi",
            showUsd: true,
            showHlPct: true,
            range: "30D",
            sideMode: "single", // "single" (1-sided) | "double" (2-sided) — applies to OI only
            priceAdj: false,    // show Open Interest in native units (OI USD / price) to strip out price moves
            logScale: false,    // logarithmic Y-axis for OI, Fees, Liq Volume, Liq Fees
            hlFeeAuto: true,    // auto-sample per-market HL fee rate from 0xArchive fills when key is set
            hlFeeBps: DEFAULT_HL_FEE_BPS,
            fundL: false,       // stack Lighter funding under Open Interest
            fundH: false,       // stack Hyperliquid funding under Open Interest
        },
        hasApiKey: false,
        hlOiCache: {},      // hlSymbol -> { days: { "YYYY-MM-DD": oi1Usd }, fetchedAt, oldestRequestedMs, planLimited30d }
        hlLiqCache: {},     // hlSymbol -> { days: { "YYYY-MM-DD": totalUsd }, fetchedAt, oldestRequestedMs, planLimited30d }
        hlQuoteCache: {},   // hlSymbol -> { days: { "YYYY-MM-DD": quoteVolumeUsd }, fetchedAt, oldestRequestedMs, planLimited30d }
        hlFeeRateCache: {}, // hlSymbol -> { effectiveBps, takerBps, makerBps, sampleCount, sampledAt }
        hlVolCache: new Map(), // hlSymbol -> { days: Map(day -> approxVolUsd), fetchedAt, oldestStartMs }
        lighterCache: new Map(), // `${symbol}:${kind}` -> { days: Map(day -> number), fetchedAt }
        lighterPricesCache: new Map(), // `${marketId}:${res}` -> { prices: Map(bucketKey -> closePrice), fetchedAt, oldestSec }
        lighterOiHourly: {},     // marketId -> { "YYYY-MM-DDTHH": oi1Usd } recorded locally (first sample in each hour)
        lighterOiHourlyArchive: new Map(), // symbol -> { hours: Map(hourKey -> oi1Usd), fetchedAt }
        hlOiHourly: new Map(),   // hlSymbol -> { hours: Map(hourKey -> oi1Usd), fetchedAt }
        fundCache: {},           // fundingKey -> { d: { day: [sumPct, hourMask] }, h: { tsSec: pct }, from, to, at }
        loadingFunding: false,
        loadingPrices: false,
        fundError: null,
        loadingLighter: false,
        loadingHl: false,
        lighterError: null,
        hlError: null,
        hlPlanLimited30d: false,
        model: null,
        hoverIdx: null,
    };

    let marketsMap = null;
    let marketsFetchedAt = 0;
    let marketsPromise = null;

    let hlLiveMap = null; // UPPERCASE alias -> { hlSymbol, hip3, liveOi1Usd }
    let hlLiveFetchedAt = 0;
    let hlLivePromise = null;

    let cacheSaveTimer = null;
    let storageLoaded = false;
    let cachedTabRefs = null;
    const boundTabRows = new WeakSet();
    let stylesInjected = false;
    let ui = null;

    // ---------- Pure Helpers (also exposed for unit tests) ----------
    function utcDay(ms) {
        return new Date(ms).toISOString().slice(0, 10);
    }

    function todayUtcDay(nowMs = Date.now()) {
        return utcDay(nowMs);
    }

    /** UTC hour bucket key, e.g. "2026-12-03T14". Sorts lexicographically like utcDay(). */
    function hourKey(ms) {
        return new Date(ms).toISOString().slice(0, 13);
    }

    /** UTC bucket key aligned to bucketHours (1, 4, 12, or 24). Sorts lexicographically. */
    function bucketKey(ms, bucketHours = 24) {
        if (bucketHours >= 24) return utcDay(ms);
        const d = new Date(ms);
        const h = Math.floor(d.getUTCHours() / bucketHours) * bucketHours;
        return `${d.toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}`;
    }

    function activeMetric() {
        return METRIC_BY_ID[state.prefs.metric] || METRICS[0];
    }

    /** Range in effect for a metric: 24H is OI-only (Lighter keeps other metrics daily), so others fall back to 7D. */
    function effectiveRange(metric = activeMetric()) {
        const cfg = RANGES.find((r) => r.id === state.prefs.range) || RANGES[2];
        if (cfg.oiOnly && metric.id !== "oi") return RANGES.find((r) => r.id === "7D");
        return cfg;
    }

    /** Candle / bucket width in hours for a metric & range:
     *  - OI 24H: 1h (25 pts)
     *  - OI 7D (with 0xArchive key): 4h (43 pts — 6x denser than daily)
     *  - OI 30D (with 0xArchive key): 12h (61 pts — 2x denser than daily)
     *  - Everything else (90D/1Y/ALL, non-OI metrics, or 7D/30D without 0xArchive): 24h (daily) */
    function bucketHoursFor(metric, rangeCfg, hasApiKey = state.hasApiKey) {
        if (metric?.id !== "oi") return 24;
        if (rangeCfg?.id === "24H") return 1;
        if (hasApiKey && rangeCfg?.id === "7D") return 4;
        if (hasApiKey && rangeCfg?.id === "30D") return 12;
        return 24;
    }

    function bucketUnitLabel(bucketHours) {
        if (bucketHours === 1) return "1h";
        if (bucketHours < 24) return `${bucketHours}h`;
        return "1d";
    }

    function popcount24(mask) {
        let n = 0;
        for (let m = mask >>> 0; m; m &= m - 1) n++;
        return n;
    }

    /**
     * Fold settled hourly funding (percent, positive = longs pay) into a cache entry.
     * Days keep [sumPct, 24-bit hour mask] so overlapping fetches never double count;
     * only the last ~2 days keep individual hours (for the 24H view).
     */
    function addFundingHours(entry, rows, nowMs = Date.now()) {
        entry.d ||= {};
        entry.h ||= {};
        const keepFromSec = Math.floor((nowMs - FUNDING_HOURS_KEEP_MS) / 1000);
        for (const [tsRaw, pct] of rows) {
            if (!Number.isFinite(tsRaw) || !Number.isFinite(pct)) continue;
            const tsSec = Math.floor(tsRaw / 3600) * 3600;
            const ms = tsSec * 1000;
            const day = utcDay(ms);
            const bit = 1 << new Date(ms).getUTCHours();
            const cell = entry.d[day] || (entry.d[day] = [0, 0]);
            if (!(cell[1] & bit)) {
                cell[0] += pct;
                cell[1] |= bit;
            }
            if (tsSec >= keepFromSec) entry.h[tsSec] = pct;
        }
        for (const k of Object.keys(entry.h)) {
            if (Number(k) < keepFromSec) delete entry.h[k];
        }
        return entry;
    }

    /** Funding cache entry -> Map(bucketKey -> { v: pct per bucket, n: settled hours }). */
    function fundingBuckets(entry, bucketHours = 24) {
        const out = new Map();
        if (!entry) return out;
        if (bucketHours < 24) {
            for (const [tsSec, pct] of Object.entries(entry.h || {})) {
                const k = bucketKey(Number(tsSec) * 1000, bucketHours);
                const cur = out.get(k);
                if (cur) { cur.v += pct; cur.n += 1; }
                else out.set(k, { v: pct, n: 1 });
            }
        } else {
            for (const [day, [sum, mask]] of Object.entries(entry.d || {})) {
                out.set(day, { v: sum, n: popcount24(mask) });
            }
        }
        return out;
    }

    /** Parse Lighter exchangeMetrics array into Map(YYYY-MM-DD -> value / divisor). */
    function normalizeLighterMetric(metrics, divisor = 1) {
        const days = new Map();
        for (const item of metrics || []) {
            const ts = Number(item?.timestamp);
            const raw = Number(item?.data);
            if (!Number.isFinite(ts) || !Number.isFinite(raw) || raw < 0) continue;
            const ms = ts > 1e12 ? ts : ts * 1000;
            days.set(utcDay(ms), raw / divisor);
        }
        return days;
    }

    /** Lighter exchangeMetrics data is double-sided USD -> convert to canonical 1-sided USD. */
    function normalizeLighterDaily(metrics) {
        return normalizeLighterMetric(metrics, 2);
    }

    /** Lighter orderBookDetails & WS market_stats: open_interest_usd is 2-sided USD on both.
     *  (Note: REST open_interest is 1-sided base coins, whereas WS market_stats open_interest is ALREADY 1-sided USD!) */
    function lighterLiveOi1Usd(detail) {
        if (!detail) return null;
        const oiUsd = parseFloat(detail.open_interest_usd);
        if (Number.isFinite(oiUsd) && oiUsd >= 0) return oiUsd / 2;
        const oi = parseFloat(detail.open_interest);
        const mark = parseFloat(detail.mark_price);
        if (Number.isFinite(oi) && Number.isFinite(mark) && oi >= 0 && mark > 0) {
            return oi * mark;
        }
        return null;
    }

    /** WS market_stats: open_interest_usd is 2-sided USD, open_interest is already 1-sided USD (never multiply by mark_price). */
    function marketStatsOi1Usd(st) {
        if (!st) return null;
        const usd2 = parseFloat(st.oiUsd2);
        if (Number.isFinite(usd2) && usd2 >= 0) return usd2 / 2;
        const oi1 = parseFloat(st.oi);
        if (Number.isFinite(oi1) && oi1 >= 0) return oi1;
        return null;
    }

    /** 0xArchive Lighter / RH-Lighter OI rows: open_interest is already 1-sided USD. */
    function normalizeLighterArchiveRows(rows, bucketOf = hourKey) {
        const byBucket = new Map();
        for (const r of rows || []) {
            const ts = Number(r?.ts);
            const oi1Usd = Number(r?.oi1Usd);
            if (!Number.isFinite(ts) || !Number.isFinite(oi1Usd) || oi1Usd < 0) continue;
            const k = bucketOf(ts);
            const prev = byBucket.get(k);
            if (!prev || ts >= prev.ts) byBucket.set(k, { ts, oi1Usd });
        }
        const out = new Map();
        for (const [k, v] of byBucket) out.set(k, v.oi1Usd);
        return out;
    }

    /** 0xArchive Hyperliquid OI rows: open_interest is double-sided coins -> (oi / 2) * markPrice = 1-sided USD. */
    function normalizeHlArchiveRows(rows, bucketOf = utcDay) {
        const byDay = new Map();
        for (const r of rows || []) {
            const ts = Number(r?.ts);
            const oi = Number(r?.oi);
            const mark = Number(r?.markPrice);
            if (!Number.isFinite(ts) || !Number.isFinite(oi) || !Number.isFinite(mark) || oi < 0 || mark <= 0) continue;
            const day = bucketOf(ts);
            const prev = byDay.get(day);
            if (!prev || ts >= prev.ts) {
                byDay.set(day, { ts, oi1Usd: (oi / 2) * mark });
            }
        }
        const out = {};
        for (const [day, v] of byDay) out[day] = v.oi1Usd;
        return out;
    }

    /** 0xArchive Hyperliquid liquidation volume rows -> sum total_usd per UTC day. */
    function normalizeHlLiqRows(rows) {
        const byDay = {};
        for (const r of rows || []) {
            const ts = Number(r?.ts);
            const totalUsd = Number(r?.totalUsd);
            if (!Number.isFinite(ts) || !Number.isFinite(totalUsd) || totalUsd < 0) continue;
            const day = utcDay(ts);
            byDay[day] = (byDay[day] || 0) + totalUsd;
        }
        return byDay;
    }

    /** 0xArchive Hyperliquid daily candles -> exact quote_volume USD per UTC day. */
    function normalizeHlQuoteRows(rows) {
        const byDay = {};
        for (const r of rows || []) {
            const ts = Number(r?.ts);
            const qv = Number(r?.quoteVolume);
            if (!Number.isFinite(ts) || !Number.isFinite(qv) || qv < 0) continue;
            byDay[utcDay(ts)] = qv;
        }
        return byDay;
    }

    /** Merge HL free candleSnapshot volume with exact 0xArchive quote_volume (exact wins per day). */
    function mergeVolumeMaps(candleVolMap, quoteVolObj) {
        const merged = new Map(candleVolMap || []);
        for (const [day, qv] of Object.entries(quoteVolObj || {})) {
            if (Number.isFinite(qv) && qv >= 0) merged.set(day, qv);
        }
        return merged;
    }

    /** Build a linear or logarithmic Y-axis scale + non-overlapping ticks for USD values. */
    function buildUsdYScale(values, top, height, logScale) {
        const positives = values.filter((v) => Number.isFinite(v) && v > 0);
        if (!logScale || !positives.length) {
            const maxRaw = positives.length ? Math.max(...positives) : 0;
            const maxVal = maxRaw > 0 ? maxRaw * 1.12 : 1;
            const step = niceStep(maxVal, 4);
            const ticks = [];
            for (let v = step; v <= maxVal; v += step) ticks.push(v);
            return {
                isLog: false,
                yOf: (v) => top + height - (Math.max(0, v) / maxVal) * height,
                ticks,
            };
        }

        const minPos = Math.min(...positives);
        const maxPos = Math.max(...positives);
        let logMin = Math.log10(minPos * 0.7);
        let logMax = Math.log10(maxPos * 1.2);
        if (logMax - logMin < 0.5) {
            const mid = (logMin + logMax) / 2;
            logMin = mid - 0.25;
            logMax = mid + 0.25;
        }
        const span = logMax - logMin;
        const yOf = (v) => {
            if (!(v > 0)) return top + height;
            const t = (Math.log10(v) - logMin) / span;
            return top + height - Math.max(0, Math.min(1, t)) * height;
        };

        // Generate clean 1, 2, 5 × 10^k ticks with minimum 24px spacing
        const minExp = Math.floor(logMin);
        const maxExp = Math.ceil(logMax);
        const candidates = [];
        for (let exp = minExp; exp <= maxExp; exp++) {
            const base = 10 ** exp;
            for (const mult of [1, 2, 5]) {
                const v = mult * base;
                const lv = Math.log10(v);
                if (lv >= logMin + 0.01 && lv <= logMax - 0.01) candidates.push(v);
            }
        }
        const ticks = [];
        let lastY = Infinity;
        for (const v of candidates) {
            const y = yOf(v);
            if (lastY - y >= 24) {
                ticks.push(v);
                lastY = y;
            }
        }
        return { isLog: true, yOf, ticks };
    }

    /** Hyperliquid daily candleSnapshot -> Map(YYYY-MM-DD -> notional volume USD). */
    function normalizeHlCandleVolume(candles) {
        const days = new Map();
        for (const c of candles || []) {
            const ts = Number(c?.t);
            const v = parseFloat(c?.v);
            const o = parseFloat(c?.o), h = parseFloat(c?.h), l = parseFloat(c?.l), cl = parseFloat(c?.c);
            const px = (Number.isFinite(o) && Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(cl))
                ? (o + h + l + cl) / 4
                : cl;
            if (!Number.isFinite(ts) || !Number.isFinite(v) || !Number.isFinite(px) || v < 0 || px <= 0) continue;
            days.set(utcDay(ts), v * px);
        }
        return days;
    }

    /** Combine Lighter maker_fee and taker_fee daily maps into total + breakdown. */
    function combineMakerTakerFees(makerDays, takerDays) {
        const allDays = new Set([...(makerDays?.keys() || []), ...(takerDays?.keys() || [])]);
        const total = new Map();
        const breakdown = new Map();
        for (const day of allDays) {
            const maker = makerDays?.get(day) || 0;
            const taker = takerDays?.get(day) || 0;
            total.set(day, maker + taker);
            breakdown.set(day, { maker, taker });
        }
        return { total, breakdown };
    }

    /** Build Hyperliquid lookup map from metaAndAssetCtxs responses across dexes. */
    function buildHlLiveMap(dexResponses) {
        const map = new Map();
        for (const { dex, data } of dexResponses || []) {
            const universe = data?.[0]?.universe || [];
            const ctxs = data?.[1] || [];
            const hip3 = !!dex;
            for (let i = 0; i < universe.length && i < ctxs.length; i++) {
                const rawName = String(universe[i]?.name || "");
                if (!rawName) continue;
                const oi = parseFloat(ctxs[i]?.openInterest);
                const mark = parseFloat(ctxs[i]?.markPx || ctxs[i]?.oraclePx);
                const liveOi1Usd = Number.isFinite(oi) && Number.isFinite(mark) && oi >= 0 && mark > 0 ? (oi / 2) * mark : null;
                const entry = { hlSymbol: rawName, hip3, liveOi1Usd };

                const upper = rawName.toUpperCase();
                const bare = upper.replace(/^[A-Z0-9]+:/, "");
                const aliases = [upper, bare];
                if (bare.startsWith("K") && bare.length > 1) aliases.push("1000" + bare.slice(1));
                if (bare.startsWith("1000") && bare.length > 4) aliases.push("K" + bare.slice(4));
                if (hip3) aliases.push("RH" + bare);

                for (const alias of aliases) {
                    if (!map.has(alias) || (!hip3 && map.get(alias).hip3)) {
                        map.set(alias, entry);
                    }
                }
            }
        }
        return map;
    }

    function resolveHlSymbol(lighterSymbol, liveMap) {
        if (!lighterSymbol || !liveMap) return null;
        const upper = String(lighterSymbol).toUpperCase();
        const candidates = [
            upper,
            upper.replace(/^RH/, ""),
            upper.replace(/^1000/, "K"),
            upper.replace(/^K(?=[A-Z0-9])/, "1000"),
        ];
        for (const c of candidates) {
            if (liveMap.has(c)) return liveMap.get(c);
        }
        return null;
    }

    /**
     * Align Lighter & optional Hyperliquid USD series (plus optional funding) into sorted points for the range.
     * Sub-daily OI ranges (1h / 4h / 12h) use a fixed UTC-aligned grid so gaps stay visible; daily ranges follow Lighter's days.
     */
    function buildSeries({ lighterDays, lighterLiveUsd, hlDays, hlLiveUsd, breakdownDays, rangeId, bucketHours = null, fundL = null, fundH = null, priceMap = null, livePrice = null, nowMs = Date.now() }) {
        const rangeCfg = RANGES.find((r) => r.id === rangeId) || RANGES[2];
        const bHours = Number.isFinite(bucketHours) ? bucketHours : (rangeCfg.hourly ? 1 : 24);
        const subDaily = bHours < 24;
        const nowKey = bucketKey(nowMs, bHours);

        const mergedLighter = new Map(lighterDays || []);
        const hasLive = Number.isFinite(lighterLiveUsd) && lighterLiveUsd >= 0;
        if (hasLive) mergedLighter.set(nowKey, lighterLiveUsd);

        const mergedHl = hlDays instanceof Map ? new Map(hlDays) : new Map(Object.entries(hlDays || {}));
        if (Number.isFinite(hlLiveUsd) && hlLiveUsd > 0) {
            mergedHl.set(nowKey, hlLiveUsd);
        }

        let keys;
        if (subDaily) {
            const stepMs = bHours * HOUR_MS;
            const totalBuckets = Math.round((rangeCfg.days * 24) / bHours);
            const alignedNow = Math.floor(nowMs / stepMs) * stepMs;
            keys = [];
            for (let i = totalBuckets; i >= 0; i--) keys.push(bucketKey(alignedNow - i * stepMs, bHours));
        } else {
            const cutoffDay = Number.isFinite(rangeCfg.days) ? utcDay(nowMs - rangeCfg.days * DAY_MS) : "";
            keys = [...mergedLighter.keys()].sort().filter((d) => !cutoffDay || d >= cutoffDay);
        }
        if (!keys.length) return [];

        const points = [];
        for (const key of keys) {
            const lv = mergedLighter.get(key);
            const lighterUsd = Number.isFinite(lv) ? lv : null;
            const hv = mergedHl.has(key) ? Number(mergedHl.get(key)) : NaN;
            const hlUsd = Number.isFinite(hv) ? hv : null;
            const hlPct = lighterUsd !== null && hlUsd !== null && hlUsd > 0 ? (lighterUsd / hlUsd) * 100 : null;
            const isLive = key === nowKey && hasLive;
            const rawPrice = isLive && Number.isFinite(livePrice) && livePrice > 0 ? livePrice : priceMap?.get(key);
            const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
            const lighterCoins = lighterUsd !== null && price !== null ? lighterUsd / price : null;
            const hlCoins = hlUsd !== null && price !== null ? hlUsd / price : null;
            const fl = fundL?.get(key);
            const fh = fundH?.get(key);
            points.push({
                day: key,
                hourly: subDaily,
                bucketHours: bHours,
                isLive,
                lighterUsd,
                hlUsd,
                hlPct,
                price,
                lighterCoins,
                hlCoins,
                extra: breakdownDays?.get(key) || null,
                fundL: fl ? fl.v : null,
                fundLn: fl ? fl.n : 0,
                fundH: fh ? fh.v : null,
                fundHn: fh ? fh.n : 0,
            });
        }
        return points;
    }

    // ---------- Formatting ----------
    function formatUSD(value) {
        if (!Number.isFinite(value)) return "—";
        const abs = Math.abs(value);
        const sign = value < 0 ? "−" : "";
        if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
        if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(abs >= 100e6 ? 1 : 2)}M`;
        if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(abs >= 100e3 ? 0 : 1)}K`;
        if (abs >= 10) return `${sign}$${abs.toFixed(0)}`;
        return `${sign}$${abs.toFixed(2)}`;
    }

    function formatQty(value, symbol = "") {
        if (!Number.isFinite(value)) return "—";
        const abs = Math.abs(value);
        const sign = value < 0 ? "−" : "";
        let num;
        if (abs >= 1e9) num = `${(abs / 1e9).toFixed(2)}B`;
        else if (abs >= 1e6) num = `${(abs / 1e6).toFixed(abs >= 100e6 ? 1 : 2)}M`;
        else if (abs >= 1e3) num = `${(abs / 1e3).toFixed(abs >= 100e3 ? 0 : 1)}K`;
        else if (abs >= 100) num = abs.toFixed(0);
        else if (abs >= 1) num = abs.toFixed(2);
        else num = abs.toPrecision(3);
        return symbol ? `${sign}${num} ${symbol}` : `${sign}${num}`;
    }

    function formatPrice(value) {
        if (!Number.isFinite(value) || value <= 0) return "—";
        if (value >= 1000) return `$${value.toLocaleString("en-US", { maximumFractionDigits: 1 })}`;
        if (value >= 1) return `$${value.toFixed(2)}`;
        return `$${value.toPrecision(4)}`;
    }

    function formatPct(value) {
        if (!Number.isFinite(value)) return "—";
        if (value >= 100) return `${value.toFixed(0)}%`;
        if (value >= 10) return `${value.toFixed(1)}%`;
        return `${value.toFixed(2)}%`;
    }

    /** Funding rate in percent (already a percent value, e.g. 0.0012 -> "0.0012%"). */
    function formatRate(value) {
        if (!Number.isFinite(value)) return "—";
        const abs = Math.abs(value);
        const sign = value > 0 ? "+" : value < 0 ? "−" : "";
        const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
        return `${sign}${abs.toFixed(digits)}%`;
    }

    /** Annualized funding from a per-bucket sum over n settled hours. */
    function fundingApr(sumPct, hours) {
        return hours > 0 ? (sumPct / hours) * 24 * 365 : null;
    }

    /** Compute running cumulative funding (%) per exchange and cumulative delta (Lighter − HL on overlapping buckets). */
    function computeCumulativeFunding(points, showFL, showFH) {
        const cumL = new Array(points.length).fill(null);
        const cumH = new Array(points.length).fill(null);
        const cumDelta = new Array(points.length).fill(null);
        let runL = 0, seenL = false;
        let runH = 0, seenH = false;
        let runD = 0, seenD = false;
        for (let i = 0; i < points.length; i++) {
            const p = points[i];
            if (showFL && p.fundL !== null) { runL += p.fundL; seenL = true; }
            if (showFH && p.fundH !== null) { runH += p.fundH; seenH = true; }
            if (showFL && showFH && p.fundL !== null && p.fundH !== null) {
                runD += (p.fundL - p.fundH);
                seenD = true;
            }
            if (showFL && seenL) cumL[i] = runL;
            if (showFH && seenH) cumH[i] = runH;
            if (showFL && showFH && seenD) cumDelta[i] = runD;
        }
        return {
            cumL, cumH, cumDelta,
            hasL: seenL, hasH: seenH, hasDelta: seenD,
            lastL: seenL ? runL : null,
            lastH: seenH ? runH : null,
            lastDelta: seenD ? runD : null,
        };
    }

    function formatBucketLabel(key, bucketHours = 24) {
        if (key.length <= 10) return formatDateShort(key);
        if (bucketHours === 1) return `${key.slice(11, 13)}:00`;
        const hh = key.slice(11, 13);
        const dayStr = formatDateShort(key.slice(0, 10));
        return hh === "00" ? dayStr : `${dayStr} ${Number(hh)}h`;
    }

    function formatDateShort(day) {
        const [, m, d] = day.split("-");
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return `${months[Number(m) - 1] || m} ${Number(d)}`;
    }

    function niceStep(span, count) {
        if (!(span > 0)) return 1;
        const raw = span / count;
        const pow = 10 ** Math.floor(Math.log10(raw));
        const n = raw / pow;
        return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
    }

    // ---------- Storage ----------
    function storageGet(keys) {
        return new Promise((resolve) => {
            try { chrome.storage.local.get(keys, (d) => resolve(d || {})); }
            catch (e) { resolve({}); }
        });
    }

    function storageSet(items) {
        try { chrome.storage.local.set(items); } catch (e) {}
    }

    function savePrefs() {
        storageSet({ [PREFS_KEY]: state.prefs });
    }

    function saveHlCachesSoon() {
        if (cacheSaveTimer) return;
        cacheSaveTimer = setTimeout(() => {
            cacheSaveTimer = null;
            storageSet({
                [HL_OI_CACHE_KEY]: state.hlOiCache,
                [HL_LIQ_CACHE_KEY]: state.hlLiqCache,
                [HL_VOL_CACHE_KEY]: state.hlQuoteCache,
                [HL_FEE_RATE_CACHE_KEY]: state.hlFeeRateCache,
                [FUNDING_CACHE_KEY]: state.fundCache,
            });
        }, 2_000);
    }

    storageGet([PREFS_KEY, API_KEY_STORAGE, HL_OI_CACHE_KEY, HL_LIQ_CACHE_KEY, HL_VOL_CACHE_KEY, HL_FEE_RATE_CACHE_KEY, LIGHTER_OI_HOURLY_KEY, FUNDING_CACHE_KEY]).then((d) => {
        const prefs = d[PREFS_KEY] || {};
        if (METRIC_BY_ID[prefs.metric]) state.prefs.metric = prefs.metric;
        if (typeof prefs.showUsd === "boolean") state.prefs.showUsd = prefs.showUsd;
        else if (typeof prefs.showOi === "boolean") state.prefs.showUsd = prefs.showOi;
        if (typeof prefs.showHlPct === "boolean") state.prefs.showHlPct = prefs.showHlPct;
        if (!state.prefs.showUsd && !state.prefs.showHlPct) state.prefs.showUsd = true;
        if (VALID_RANGES.has(prefs.range)) state.prefs.range = prefs.range;
        if (prefs.sideMode === "single" || prefs.sideMode === "double") state.prefs.sideMode = prefs.sideMode;
        if (typeof prefs.priceAdj === "boolean") state.prefs.priceAdj = prefs.priceAdj;
        if (typeof prefs.logScale === "boolean") state.prefs.logScale = prefs.logScale;
        if (typeof prefs.hlFeeAuto === "boolean") state.prefs.hlFeeAuto = prefs.hlFeeAuto;
        if (Number.isFinite(prefs.hlFeeBps) && prefs.hlFeeBps > 0 && prefs.hlFeeBps <= 50) state.prefs.hlFeeBps = prefs.hlFeeBps;
        if (typeof prefs.fundL === "boolean") state.prefs.fundL = prefs.fundL;
        if (typeof prefs.fundH === "boolean") state.prefs.fundH = prefs.fundH;
        state.lighterOiHourly = d[LIGHTER_OI_HOURLY_KEY] && typeof d[LIGHTER_OI_HOURLY_KEY] === "object" ? d[LIGHTER_OI_HOURLY_KEY] : {};
        state.fundCache = d[FUNDING_CACHE_KEY] && typeof d[FUNDING_CACHE_KEY] === "object" ? d[FUNDING_CACHE_KEY] : {};
        state.hasApiKey = !!(d[API_KEY_STORAGE] || "").trim();
        state.hlOiCache = d[HL_OI_CACHE_KEY] && typeof d[HL_OI_CACHE_KEY] === "object" ? d[HL_OI_CACHE_KEY] : {};
        state.hlLiqCache = d[HL_LIQ_CACHE_KEY] && typeof d[HL_LIQ_CACHE_KEY] === "object" ? d[HL_LIQ_CACHE_KEY] : {};
        state.hlQuoteCache = d[HL_VOL_CACHE_KEY] && typeof d[HL_VOL_CACHE_KEY] === "object" ? d[HL_VOL_CACHE_KEY] : {};
        state.hlFeeRateCache = d[HL_FEE_RATE_CACHE_KEY] && typeof d[HL_FEE_RATE_CACHE_KEY] === "object" ? d[HL_FEE_RATE_CACHE_KEY] : {};
        storageLoaded = true;
        if (state.open) loadCurrentMarketData();
    });

    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== "local") return;
            if (changes[API_KEY_STORAGE]) {
                state.hasApiKey = !!(changes[API_KEY_STORAGE].newValue || "").trim();
                state.hlError = null;
                state.hlPlanLimited30d = false;
                if (state.open) loadCurrentMarketData({ forceHl: true });
                renderKeyPanel();
            }
            if (changes[HL_OI_CACHE_KEY] && !changes[HL_OI_CACHE_KEY].newValue) {
                state.hlOiCache = {};
                if (state.open && state.prefs.metric === "oi") loadCurrentMarketData({ forceHl: true });
            }
            if (changes[HL_LIQ_CACHE_KEY] && !changes[HL_LIQ_CACHE_KEY].newValue) {
                state.hlLiqCache = {};
                if (state.open && state.prefs.metric === "liqVol") loadCurrentMarketData({ forceHl: true });
            }
            if (changes[HL_VOL_CACHE_KEY] && !changes[HL_VOL_CACHE_KEY].newValue) {
                state.hlQuoteCache = {};
                if (state.open && state.prefs.metric === "fees") loadCurrentMarketData({ forceHl: true });
            }
            if (changes[HL_FEE_RATE_CACHE_KEY] && !changes[HL_FEE_RATE_CACHE_KEY].newValue) {
                state.hlFeeRateCache = {};
                if (state.open && state.prefs.metric === "fees") loadCurrentMarketData({ forceHl: true });
            }
            if (changes[PREFS_KEY]?.newValue) {
                const p = changes[PREFS_KEY].newValue;
                let changedFees = false;
                if (typeof p.hlFeeAuto === "boolean" && p.hlFeeAuto !== state.prefs.hlFeeAuto) {
                    state.prefs.hlFeeAuto = p.hlFeeAuto;
                    changedFees = true;
                }
                if (Number.isFinite(p.hlFeeBps) && p.hlFeeBps > 0 && p.hlFeeBps <= 50 && p.hlFeeBps !== state.prefs.hlFeeBps) {
                    state.prefs.hlFeeBps = p.hlFeeBps;
                    changedFees = true;
                }
                if (changedFees) {
                    if (state.open && state.prefs.metric === "fees") loadCurrentMarketData();
                    renderKeyPanel();
                }
            }
        });
    } catch (e) {}

    window._PP_lighterAuth?.onChange?.(() => {
        if (state.open) {
            renderHeader();
            renderKeyPanel();
        }
    });

    // ---------- Data Fetching ----------
    async function loadMarkets(force = false) {
        if (!force && marketsMap && Date.now() - marketsFetchedAt < MARKETS_TTL_MS) return marketsMap;
        if (marketsPromise) return marketsPromise;
        marketsPromise = (async () => {
            try {
                const resp = await lighterFetch(`${API}/orderBookDetails`);
                const body = await resp.json();
                if (body.code !== 200) throw new Error(body.message || `code ${body.code}`);
                const map = {};
                const register = (m, isPerp) => {
                    const markPrice = parseFloat(m.mark_price);
                    const market = {
                        id: m.market_id,
                        symbol: m.symbol,
                        isPerp,
                        liveOi1Usd: isPerp ? lighterLiveOi1Usd(m) : null,
                        markPrice: Number.isFinite(markPrice) && markPrice > 0 ? markPrice : null,
                    };
                    const upper = m.symbol.toUpperCase();
                    for (const name of [upper, upper.replace(/^RH/, ""), upper.replace(/^1000/, "K")]) {
                        map[name] ??= market;
                        map[name.replace("/", "_")] ??= market;
                    }
                };
                for (const m of body.order_book_details || []) register(m, true);
                for (const m of body.spot_order_book_details || []) register(m, false);
                recordLighterOiSamples((body.order_book_details || []).map((m) => ({ id: m.market_id, oi1Usd: lighterLiveOi1Usd(m) })));
                marketsMap = map;
                marketsFetchedAt = Date.now();
            } catch (e) {
                // Keep previous map if available
            } finally {
                marketsPromise = null;
            }
            return marketsMap;
        })();
        return marketsPromise;
    }

    function currentMarket() {
        if (!marketsMap) return null;
        const seg = location.pathname.match(/\/trade\/(.+?)\/?$/)?.[1];
        const fromUrl = seg && marketsMap[decodeURIComponent(seg).toUpperCase()];
        if (fromUrl) return fromUrl;
        const fromTitle = document.title.split("•").map((s) => s.trim().toUpperCase())[1];
        return (fromTitle && marketsMap[fromTitle]) || null;
    }

    async function fetchLighterKind(symbol, kind, divisor = 1) {
        const key = `${symbol}:${kind}`;
        const cached = state.lighterCache.get(key);
        if (cached && Date.now() - cached.fetchedAt < LIGHTER_HIST_TTL_MS) return cached.days;

        const url = `${API}/exchangeMetrics?period=all&kind=${kind}&filter=byMarket&value=${encodeURIComponent(symbol)}`;
        const resp = await lighterFetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const body = await resp.json();
        if (body.code !== 200) throw new Error(body.message || `code ${body.code}`);
        const days = normalizeLighterMetric(body.metrics, divisor);
        state.lighterCache.set(key, { days, fetchedAt: Date.now() });
        return days;
    }

    async function loadLighterForMetric(symbol, metricId) {
        state.loadingLighter = true;
        state.lighterError = null;
        refresh();
        try {
            if (metricId === "oi") {
                const days = await fetchLighterKind(symbol, "open_interest", 2);
                return { days, breakdown: null };
            }
            if (metricId === "fees") {
                const [makerDays, takerDays] = await Promise.all([
                    fetchLighterKind(symbol, "maker_fee", 1),
                    fetchLighterKind(symbol, "taker_fee", 1),
                ]);
                const { total, breakdown } = combineMakerTakerFees(makerDays, takerDays);
                return { days: total, breakdown };
            }
            if (metricId === "liqVol") {
                const days = await fetchLighterKind(symbol, "liquidation_volume", 1);
                return { days, breakdown: null };
            }
            if (metricId === "liqFees") {
                const days = await fetchLighterKind(symbol, "liquidation_fee", 1);
                return { days, breakdown: null };
            }
            return { days: new Map(), breakdown: null };
        } catch (e) {
            state.lighterError = e instanceof Error ? e.message : String(e);
            return { days: new Map(), breakdown: null };
        } finally {
            state.loadingLighter = false;
        }
    }

    async function loadHlLive(force = false) {
        if (!force && hlLiveMap && Date.now() - hlLiveFetchedAt < HL_LIVE_TTL_MS) return hlLiveMap;
        if (hlLivePromise) return hlLivePromise;
        hlLivePromise = (async () => {
            try {
                const results = await Promise.all(
                    HL_DEXES.map((dex) =>
                        fetch(HL_INFO_API, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" }),
                        })
                            .then((r) => (r.ok ? r.json() : [{ universe: [] }, []]))
                            .catch(() => [{ universe: [] }, []])
                            .then((data) => ({ dex, data }))
                    )
                );
                hlLiveMap = buildHlLiveMap(results);
                hlLiveFetchedAt = Date.now();
            } catch (e) {
                // Keep prior map if any
            } finally {
                hlLivePromise = null;
            }
            return hlLiveMap;
        })();
        return hlLivePromise;
    }

    async function loadHlDailyVolume(hlMatch, startMs) {
        if (!hlMatch) return new Map();
        const key = hlMatch.hlSymbol;
        const cached = state.hlVolCache.get(key);
        if (cached && Date.now() - cached.fetchedAt < HL_VOL_TTL_MS && cached.oldestStartMs <= startMs + DAY_MS) {
            return cached.days;
        }
        state.loadingHl = true;
        state.hlError = null;
        refresh();
        try {
            const nowMs = Date.now();
            const resp = await fetch(HL_INFO_API, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    type: "candleSnapshot",
                    req: { coin: hlMatch.hlSymbol, interval: "1d", startTime: Math.floor(startMs), endTime: nowMs },
                }),
            });
            if (!resp.ok) throw new Error(`HL candles HTTP ${resp.status}`);
            const candles = await resp.json();
            const incoming = normalizeHlCandleVolume(candles);
            const merged = new Map([...(cached?.days || []), ...incoming]);
            state.hlVolCache.set(key, {
                days: merged,
                fetchedAt: Date.now(),
                oldestStartMs: Math.min(cached?.oldestStartMs || Infinity, startMs),
            });
            return merged;
        } catch (e) {
            state.hlError = e instanceof Error ? e.message : String(e);
            return cached?.days || new Map();
        } finally {
            state.loadingHl = false;
        }
    }

    function send0xArchiveRequest(msgType, payload) {
        return new Promise((resolve) => {
            if (typeof chrome === "undefined" || !chrome?.runtime?.sendMessage) {
                resolve({ ok: false, error: "Extension was reloaded — refresh this tab to reconnect" });
                return;
            }
            try {
                chrome.runtime.sendMessage({ type: msgType, ...payload }, (resp) => {
                    if (chrome.runtime?.lastError) {
                        const msg = chrome.runtime.lastError.message || "Extension error";
                        resolve({ ok: false, error: /context invalidated/i.test(msg) ? "Extension was reloaded — refresh this tab to reconnect" : msg });
                        return;
                    }
                    resolve(resp || { ok: false, error: "No response from background" });
                });
            } catch (e) {
                const msg = e?.message || String(e);
                resolve({ ok: false, error: /context invalidated|sendMessage/i.test(msg) ? "Extension was reloaded — refresh this tab to reconnect" : msg });
            }
        });
    }

    function wantedStartMsFor(lighterDays) {
        const nowMs = Date.now();
        const rangeCfg = effectiveRange();
        const firstLighterDay = lighterDays?.size ? [...lighterDays.keys()].sort()[0] : null;
        const firstLighterMs = firstLighterDay ? Date.parse(`${firstLighterDay}T00:00:00Z`) : nowMs - 30 * DAY_MS;
        return Number.isFinite(rangeCfg.days)
            ? Math.max(firstLighterMs, nowMs - rangeCfg.days * DAY_MS)
            : firstLighterMs;
    }

    async function loadHl0xArchive(dataset, hlMatch, lighterDays, { force = false } = {}) {
        if (!hlMatch || !state.hasApiKey) return {};
        const cacheStore = dataset === "liq" ? state.hlLiqCache : dataset === "candles" ? state.hlQuoteCache : state.hlOiCache;
        const msgType = dataset === "liq" ? "pp-0xarchive-liq-vol" : dataset === "candles" ? "pp-0xarchive-candles" : "pp-0xarchive-oi";
        const normalize = dataset === "liq" ? normalizeHlLiqRows : dataset === "candles" ? normalizeHlQuoteRows : normalizeHlArchiveRows;

        const key = hlMatch.hlSymbol;
        const entry = cacheStore[key] || { days: {}, fetchedAt: 0, oldestRequestedMs: Infinity };
        const nowMs = Date.now();
        const wantedStartMs = wantedStartMsFor(lighterDays);
        const yesterday = utcDay(nowMs - DAY_MS);

        const alreadyFresh = !force
            && (Date.now() - (entry.fetchedAt || 0) < HL_HIST_RECHECK_MS)
            && (dataset === "liq" || entry.days[yesterday] !== undefined)
            && (entry.oldestRequestedMs <= wantedStartMs + DAY_MS || entry.planLimited30d);

        if (alreadyFresh) {
            state.hlPlanLimited30d = !!entry.planLimited30d;
            return entry.days;
        }

        state.loadingHl = true;
        state.hlError = null;
        refresh();
        try {
            const resp = await send0xArchiveRequest(msgType, {
                symbol: hlMatch.hlSymbol,
                hip3: hlMatch.hip3,
                startMs: wantedStartMs,
                endMs: nowMs,
                interval: "1d",
            });
            if (!resp.ok) {
                if (!resp.noKey && dataset !== "candles") state.hlError = resp.error || "0xArchive request failed";
                return entry.days;
            }
            const incoming = normalize(resp.rows);
            const mergedDays = { ...entry.days, ...incoming };
            state.hlPlanLimited30d = !!resp.planLimited30d;
            cacheStore[key] = {
                days: mergedDays,
                fetchedAt: Date.now(),
                oldestRequestedMs: Math.min(entry.oldestRequestedMs || Infinity, wantedStartMs),
                planLimited30d: !!resp.planLimited30d,
            };
            saveHlCachesSoon();
            return mergedDays;
        } finally {
            state.loadingHl = false;
        }
    }

    async function loadHlFeeRateSample(hlMatch, { force = false } = {}) {
        if (!hlMatch || !state.hasApiKey || !state.prefs.hlFeeAuto) return null;
        const key = hlMatch.hlSymbol;
        const cached = state.hlFeeRateCache[key];
        if (!force && cached && Date.now() - (cached.sampledAt || 0) < HL_FEE_SAMPLE_TTL_MS) {
            return cached;
        }
        const resp = await send0xArchiveRequest("pp-0xarchive-fee-sample", {
            symbol: hlMatch.hlSymbol,
            hip3: hlMatch.hip3,
        });
        if (!resp.ok || !Number.isFinite(resp.effectiveBps)) return cached || null;
        const entry = {
            effectiveBps: resp.effectiveBps,
            takerBps: resp.takerBps,
            makerBps: resp.makerBps,
            sampleCount: resp.sampleCount,
            sampledAt: resp.sampledAt || Date.now(),
        };
        state.hlFeeRateCache[key] = entry;
        saveHlCachesSoon();
        return entry;
    }

    function effectiveHlFeeRate(hlMatch) {
        const sample = hlMatch && state.prefs.hlFeeAuto && state.hasApiKey
            ? state.hlFeeRateCache[hlMatch.hlSymbol] || null
            : null;
        if (sample && Number.isFinite(sample.effectiveBps)) {
            return { bps: sample.effectiveBps, sampled: true, sample };
        }
        return { bps: state.prefs.hlFeeBps, sampled: false, sample: null };
    }

    function hlFeeMapFromVolume(volDays, bps) {
        const rate = bps / 10_000;
        const out = new Map();
        for (const [day, vol] of volDays || []) {
            out.set(day, vol * rate);
        }
        return out;
    }

    // ---------- Hourly Lighter OI (recorded locally) ----------
    /** Store the first OI sample seen in each UTC hour per market; merge with other tabs and prune to ~8 days. */
    function recordLighterOiSamples(samples) {
        if (!storageLoaded) return;
        const key = hourKey(Date.now());
        let fresh = false;
        for (const { id, oi1Usd } of samples || []) {
            if (id === undefined || id === null || !Number.isFinite(oi1Usd) || oi1Usd < 0) continue;
            const rec = state.lighterOiHourly[id] || (state.lighterOiHourly[id] = {});
            if (rec[key] === undefined) {
                rec[key] = oi1Usd;
                fresh = true;
            }
        }
        if (!fresh) return;
        storageGet([LIGHTER_OI_HOURLY_KEY]).then((d) => {
            const stored = d[LIGHTER_OI_HOURLY_KEY] && typeof d[LIGHTER_OI_HOURLY_KEY] === "object" ? d[LIGHTER_OI_HOURLY_KEY] : {};
            const cutoff = hourKey(Date.now() - OI_HOURLY_KEEP_MS);
            const merged = {};
            for (const id of new Set([...Object.keys(state.lighterOiHourly), ...Object.keys(stored)])) {
                const hours = { ...state.lighterOiHourly[id], ...stored[id] }; // an earlier tab's sample wins
                const kept = {};
                for (const [h, v] of Object.entries(hours)) if (h >= cutoff) kept[h] = v;
                if (Object.keys(kept).length) merged[id] = kept;
            }
            state.lighterOiHourly = merged;
            storageSet({ [LIGHTER_OI_HOURLY_KEY]: merged });
        });
    }

    /** OI snapshots from content.js's shared market_stats WebSocket (only while it is live). */
    function sampleMarketStatsOi() {
        if (typeof _marketStats === "undefined" || typeof _marketStatsUpdatedAt === "undefined") return [];
        if (Date.now() - _marketStatsUpdatedAt > 3 * 60_000) return [];
        const seen = new Set();
        const out = [];
        for (const st of Object.values(_marketStats)) {
            if (st?.marketId === undefined || seen.has(st.marketId)) continue;
            seen.add(st.marketId);
            const oi1Usd = marketStatsOi1Usd(st);
            if (oi1Usd !== null) out.push({ id: st.marketId, oi1Usd });
        }
        return out;
    }

    // Drop legacy v1 hourly cache that multiplied WS open_interest (already USD) by mark_price
    try { chrome.storage.local.remove(LEGACY_LIGHTER_OI_HOURLY_KEY); } catch (e) {}

    setTimeout(() => recordLighterOiSamples(sampleMarketStatsOi()), 15_000);
    setInterval(() => recordLighterOiSamples(sampleMarketStatsOi()), OI_RECORD_INTERVAL_MS);

    function oxArchiveIntervalFor(bucketHours) {
        return bucketHours === 1 ? "1h" : "4h"; // 12h folds 4h rows (30d * 6 = 180 rows = 1 API call)
    }

    async function loadLighterOiIntraday0xArchive(market, rangeCfg, bucketHours, { force = false } = {}) {
        if (!market || !state.hasApiKey) return new Map();
        const key = `${market.symbol}:${bucketHours}`;
        const cached = state.lighterOiHourlyArchive.get(key);
        if (!force && cached && Date.now() - cached.fetchedAt < HL_OI_HOURLY_TTL_MS) return cached.hours;
        try {
            const nowMs = Date.now();
            const spanMs = (rangeCfg.days * 24 + bucketHours * 2) * HOUR_MS;
            const resp = await send0xArchiveRequest("pp-0xarchive-lighter-oi", {
                symbol: market.symbol,
                robinhood: !BACKEND.isMainnet,
                startMs: nowMs - spanMs,
                endMs: nowMs,
                interval: oxArchiveIntervalFor(bucketHours),
            });
            if (!resp.ok) return cached?.hours || new Map();
            const hours = normalizeLighterArchiveRows(resp.rows, (ts) => bucketKey(ts, bucketHours));
            state.lighterOiHourlyArchive.set(key, { hours, fetchedAt: Date.now() });
            return hours;
        } catch (e) {
            return cached?.hours || new Map();
        }
    }

    function mergedLighterIntradayMap(market, bucketHours) {
        const merged = new Map();
        const archive = state.lighterOiHourlyArchive.get(`${market.symbol}:${bucketHours}`)?.hours;
        if (archive) for (const [k, v] of archive) merged.set(k, v);
        // Overlay locally recorded WS hourly snapshots (fills today UTC even on Free 0xArchive keys)
        const local = state.lighterOiHourly[market.id] || {};
        for (const h of Object.keys(local).sort()) {
            const ms = Date.parse(`${h}:00:00Z`);
            if (!Number.isFinite(ms)) continue;
            merged.set(bucketKey(ms, bucketHours), local[h]);
        }
        return merged;
    }

    async function loadHlOiIntraday(hlMatch, rangeCfg, bucketHours, { force = false } = {}) {
        if (!hlMatch || !state.hasApiKey) return new Map();
        const key = `${hlMatch.hlSymbol}:${bucketHours}`;
        const cached = state.hlOiHourly.get(key);
        if (!force && cached && Date.now() - cached.fetchedAt < HL_OI_HOURLY_TTL_MS) return cached.hours;
        state.loadingHl = true;
        state.hlError = null;
        refresh();
        try {
            const nowMs = Date.now();
            const spanMs = (rangeCfg.days * 24 + bucketHours * 2) * HOUR_MS;
            const resp = await send0xArchiveRequest("pp-0xarchive-oi", {
                symbol: hlMatch.hlSymbol,
                hip3: hlMatch.hip3,
                startMs: nowMs - spanMs,
                endMs: nowMs,
                interval: oxArchiveIntervalFor(bucketHours),
            });
            if (!resp.ok) {
                if (!resp.noKey) state.hlError = resp.error || "0xArchive request failed";
                return cached?.hours || new Map();
            }
            const hours = new Map(Object.entries(normalizeHlArchiveRows(resp.rows, (ts) => bucketKey(ts, bucketHours))));
            state.hlOiHourly.set(key, { hours, fetchedAt: Date.now() });
            return hours;
        } finally {
            state.loadingHl = false;
        }
    }

    /** Fetch Lighter historical close prices (1h / 4h / 12h / 1d) from /api/v1/candles for price-adjusted OI. */
    async function loadLighterPrices(marketId, bucketHours, wantedStartMs) {
        const res = bucketUnitLabel(bucketHours);
        const key = `${marketId}:${res}`;
        const wantedSec = Math.floor(wantedStartMs / 1000);
        const cached = state.lighterPricesCache.get(key);
        if (cached && Date.now() - cached.fetchedAt < LIGHTER_HIST_TTL_MS && cached.oldestSec <= wantedSec + bucketHours * 3600) {
            return cached.prices;
        }
        state.loadingPrices = true;
        refresh();
        try {
            const prices = new Map(cached?.prices || []);
            const bucketOf = (ms) => bucketKey(ms, bucketHours);
            let cursorEnd = Math.floor(Date.now() / 1000);
            let oldestSeen = cached?.oldestSec ?? Infinity;
            const maxPages = bucketHours < 24 ? 1 : 4;
            for (let page = 0; page < maxPages; page++) {
                const url = `${API}/candles?market_id=${marketId}&resolution=${res}&start_timestamp=${wantedSec}&end_timestamp=${cursorEnd}&count_back=500`;
                const resp = await lighterFetch(url);
                if (!resp.ok) break;
                const body = await resp.json();
                const bars = Array.isArray(body?.c) ? body.c : [];
                if (!bars.length) break;
                let pageMinSec = Infinity;
                for (const b of bars) {
                    const tMs = Number(b.t) > 1e12 ? Number(b.t) : Number(b.t) * 1000;
                    const close = Number(b.c);
                    if (!Number.isFinite(tMs) || !Number.isFinite(close) || close <= 0) continue;
                    prices.set(bucketOf(tMs), close);
                    const tSec = Math.floor(tMs / 1000);
                    if (tSec < pageMinSec) pageMinSec = tSec;
                }
                if (pageMinSec < oldestSeen) oldestSeen = pageMinSec;
                if (bars.length < 500 || pageMinSec <= wantedSec || pageMinSec >= cursorEnd) break;
                cursorEnd = pageMinSec - 1;
            }
            state.lighterPricesCache.set(key, { prices, fetchedAt: Date.now(), oldestSec: Math.min(oldestSeen, wantedSec) });
            return prices;
        } catch (e) {
            return cached?.prices || new Map();
        } finally {
            state.loadingPrices = false;
        }
    }

    // ---------- Funding History ----------
    function lighterFundingKey(marketId) {
        return `L${SITE_SUFFIX}:${marketId}`;
    }

    function hlFundingKey(hlSymbol) {
        return `H:${hlSymbol}`;
    }

    /** Start of the funding / price window a range needs. */
    function fundingStartMs(rangeCfg, lighterDays, bucketHours = 24, nowMs = Date.now()) {
        if (bucketHours < 24) return nowMs - (rangeCfg.days * 24 + bucketHours * 2) * HOUR_MS;
        const firstDay = lighterDays?.size ? [...lighterDays.keys()].sort()[0] : utcDay(nowMs - 30 * DAY_MS);
        const cutDay = Number.isFinite(rangeCfg.days) ? utcDay(nowMs - rangeCfg.days * DAY_MS) : firstDay;
        return Date.parse(`${cutDay > firstDay ? cutDay : firstDay}T00:00:00Z`);
    }

    /** Lighter /fundings (same source as Lighter's Funding tab): pages backwards, 750 settled hours at a time. */
    async function fetchLighterFundingRows(marketId, startMs, endMs) {
        const startSec = Math.floor(startMs / 1000);
        let endSec = Math.floor(endMs / 1000);
        const rows = [];
        try {
            for (let page = 0; page < 40; page++) {
                const url = `${API}/fundings?market_id=${marketId}&resolution=1h&start_timestamp=${startSec}&end_timestamp=${endSec}&count_back=${LIGHTER_FUNDING_PAGE}`;
                const resp = await lighterFetch(url);
                if (!resp.ok) throw new Error(resp.status === 429 ? "Lighter rate limit, try again shortly" : `Lighter HTTP ${resp.status}`);
                const body = await resp.json();
                if (body.code !== undefined && body.code !== 200) throw new Error(body.message || `code ${body.code}`);
                const items = body.fundings || [];
                let oldest = Infinity;
                for (const f of items) {
                    const ts = Number(f.timestamp);
                    const rate = Number(f.rate);
                    if (!Number.isFinite(ts) || !Number.isFinite(rate)) continue;
                    rows.push([ts, f.direction === "short" ? -rate : rate]);
                    if (ts < oldest) oldest = ts;
                }
                if (!items.length || !Number.isFinite(oldest) || oldest <= startSec) break;
                endSec = oldest - 1;
            }
            return { rows, error: null };
        } catch (e) {
            return { rows, error: e instanceof Error ? e.message : String(e) };
        }
    }

    /** Hyperliquid fundingHistory: pages forwards, 500 settled hours at a time. Rates are fractions -> percent. */
    async function fetchHlFundingRows(coin, startMs, endMs) {
        let start = Math.floor(startMs);
        const rows = [];
        try {
            for (let page = 0; page < 60; page++) {
                if (page) await new Promise((r) => setTimeout(r, 250)); // stay well under HL's info weight limit
                const resp = await fetch(HL_INFO_API, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ type: "fundingHistory", coin, startTime: start, endTime: Math.floor(endMs) }),
                });
                if (!resp.ok) throw new Error(resp.status === 429 ? "Hyperliquid rate limit, try again shortly" : `HL HTTP ${resp.status}`);
                const items = await resp.json();
                if (!Array.isArray(items) || !items.length) break;
                let last = start;
                for (const it of items) {
                    const t = Number(it?.time);
                    const r = parseFloat(it?.fundingRate);
                    if (!Number.isFinite(t) || !Number.isFinite(r)) continue;
                    rows.push([t / 1000, r * 100]);
                    if (t > last) last = t;
                }
                if (items.length < HL_FUNDING_PAGE || last >= endMs) break;
                start = last + 1;
            }
            return { rows, error: null };
        } catch (e) {
            return { rows, error: e instanceof Error ? e.message : String(e) };
        }
    }

    const fundingInflight = new Map();

    /**
     * Make sure a funding cache entry covers [wantedStartMs, now]: refresh the recent end every few minutes
     * and backfill older history once. Settled funding never changes, so covered spans persist.
     */
    function ensureFunding(venue, id, wantedStartMs, needHourly = false) {
        const key = venue === "L" ? lighterFundingKey(id) : hlFundingKey(id);
        if (fundingInflight.has(key)) return fundingInflight.get(key);
        const task = (async () => {
            const entry = state.fundCache[key] || (state.fundCache[key] = { d: {}, h: {}, from: null, to: null, at: 0 });
            const nowMs = Date.now();
            const fetchRange = venue === "L"
                ? (a, b) => fetchLighterFundingRows(id, a, b)
                : (a, b) => fetchHlFundingRows(id, a, b);
            const tasks = [];
            if (!entry.to || entry.from === null) {
                tasks.push([wantedStartMs, nowMs, "both"]);
            } else {
                if (nowMs - (entry.at || 0) >= FUNDING_REFRESH_MS) tasks.push([entry.to - 2 * HOUR_MS, nowMs, "to"]);
                if (entry.from > wantedStartMs + HOUR_MS) tasks.push([wantedStartMs, entry.from + HOUR_MS, "from"]);
                if (needHourly) {
                    const needFrom = Math.max(wantedStartMs, nowMs - FUNDING_HOURS_KEEP_MS);
                    const hKeys = Object.keys(entry.h || {});
                    const oldestH = hKeys.length ? Math.min(...hKeys.map(Number)) * 1000 : Infinity;
                    if (oldestH > needFrom + 2 * HOUR_MS) {
                        tasks.push([needFrom, Math.min(nowMs, oldestH + HOUR_MS), "hours"]);
                    }
                }
            }
            if (!tasks.length) return entry;
            state.loadingFunding = true;
            refresh();
            try {
                for (const [a, b, kind] of tasks) {
                    const { rows, error } = await fetchRange(a, b);
                    addFundingHours(entry, rows);
                    if (error) {
                        state.fundError = error;
                        break;
                    }
                    if (kind === "both" || kind === "to") {
                        entry.to = b;
                        entry.at = Date.now();
                    }
                    if (kind === "both" || kind === "from") entry.from = a;
                }
                saveHlCachesSoon();
            } finally {
                state.loadingFunding = false;
            }
            return entry;
        })().finally(() => fundingInflight.delete(key));
        fundingInflight.set(key, task);
        return task;
    }

    let loadSeq = 0;
    let lastLoadAt = 0;
    async function loadCurrentMarketData({ forceHl = false } = {}) {
        const metric = activeMetric();
        lastLoadAt = Date.now();
        if (metric.isProDepth) {
            refresh();
            return;
        }
        const seq = ++loadSeq;
        await loadMarkets();
        if (seq !== loadSeq) return;
        const market = currentMarket();
        state.market = market;
        state.hlError = null;
        state.fundError = null;
        state.hlPlanLimited30d = false;

        if (!market || (!market.isPerp && metric.id !== "fees")) {
            state.model = null;
            refresh();
            return;
        }

        const rangeCfg = effectiveRange(metric);
        let bucketHours = bucketHoursFor(metric, rangeCfg);
        const subDaily = bucketHours < 24;
        const stale = () => seq !== loadSeq || state.market?.symbol !== market.symbol || state.prefs.metric !== metric.id;

        // Fetch Lighter history + HL live universe in parallel
        const [lighterRes, hlLive] = await Promise.all([
            subDaily
                ? Promise.resolve({ days: mergedLighterIntradayMap(market, bucketHours), breakdown: null })
                : loadLighterForMetric(market.symbol, metric.id),
            metric.hasHl ? loadHlLive() : Promise.resolve(null),
        ]);
        if (stale()) return;

        const hlMatch = metric.hasHl ? resolveHlSymbol(market.symbol, hlLive) : null;

        // Render immediately using cached HL data (and live point for OI)
        let initialHlDays = {};
        if (hlMatch) {
            if (subDaily) {
                initialHlDays = state.hlOiHourly.get(`${hlMatch.hlSymbol}:${bucketHours}`)?.hours || new Map();
            } else if (metric.hlSource === "0xarchive_oi") {
                initialHlDays = state.hlOiCache[hlMatch.hlSymbol]?.days || {};
            } else if (metric.hlSource === "0xarchive_liq") {
                initialHlDays = state.hlLiqCache[hlMatch.hlSymbol]?.days || {};
            } else if (metric.hlSource === "hl_candle_est") {
                const mergedVol = mergeVolumeMaps(state.hlVolCache.get(hlMatch.hlSymbol)?.days, state.hlQuoteCache[hlMatch.hlSymbol]?.days);
                initialHlDays = hlFeeMapFromVolume(mergedVol, effectiveHlFeeRate(hlMatch).bps);
            }
        }

        const ctx = { metric, market, lighterRes, hlMatch, hlDays: initialHlDays, bucketHours };
        updateModel(ctx);

        const jobs = [];

        // Fetch intraday Lighter OI from 0xArchive (1h for 24H, 4h for 7D, 12h for 30D)
        // If 0xArchive returns empty on 7D/30D (e.g. newly listed market), fall back gracefully to Lighter daily exchangeMetrics.
        if (subDaily && state.hasApiKey) {
            jobs.push(loadLighterOiIntraday0xArchive(market, rangeCfg, bucketHours, { force: forceHl }).then(async (archive) => {
                if (stale()) return;
                if (archive.size > 0 || bucketHours === 1) {
                    ctx.lighterRes = { days: mergedLighterIntradayMap(market, bucketHours), breakdown: null };
                    updateModel(ctx);
                } else {
                    const dailyRes = await loadLighterForMetric(market.symbol, metric.id);
                    if (stale()) return;
                    ctx.bucketHours = 24;
                    ctx.lighterRes = dailyRes;
                    if (hlMatch && state.prefs.showHlPct) {
                        ctx.hlDays = await loadHl0xArchive("oi", hlMatch, dailyRes.days, { force: forceHl });
                        if (stale()) return;
                    }
                    updateModel(ctx);
                }
            }));
        }

        // HL comparison history when enabled
        if (metric.hasHl && state.prefs.showHlPct && hlMatch) {
            jobs.push((async () => {
                let hlDays = initialHlDays;
                if (subDaily) {
                    hlDays = state.hasApiKey ? await loadHlOiIntraday(hlMatch, rangeCfg, bucketHours, { force: forceHl }) : hlDays;
                } else if (metric.hlSource === "0xarchive_oi" && state.hasApiKey) {
                    hlDays = await loadHl0xArchive("oi", hlMatch, lighterRes.days, { force: forceHl });
                } else if (metric.hlSource === "0xarchive_liq" && state.hasApiKey) {
                    hlDays = await loadHl0xArchive("liq", hlMatch, lighterRes.days, { force: forceHl });
                } else if (metric.hlSource === "hl_candle_est") {
                    const [candleVol, quoteVol] = await Promise.all([
                        loadHlDailyVolume(hlMatch, wantedStartMsFor(lighterRes.days)),
                        state.hasApiKey ? loadHl0xArchive("candles", hlMatch, lighterRes.days, { force: forceHl }) : Promise.resolve({}),
                        state.hasApiKey ? loadHlFeeRateSample(hlMatch, { force: forceHl }) : Promise.resolve(null),
                    ]);
                    const mergedVol = mergeVolumeMaps(candleVol, quoteVol);
                    hlDays = hlFeeMapFromVolume(mergedVol, effectiveHlFeeRate(hlMatch).bps);
                }
                if (stale() || ctx.bucketHours !== bucketHours) return;
                ctx.hlDays = hlDays;
                updateModel(ctx);
            })());
        }

        // Funding stacked under Open Interest + historical prices when Price-adj is enabled
        if (metric.id === "oi") {
            const fundStart = fundingStartMs(rangeCfg, lighterRes.days, bucketHours);
            if (state.prefs.fundL) {
                jobs.push(ensureFunding("L", market.id, fundStart, subDaily).then(() => { if (!stale()) updateModel(ctx); }));
            }
            if (state.prefs.fundH && hlMatch) {
                jobs.push(ensureFunding("H", hlMatch.hlSymbol, fundStart, subDaily).then(() => { if (!stale()) updateModel(ctx); }));
            }
            if (state.prefs.priceAdj) {
                jobs.push(loadLighterPrices(market.id, bucketHours, fundStart).then(() => { if (!stale()) updateModel(ctx); }));
            }
        }

        await Promise.all(jobs);
    }

    function updateModel({ metric, market, lighterRes, hlMatch, hlDays, bucketHours }) {
        const rangeCfg = effectiveRange(metric);
        const bHours = Number.isFinite(bucketHours) ? bucketHours : bucketHoursFor(metric, rangeCfg);
        const subDaily = bHours < 24;
        const isOi = metric.id === "oi";
        const fundL = isOi && state.prefs.fundL ? fundingBuckets(state.fundCache[lighterFundingKey(market.id)], bHours) : null;
        const fundH = isOi && state.prefs.fundH && hlMatch ? fundingBuckets(state.fundCache[hlFundingKey(hlMatch.hlSymbol)], bHours) : null;
        const priceMap = isOi && state.prefs.priceAdj
            ? (state.lighterPricesCache.get(`${market.id}:${bucketUnitLabel(bHours)}`)?.prices || null)
            : null;
        const points = buildSeries({
            lighterDays: lighterRes.days,
            lighterLiveUsd: isOi ? market.liveOi1Usd : null,
            hlDays,
            hlLiveUsd: isOi ? (hlMatch?.liveOi1Usd ?? null) : null,
            breakdownDays: lighterRes.breakdown,
            rangeId: rangeCfg.id,
            bucketHours: bHours,
            fundL,
            fundH,
            priceMap,
            livePrice: isOi ? market.markPrice : null,
        });
        const feeInfo = metric.id === "fees" ? effectiveHlFeeRate(hlMatch) : null;
        const exactQuoteCount = metric.id === "fees" && hlMatch
            ? points.filter((p) => state.hlQuoteCache[hlMatch.hlSymbol]?.days?.[p.day] !== undefined).length
            : 0;
        state.model = {
            metric,
            market,
            hlMatch,
            points,
            feeInfo,
            exactQuoteCount,
            rangeId: rangeCfg.id,
            hourly: subDaily,
            bucketHours: bHours,
        };
        refresh();
    }

    // ---------- Styles ----------
    function injectStyles() {
        if (stylesInjected || document.getElementById("pp-metrics-style")) {
            stylesInjected = true;
            return;
        }
        stylesInjected = true;
        const style = document.createElement("style");
        style.id = "pp-metrics-style";
        style.textContent = `
.pp-mt-tab { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 4px; padding: 4px 10px; border: 0; border-radius: var(--radius-card, 4px); background: transparent; cursor: pointer;
  font: inherit; font-size: 12px; line-height: 16px; color: color-mix(in oklab, var(--color-ink, #f3f3f3) 80%, transparent); transition: color .15s, background-color .15s; white-space: nowrap; flex-shrink: 0; }
.pp-mt-tab:hover { color: var(--color-ink, #f3f3f3); background: color-mix(in oklab, var(--color-ink, #f3f3f3) 5%, transparent); }
.pp-mt-tab[aria-pressed="true"] { color: var(--color-ink, #f3f3f3); font-weight: var(--font-weight-medium, 485); background: var(--color-fill, #ffffff0d);
  box-shadow: inset 0 var(--hl-y, .4px) 0 0 var(--hl-top, #ffffff14), 0 0 0 .5px var(--ring-crisp, #000), 0 1px 0 0 var(--edge-under, transparent); }
:root[data-theme="light"] .pp-mt-tab[aria-pressed="true"] { background: var(--color-surface, #fff); box-shadow: inset 0 0 0 .5px var(--ring-crisp, #0002); }
[data-pp-metrics-open="1"] > button:not([data-pp-metrics-tab]) { font-weight: 400 !important; color: color-mix(in oklab, var(--color-ink, #f3f3f3) 80%, transparent) !important; }
[data-pp-metrics-open="1"] > button:not([data-pp-metrics-tab]) > span.absolute { opacity: 0 !important; }
[data-pp-metrics-bar-open="1"] > :not([data-pp-metrics-row]) { visibility: hidden !important; pointer-events: none !important; }
.pp-mt { position: absolute; left: 0; right: 0; bottom: 0; z-index: 25; display: flex; flex-direction: column; min-height: 0;
  background: linear-gradient(var(--color-fill, transparent), var(--color-fill, transparent)), var(--color-bg, #06060c);
  color: var(--color-ink, #f3f3f3); font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; }
.pp-mt button { font: inherit; }
.pp-mt-head { display: flex; align-items: center; justify-content: space-between; gap: 6px 14px; flex-wrap: wrap; padding: 7px 12px 3px; }
.pp-mt-subhead { display: flex; align-items: center; justify-content: space-between; gap: 6px 14px; flex-wrap: wrap; padding: 2px 12px 4px; }
.pp-mt-controls { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pp-mt-sep { width: 0.5px; height: 14px; background: var(--color-line, #ffffff12); margin: 0 4px; }
.pp-mt-btn { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 0; border-radius: var(--radius-card, 4px); background: transparent; cursor: pointer; white-space: nowrap;
  color: color-mix(in oklab, var(--color-ink, #f3f3f3) 75%, transparent); transition: color .15s, background-color .15s; }
.pp-mt-btn:hover { color: var(--color-ink, #f3f3f3); background: color-mix(in oklab, var(--color-ink, #f3f3f3) 5%, transparent); }
.pp-mt-btn[aria-pressed="true"] { color: var(--color-ink, #f3f3f3); font-weight: var(--font-weight-medium, 485); background: var(--color-fill, #ffffff0d);
  box-shadow: inset 0 var(--hl-y, .4px) 0 0 var(--hl-top, #ffffff14), 0 0 0 .5px var(--ring-crisp, #000), 0 1px 0 0 var(--edge-under, transparent); }
:root[data-theme="light"] .pp-mt-btn[aria-pressed="true"] { background: var(--color-surface, #fff); box-shadow: inset 0 0 0 .5px var(--ring-crisp, #0002); }
.pp-mt-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.pp-mt-summary { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; color: var(--color-meta, #8a8f98); font-size: 11px; }
.pp-mt-summary b { font-weight: var(--font-weight-medium, 485); color: var(--color-ink, #f3f3f3); margin-left: 4px; }
.pp-mt-summary .pp-mt-up { color: var(--color-up, #26c281); }
.pp-mt-summary .pp-mt-down { color: var(--color-down, #ea5455); }
.pp-mt-note { padding: 0 12px 4px; font-size: 11px; color: var(--color-warn, #f5b83d); }
.pp-mt-note.pp-err { color: var(--color-down, #ea5455); }
.pp-mt-note.pp-info { color: var(--color-meta, #8a8f98); }
.pp-mt-chart { position: relative; flex: 1; min-height: 140px; }
.pp-mt-depth-host { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.pp-mt-chart svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; overflow: visible; }
.pp-mt-chart text { fill: var(--color-meta, #8a8f98); font-size: 10px; font-variant-numeric: tabular-nums; }
.pp-mt-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; padding: 0 24px; color: var(--color-meta, #8a8f98); }
.pp-mt-tip { position: absolute; z-index: 2; pointer-events: none; min-width: 205px; display: flex; flex-direction: column; gap: 4px;
  padding: 7px 10px; border: .5px solid var(--color-line, #ffffff12); border-radius: var(--radius-card, 4px); font-size: 11px; line-height: 1.2;
  color: var(--color-meta, #8a8f98); background: var(--color-overlay, var(--color-elevated, #26262c)); box-shadow: var(--shadow-elevate-popover, 0 4px 8px #0008); }
.pp-mt-tip-date { color: var(--color-ink, #f3f3f3); font-weight: var(--font-weight-medium, 485); margin-bottom: 1px; }
.pp-mt-tip-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
.pp-mt-tip-sub { font-size: 10px; padding-left: 12px; color: var(--color-meta, #8a8f98); }
.pp-mt-tip-lbl { display: inline-flex; align-items: center; gap: 5px; }
.pp-mt-tip-row b { font-weight: var(--font-weight-medium, 485); color: var(--color-ink, #f3f3f3); }
.pp-mt-pop { position: absolute; z-index: 3; width: 370px; max-width: calc(100% - 20px); max-height: calc(100% - 56px); overflow: auto; display: flex; flex-direction: column; gap: 8px;
  padding: 12px; border-radius: 6px; border: .5px solid var(--color-line, #ffffff12);
  background: var(--color-elevated, #26262c); box-shadow: var(--shadow-elevate-popover, 0 4px 8px #0008); }
.pp-mt-pop-title { font-size: 11px; font-weight: var(--font-weight-medium, 485); color: var(--color-ink, #f3f3f3); display: flex; justify-content: space-between; align-items: center; }
.pp-mt-pop-sep { height: .5px; margin: 2px 0; background: var(--color-line, #ffffff12); }
.pp-mt-pop p { margin: 0; font-size: 11px; color: var(--color-meta, #8a8f98); line-height: 1.4; }
.pp-mt-pop-row { display: flex; gap: 6px; align-items: center; }
.pp-mt-pop input { flex: 1; min-width: 0; font: inherit; font-size: 11px; color: var(--color-ink, #f3f3f3); background: var(--color-fill, #ffffff0d);
  border: .5px solid var(--color-line, #ffffff12); border-radius: var(--radius-card, 4px); padding: 4px 7px; outline: none; }
.pp-mt-pop input:focus { border-color: var(--color-meta, #8a8f98); }
.pp-mt-cta { padding: 3px 10px; border: 0; border-radius: var(--radius-card, 4px); cursor: pointer; background: var(--color-ink, #f3f3f3); color: var(--color-bg, #06060c); font-weight: var(--font-weight-medium, 485); }
.pp-mt-status { font-size: 11px; color: var(--color-up, #26c281) !important; }
.pp-mt-status.pp-err { color: var(--color-down, #ea5455) !important; }
`;
        (document.head || document.documentElement).appendChild(style);
    }

    // ---------- DOM Helpers ----------
    function el(tag, props = {}, children = []) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === "class") node.className = v;
            else if (k === "text") node.textContent = v;
            else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
            else node.setAttribute(k, v);
        }
        for (const child of [].concat(children)) if (child) node.append(child);
        return node;
    }

    function svgEl(tag, attrs = {}) {
        const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        return node;
    }

    function dot(color) {
        const d = el("span", { class: "pp-mt-dot" });
        d.style.backgroundColor = color;
        return d;
    }

    // ---------- Tab Discovery & Mounting ----------
    function tabLabel(elNode) {
        if (!elNode) return "";
        const visible = elNode.querySelector('span:not([aria-hidden="true"]) > span:not([aria-hidden="true"])');
        if (visible) return visible.textContent.trim();
        const raw = (elNode.textContent || "").trim();
        if (raw.length >= 2 && raw.length % 2 === 0) {
            const half = raw.slice(0, raw.length / 2);
            if (half === raw.slice(raw.length / 2)) return half;
        }
        return raw;
    }

    function findMainTabs() {
        if (cachedTabRefs && cachedTabRefs.tabRow.isConnected && cachedTabRefs.detailsBtn.isConnected) {
            return cachedTabRefs;
        }
        const candidates = document.querySelectorAll('button:not([data-pp-metrics-tab]), [role="tab"]:not([data-pp-metrics-tab])');
        for (const btn of candidates) {
            if (tabLabel(btn) !== "Price") continue;
            const tabRow = btn.parentElement;
            if (!tabRow) continue;
            const siblings = [...tabRow.querySelectorAll(':scope > button:not([data-pp-metrics-tab]), :scope > [role="tab"]:not([data-pp-metrics-tab])')];
            const funding = siblings.find((t) => tabLabel(t) === "Funding");
            const details = siblings.find((t) => tabLabel(t) === "Details");
            if (details && (funding || siblings.length >= 2)) {
                cachedTabRefs = { tabRow, priceBtn: btn, fundingBtn: funding || null, detailsBtn: details };
                return cachedTabRefs;
            }
        }
        cachedTabRefs = null;
        return null;
    }

    function findChartContainer(tabRow) {
        const primaryBar = tabRow.parentElement;
        if (!primaryBar) return null;
        let node = primaryBar.parentElement;
        while (node && node !== document.body) {
            if (node.clientHeight >= 240 && node.clientWidth >= 280) {
                return { container: node, primaryBar };
            }
            node = node.parentElement;
        }
        return null;
    }

    function applyTabActiveAttrs(refs, open) {
        if (!refs) return;
        const { tabRow } = refs;
        const tab = tabRow.querySelector(":scope > [data-pp-metrics-tab]");
        if (tab) {
            tab.setAttribute("aria-pressed", String(open));
            tab.setAttribute("aria-selected", String(open));
            tab.setAttribute("data-state", open ? "active" : "inactive");
        }
        tabRow.setAttribute("data-pp-metrics-row", "1");
        if (open) {
            tabRow.setAttribute("data-pp-metrics-open", "1");
            tabRow.parentElement?.setAttribute("data-pp-metrics-bar-open", "1");
        } else {
            tabRow.removeAttribute("data-pp-metrics-open");
            tabRow.parentElement?.removeAttribute("data-pp-metrics-bar-open");
        }
    }

    function ensureMetricsTab(refs) {
        const { tabRow } = refs;
        if (!boundTabRows.has(tabRow)) {
            boundTabRows.add(tabRow);
            tabRow.addEventListener("click", (e) => {
                if (!state.open) return;
                const clickedTab = e.target?.closest?.('button, [role="tab"]');
                if (clickedTab && !clickedTab.hasAttribute("data-pp-metrics-tab")) {
                    setOpen(false);
                }
            }, true);
        }

        let tab = tabRow.querySelector(":scope > [data-pp-metrics-tab]");
        if (!tab) {
            tab = el("button", {
                type: "button",
                class: "pp-mt-tab",
                "data-pp-metrics-tab": "",
                title: "Historical Open Interest, Fees & Liquidations (Lighter Pro)",
                text: "Metrics",
                onclick: (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOpen(!state.open);
                    tick();
                },
            });
            // Match Lighter's native PillTabs typography & padding pixel-for-pixel
            try {
                const cs = getComputedStyle(refs.detailsBtn);
                if (cs.fontSize) tab.style.fontSize = cs.fontSize;
                if (cs.lineHeight) tab.style.lineHeight = cs.lineHeight;
                if (cs.padding) tab.style.padding = cs.padding;
            } catch (e) {}
            tabRow.appendChild(tab);
        } else if (tabRow.lastElementChild !== tab) {
            tabRow.appendChild(tab);
        }
        applyTabActiveAttrs(refs, state.open);
        return tab;
    }

    function setOpen(open) {
        if (open === state.open) return;
        state.open = open;
        applyTabActiveAttrs(cachedTabRefs, open);
        if (!open) {
            lastMarketKey = null;
            hideTip();
            window._PP_proDepth?.unmountEmbedded?.();
            if (ui) ui.pop.style.display = "none";
            ui?.root.remove();
            return;
        }
        lastMarketKey = location.pathname;
        loadCurrentMarketData();
    }

    function mountPanel(tabRow) {
        const found = findChartContainer(tabRow);
        if (!found) return false;
        const { container, primaryBar } = found;
        const wasNew = !ui;
        ui ??= buildUI();
        if (getComputedStyle(container).position === "static") container.style.position = "relative";
        const attached = ui.root.parentElement !== container;
        if (attached) container.appendChild(ui.root);
        const top = `${Math.max(0, Math.round(primaryBar.getBoundingClientRect().bottom - container.getBoundingClientRect().top))}px`;
        if (ui.root.style.top !== top) ui.root.style.top = top;
        if (wasNew || attached) refresh();
        return true;
    }

    // ---------- Panel UI ----------
    function buildUI() {
        const metricBtns = METRICS.map((m) => el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-metric-cat": m.id,
            text: m.label,
            onclick: () => setMetric(m.id),
        }));

        const rangeBtns = RANGES.map((r) => el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-range": r.id,
            text: r.id,
            onclick: () => setRange(r.id),
        }));

        const keyBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            title: "Configure Lighter Read-Only Token, 0xArchive API Key & HL Fee estimate bps",
            onclick: () => toggleKeyPanel(),
        });

        const usdDot = dot(METRICS[0].color);
        const usdLabel = el("span");
        const usdBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-series": "usd",
            onclick: () => toggleSeries("showUsd"),
        }, [usdDot, usdLabel]);

        const hlDot = dot(HL_PCT_COLOR);
        const hlLabel = el("span");
        const hlBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-series": "hl",
            onclick: () => toggleSeries("showHlPct"),
        }, [hlDot, hlLabel]);

        const sideSep = el("span", { class: "pp-mt-sep" });
        const sideBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            title: "Toggle 1-sided (industry standard: longs only) vs 2-sided (longs + shorts, as shown in Lighter header). The % of HL ratio is invariant.",
            onclick: () => {
                state.prefs.sideMode = state.prefs.sideMode === "single" ? "double" : "single";
                savePrefs();
                refresh();
            },
        });

        const priceAdjBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-price-adj": "1",
            text: "Price-adj",
            title: "Show Open Interest in native units (OI USD ÷ close price) to strip out price moves; % change reflects pure position growth/unwinding",
            onclick: () => {
                state.prefs.priceAdj = !state.prefs.priceAdj;
                savePrefs();
                loadCurrentMarketData();
            },
        });

        const logSep = el("span", { class: "pp-mt-sep" });
        const logBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-scale": "log",
            text: "Log",
            title: "Toggle logarithmic Y-axis (applies to both USD and % of HL)",
            onclick: () => {
                state.prefs.logScale = !state.prefs.logScale;
                savePrefs();
                refresh();
            },
        });

        const fundSep = el("span", { class: "pp-mt-sep" });
        const fundLBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-series": "fundL",
            title: "Stack Lighter's settled hourly funding under open interest (per hour on 24H, daily sum otherwise). Positive: longs pay shorts.",
            onclick: () => toggleFunding("fundL"),
        }, [dot(FUND_L_COLOR), el("span", { text: "Lighter Funding" })]);
        const fundHBtn = el("button", {
            type: "button",
            class: "pp-mt-btn",
            "data-series": "fundH",
            title: "Stack Hyperliquid's settled hourly funding under open interest (per hour on 24H, daily sum otherwise). Positive: longs pay shorts.",
            onclick: () => toggleFunding("fundH"),
        }, [dot(FUND_H_COLOR), el("span", { text: "HL Funding" })]);

        const rangeWrap = el("div", { class: "pp-mt-controls" }, [...rangeBtns, el("span", { class: "pp-mt-sep" })]);
        const head = el("div", { class: "pp-mt-head" }, [
            el("div", { class: "pp-mt-controls" }, metricBtns),
            el("div", { class: "pp-mt-controls" }, [rangeWrap, keyBtn]),
        ]);

        const seriesControls = el("div", { class: "pp-mt-controls" }, [usdBtn, hlBtn, sideSep, sideBtn, priceAdjBtn, logSep, logBtn, fundSep, fundLBtn, fundHBtn]);
        const summary = el("div", { class: "pp-mt-summary" });
        const subhead = el("div", { class: "pp-mt-subhead" }, [seriesControls, summary]);
        const notes = el("div");

        const svg = svgEl("svg");
        const empty = el("div", { class: "pp-mt-empty" });
        const tip = el("div", { class: "pp-mt-tip" });
        tip.style.display = "none";
        const chart = el("div", { class: "pp-mt-chart" }, [svg, empty, tip]);
        const depthHost = el("div", { class: "pp-mt-depth-host" });
        depthHost.style.display = "none";
        const pop = el("div", { class: "pp-mt-pop" });
        pop.style.display = "none";
        const root = el("div", { class: "pp-mt" }, [head, subhead, notes, chart, depthHost, pop]);

        let hoverRaf = 0;
        let pendingHover = null;
        let resizeRaf = 0;

        chart.addEventListener("mouseenter", () => {
            if (ui) ui.svgRect = svg.getBoundingClientRect();
        });
        chart.addEventListener("mousemove", (e) => {
            pendingHover = { clientX: e.clientX, clientY: e.clientY };
            if (hoverRaf) return;
            hoverRaf = requestAnimationFrame(() => {
                hoverRaf = 0;
                const ev = pendingHover;
                pendingHover = null;
                if (!ev || !state.model?.points?.length || !ui?.geom) return;
                const rect = ui.svgRect || (ui.svgRect = svg.getBoundingClientRect());
                const { left, width } = ui.geom;
                const px = ev.clientX - rect.left;
                if (px < left || px > left + width) {
                    hideTip();
                    return;
                }
                const pts = state.model.points;
                const t = width > 0 ? Math.max(0, Math.min(1, (px - left) / width)) : 0;
                state.hoverIdx = pts.length === 1 ? 0 : Math.round(t * (pts.length - 1));
                renderTip(px, ev.clientY - rect.top);
            });
        });
        chart.addEventListener("mouseleave", () => {
            pendingHover = null;
            hideTip();
        });
        new ResizeObserver(() => {
            if (resizeRaf) return;
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = 0;
                if (ui) ui.svgRect = null;
                renderChart();
            });
        }).observe(chart);

        return {
            root, metricBtns, rangeBtns, rangeWrap, keyBtn, subhead,
            usdBtn, usdDot, usdLabel, hlBtn, hlDot, hlLabel, sideSep, sideBtn, priceAdjBtn, logSep, logBtn, fundSep, fundLBtn, fundHBtn,
            summary, notes, svg, empty, tip, chart, depthHost, pop,
            geom: null, svgRect: null, cross: null, dotUsd: null, dotHl: null,
            lastTipPos: null, popStatus: null, roStatus: null, bpsStatus: null,
        };
    }

    function setMetric(metricId) {
        if (!METRIC_BY_ID[metricId] || state.prefs.metric === metricId) return;
        const wasProDepth = activeMetric().isProDepth;
        state.prefs.metric = metricId;
        state.hoverIdx = null;
        if (!METRIC_BY_ID[metricId].hasHl && !METRIC_BY_ID[metricId].isProDepth) state.prefs.showUsd = true;
        savePrefs();
        if (wasProDepth && !METRIC_BY_ID[metricId].isProDepth) {
            window._PP_proDepth?.unmountEmbedded?.();
            refresh();
        }
        loadCurrentMarketData();
    }

    function toggleSeries(key) {
        const metric = activeMetric();
        if (!metric.hasHl) return;
        const other = key === "showUsd" ? "showHlPct" : "showUsd";
        if (state.prefs[key] && !state.prefs[other]) return;
        state.prefs[key] = !state.prefs[key];
        savePrefs();
        if (key === "showHlPct" && state.prefs.showHlPct) {
            loadCurrentMarketData();
        } else {
            refresh();
        }
    }

    function toggleFunding(key) {
        state.prefs[key] = !state.prefs[key];
        savePrefs();
        loadCurrentMarketData();
    }

    function setRange(rangeId) {
        if (state.prefs.range === rangeId) return;
        state.prefs.range = rangeId;
        state.hoverIdx = null;
        savePrefs();
        loadCurrentMarketData();
    }

    function hideTip() {
        state.hoverIdx = null;
        if (!ui) return;
        ui.tip.style.display = "none";
        if (ui.cross) ui.cross.style.display = "none";
        if (ui.dotUsd) ui.dotUsd.style.display = "none";
        if (ui.dotHl) ui.dotHl.style.display = "none";
    }

    // ---------- API Keys & Settings Popover ----------
    function toggleKeyPanel(force) {
        if (!ui) return;
        const show = force ?? ui.pop.style.display === "none";
        ui.pop.style.display = show ? "" : "none";
        ui.popStatus = null;
        ui.roStatus = null;
        ui.bpsStatus = null;
        if (show) {
            renderKeyPanel();
            const btnRect = ui.keyBtn.getBoundingClientRect();
            const rootRect = ui.root.getBoundingClientRect();
            const left = btnRect.right - rootRect.left - ui.pop.offsetWidth;
            const top = btnRect.bottom - rootRect.top + 6;
            ui.pop.style.left = `${Math.max(10, Math.min(left, ui.root.clientWidth - ui.pop.offsetWidth - 10))}px`;
            ui.pop.style.top = `${top}px`;
        }
        renderHeader();
    }

    function renderKeyPanel() {
        if (!ui || ui.pop.style.display === "none") return;
        const auth = window._PP_lighterAuth;
        const hasRo = !!auth?.hasConfiguredToken();
        const rejected = auth?.rejectedStatus?.() || null;
        const siteLabel = BACKEND.isMainnet ? "app.lighter.xyz" : "robinhoodchain.lighter.xyz";

        // Section 1: Lighter Read-Only Token
        const roInput = el("input", {
            type: "password",
            placeholder: hasRo ? "Token saved — paste new ro:... token to replace" : "ro:account:... (read-only token)",
            spellcheck: "false",
        });
        roInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") saveRo();
            if (e.key === "Escape") toggleKeyPanel(false);
        });

        const saveRo = async () => {
            const val = roInput.value.trim();
            if (!val) {
                ui.roStatus = { text: "Paste a read-only token first.", err: true };
                renderKeyPanel();
                return;
            }
            if (auth) await auth.saveToken(val);
            const warnNonRo = !val.startsWith("ro:") ? " (Tip: prefer a ro:... read-only token.)" : "";
            ui.roStatus = { text: `Saved — Lighter REST requests now use your account's rate limit.${warnNonRo}`, err: false };
            renderHeader();
            renderKeyPanel();
            loadCurrentMarketData();
        };

        const clearRo = async () => {
            if (auth) await auth.saveToken("");
            ui.roStatus = { text: "Lighter token removed (using IP rate limit).", err: false };
            renderHeader();
            renderKeyPanel();
        };

        const roBadge = rejected ? `Rejected (HTTP ${rejected})` : (hasRo ? "Active ✓" : "Not set");

        // Section 2: 0xArchive API Key (historical Hyperliquid OI & Liquidation Volume)
        const input = el("input", {
            type: "password",
            placeholder: state.hasApiKey ? "Key saved — paste new key to replace" : "Paste 0xArchive API key (0xa_...)",
            spellcheck: "false",
        });
        input.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") saveKey();
            if (e.key === "Escape") toggleKeyPanel(false);
        });

        const saveKey = () => {
            const val = input.value.trim();
            if (!val) {
                ui.popStatus = { text: "Paste an API key first.", err: true };
                renderKeyPanel();
                return;
            }
            storageSet({ [API_KEY_STORAGE]: val });
            state.hasApiKey = true;
            state.hlError = null;
            state.hlPlanLimited30d = false;
            ui.popStatus = { text: "Saved. Fetching Hyperliquid history…", err: false };
            renderKeyPanel();
            loadCurrentMarketData({ forceHl: true });
        };

        const clearKey = () => {
            try { chrome.storage.local.remove(API_KEY_STORAGE); } catch (e) {}
            state.hasApiKey = false;
            state.hlError = null;
            state.hlPlanLimited30d = false;
            ui.popStatus = { text: "API key removed.", err: false };
            renderKeyPanel();
            refresh();
        };

        const clearCache = () => {
            state.hlOiCache = {};
            state.hlLiqCache = {};
            state.hlQuoteCache = {};
            state.hlFeeRateCache = {};
            state.hlOiHourly = new Map();
            state.fundCache = {};
            try { chrome.storage.local.remove([HL_OI_CACHE_KEY, HL_LIQ_CACHE_KEY, HL_VOL_CACHE_KEY, HL_FEE_RATE_CACHE_KEY, FUNDING_CACHE_KEY]); } catch (e) {}
            ui.popStatus = { text: "Cached HL history, funding history & fee samples cleared.", err: false };
            renderKeyPanel();
            if (state.hasApiKey) loadCurrentMarketData({ forceHl: true });
            else refresh();
        };

        // Section 3: HL effective fee rate (Auto fill-sampled via 0xArchive, or manual bps)
        const bpsInput = el("input", {
            type: "number",
            step: "0.1",
            min: "0.1",
            max: "50",
            value: String(state.prefs.hlFeeBps),
        });
        bpsInput.style.maxWidth = "84px";
        bpsInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") saveBps();
            if (e.key === "Escape") toggleKeyPanel(false);
        });
        const saveBps = () => {
            const v = parseFloat(bpsInput.value);
            if (!Number.isFinite(v) || v <= 0 || v > 50) {
                ui.bpsStatus = { text: "Enter a value between 0.1 and 50 bps.", err: true };
                renderKeyPanel();
                return;
            }
            state.prefs.hlFeeBps = Math.round(v * 100) / 100;
            state.prefs.hlFeeAuto = false;
            savePrefs();
            ui.bpsStatus = { text: `Manual override: ${state.prefs.hlFeeBps} bps.`, err: false };
            renderKeyPanel();
            if (state.prefs.metric === "fees") loadCurrentMarketData();
        };
        const resetAutoBps = () => {
            state.prefs.hlFeeAuto = true;
            savePrefs();
            ui.bpsStatus = { text: state.hasApiKey ? "Auto-sampling per-market fee rate from 0xArchive fills." : `Auto enabled (using ${state.prefs.hlFeeBps} bps fallback until 0xArchive key is set).`, err: false };
            renderKeyPanel();
            if (state.prefs.metric === "fees") loadCurrentMarketData({ forceHl: true });
        };

        const children = [
            el("div", { class: "pp-mt-pop-title" }, [
                el("span", { text: `Lighter Read-Only Token (${siteLabel})` }),
                el("span", { class: rejected ? "pp-mt-status pp-err" : hasRo ? "pp-mt-status" : "", text: roBadge }),
            ]),
            el("p", { text: "Sent as Authorization on Lighter REST requests (Metrics, Pro Depth, Market Columns, Funding) so requests count against your account's tier (e.g. Builder 240k/min) instead of the 60/min IP cap. Only use a read-only (ro:...) token." }),
            el("div", { class: "pp-mt-pop-row" }, [
                roInput,
                el("button", { type: "button", class: "pp-mt-cta", text: "Save", onclick: saveRo }),
                hasRo ? el("button", { type: "button", class: "pp-mt-btn", text: "Clear", onclick: clearRo }) : null,
            ]),
            rejected ? el("p", { class: "pp-mt-status pp-err", text: `Token was rejected with HTTP ${rejected}; falling back to unauthenticated requests.` }) : null,
            ui.roStatus ? el("p", { class: `pp-mt-status${ui.roStatus.err ? " pp-err" : ""}`, text: ui.roStatus.text }) : null,

            el("div", { class: "pp-mt-pop-sep" }),

            el("div", { class: "pp-mt-pop-title" }, [
                el("span", { text: "0xArchive API Key (HL OI & Liq Volume)" }),
                el("span", { class: state.hasApiKey ? "pp-mt-status" : "", text: state.hasApiKey ? "Saved ✓" : "Not set" }),
            ]),
            el("p", { text: "Used for historical daily Hyperliquid OI and Liquidation Volume. Free keys cover 30 days and daily bars cache locally over time." }),
            el("div", { class: "pp-mt-pop-row" }, [
                input,
                el("button", { type: "button", class: "pp-mt-cta", text: "Save", onclick: saveKey }),
            ]),
            ui.popStatus ? el("p", { class: `pp-mt-status${ui.popStatus.err ? " pp-err" : ""}`, text: ui.popStatus.text }) : null,
            el("div", { class: "pp-mt-pop-row" }, [
                state.hasApiKey ? el("button", { type: "button", class: "pp-mt-btn", text: "Clear 0xArchive key", onclick: clearKey }) : null,
                el("button", { type: "button", class: "pp-mt-btn", text: "Clear HL cache", onclick: clearCache }),
            ]),

            el("div", { class: "pp-mt-pop-sep" }),

            el("div", { class: "pp-mt-pop-title" }, [
                el("span", { text: "HL Effective Fee Rate (Fees % of HL)" }),
                el("span", { text: state.prefs.hlFeeAuto && state.hasApiKey ? "Auto (sampled)" : `${state.prefs.hlFeeBps} bps` }),
            ]),
            el("p", { text: "With a 0xArchive key, Auto samples 1,000 real fills per market (taker + maker net of builder fee, cached 24h) and uses exact daily quote_volume. Otherwise falls back to manual bps." }),
            el("div", { class: "pp-mt-pop-row" }, [
                bpsInput,
                el("button", { type: "button", class: "pp-mt-cta", text: "Apply", onclick: saveBps }),
                el("button", { type: "button", class: "pp-mt-btn", "aria-pressed": String(state.prefs.hlFeeAuto), text: "Auto", onclick: resetAutoBps }),
                el("button", { type: "button", class: "pp-mt-btn", text: "Close", onclick: () => toggleKeyPanel(false) }),
            ]),
            ui.bpsStatus ? el("p", { class: `pp-mt-status${ui.bpsStatus.err ? " pp-err" : ""}`, text: ui.bpsStatus.text }) : null,
        ];
        ui.pop.replaceChildren(...children.filter(Boolean));
    }

    // ---------- Render ----------
    function usdMultiplier(metric) {
        return metric.hasSideMode && state.prefs.sideMode === "double" ? 2 : 1;
    }

    function sideLabel() {
        return state.prefs.sideMode === "double" ? "2-sided" : "1-sided";
    }

    function refresh() {
        if (!state.open || !ui) return;
        const metric = activeMetric();
        renderHeader();
        if (metric.isProDepth) {
            ui.subhead.style.display = "none";
            ui.notes.style.display = "none";
            ui.chart.style.display = "none";
            ui.rangeWrap.style.display = "none";
            ui.depthHost.style.display = "";
            window._PP_proDepth?.mountEmbedded?.(ui.depthHost);
            return;
        }
        window._PP_proDepth?.unmountEmbedded?.();
        ui.depthHost.style.display = "none";
        ui.subhead.style.display = "";
        ui.notes.style.display = "";
        ui.chart.style.display = "";
        ui.rangeWrap.style.display = "";
        renderChart();
        if (state.hoverIdx !== null && ui.lastTipPos) renderTip(ui.lastTipPos.x, ui.lastTipPos.y);
    }

    function renderHeader() {
        const metric = activeMetric();
        for (const b of ui.metricBtns) {
            b.setAttribute("aria-pressed", String(b.dataset.metricCat === metric.id));
        }
        const effRange = effectiveRange(metric);
        for (const b of ui.rangeBtns) {
            const cfg = RANGES.find((r) => r.id === b.dataset.range);
            b.style.display = cfg?.oiOnly && metric.id !== "oi" ? "none" : "";
            b.setAttribute("aria-pressed", String(b.dataset.range === effRange.id));
        }

        const hasRo = !!window._PP_lighterAuth?.hasToken();
        const roRejected = !!window._PP_lighterAuth?.rejectedStatus?.();
        const keyParts = [];
        if (hasRo) keyParts.push("RO");
        if (state.hasApiKey) keyParts.push("0xA");
        ui.keyBtn.textContent = roRejected ? "API keys ⚠" : (keyParts.length ? `API keys (${keyParts.join("+")})` : "API keys");
        ui.keyBtn.setAttribute("aria-pressed", String(ui.pop.style.display !== "none"));

        if (metric.isProDepth) return;

        const isAdj = metric.id === "oi" && state.prefs.priceAdj;
        const unitSym = state.market?.symbol || "Units";
        ui.usdDot.style.backgroundColor = metric.color;
        ui.usdLabel.textContent = isAdj ? `OI (${unitSym})` : metric.usdLabel;
        ui.usdBtn.setAttribute("aria-pressed", String(metric.hasHl ? state.prefs.showUsd : true));

        if (metric.hasHl) {
            ui.hlBtn.style.display = "";
            ui.hlLabel.textContent = metric.hlLabel;
            ui.hlBtn.setAttribute("aria-pressed", String(state.prefs.showHlPct));
        } else {
            ui.hlBtn.style.display = "none";
        }

        ui.sideSep.style.display = metric.hasSideMode ? "" : "none";
        ui.sideBtn.style.display = metric.hasSideMode ? "" : "none";
        ui.priceAdjBtn.style.display = metric.hasSideMode ? "" : "none";
        if (metric.hasSideMode) {
            ui.sideBtn.textContent = sideLabel();
            ui.sideBtn.setAttribute("aria-pressed", String(state.prefs.sideMode === "double"));
            ui.priceAdjBtn.setAttribute("aria-pressed", String(state.prefs.priceAdj));
        }
        ui.logBtn.setAttribute("aria-pressed", String(state.prefs.logScale));
        const fundVisible = metric.id === "oi";
        for (const node of [ui.fundSep, ui.fundLBtn, ui.fundHBtn]) node.style.display = fundVisible ? "" : "none";
        ui.fundLBtn.setAttribute("aria-pressed", String(state.prefs.fundL));
        ui.fundHBtn.setAttribute("aria-pressed", String(state.prefs.fundH));

        // Summary strip
        ui.summary.replaceChildren();
        const model = state.model;
        if (model?.points?.length && model.metric.id === metric.id) {
            const pts = model.points;
            const mult = usdMultiplier(metric);

            if (metric.id === "oi") {
                const valField = isAdj ? "lighterCoins" : "lighterUsd";
                const hlField = isAdj ? "hlCoins" : "hlUsd";
                const fmtVal = (v) => (isAdj ? formatQty(v, model.market.symbol) : formatUSD(v));
                const withOi = pts.filter((p) => p[valField] !== null);
                const first = withOi[0];
                const last = withOi[withOi.length - 1];
                const oiVal = last ? last[valField] * mult : null;
                if (last) {
                    const oiItem = el("span", {}, [
                        `Lighter OI (${sideLabel()}${isAdj ? `, ${model.market.symbol}` : ""})`,
                        el("b", { text: fmtVal(oiVal) }),
                    ]);
                    if (withOi.length > 1 && first[valField] > 0) {
                        const chg = ((last[valField] - first[valField]) / first[valField]) * 100;
                        oiItem.append(" ", el("span", { class: chg >= 0 ? "pp-mt-up" : "pp-mt-down", text: `(${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%)` }));
                    }
                    ui.summary.append(oiItem);
                }

                const tail = pts[pts.length - 1];
                if (model.hlMatch) {
                    const fallbackHl = model.hlMatch.liveOi1Usd !== null
                        ? (isAdj ? (model.market.markPrice > 0 ? (model.hlMatch.liveOi1Usd / model.market.markPrice) * mult : null) : model.hlMatch.liveOi1Usd * mult)
                        : null;
                    const hlOi = tail[hlField] !== null ? tail[hlField] * mult : fallbackHl;
                    const pct = tail.hlPct !== null ? tail.hlPct : (hlOi > 0 && oiVal !== null ? (oiVal / hlOi) * 100 : null);
                    if (hlOi !== null) ui.summary.append(el("span", {}, [`HL OI (${model.hlMatch.hlSymbol})`, el("b", { text: fmtVal(hlOi) })]));
                    if (pct !== null) ui.summary.append(el("span", {}, ["% of HL", el("b", { text: formatPct(pct) })]));
                }

                // Funding: average annualized rate + cumulative paid over the settled hours in view
                const showFLSum = state.prefs.fundL;
                const showFHSum = state.prefs.fundH && !!model.hlMatch;
                if (showFLSum || showFHSum) {
                    const cumSum = computeCumulativeFunding(pts, showFLSum, showFHSum);
                    for (const [on, field, nField, label, cumVal] of [
                        [showFLSum, "fundL", "fundLn", "Lighter Fnd", cumSum.lastL],
                        [showFHSum, "fundH", "fundHn", "HL Fnd", cumSum.lastH],
                    ]) {
                        if (!on) continue;
                        let sum = 0, hours = 0;
                        for (const p of pts) {
                            if (p[field] === null) continue;
                            sum += p[field];
                            hours += p[nField];
                        }
                        const apr = fundingApr(sum, hours);
                        if (apr !== null) {
                            ui.summary.append(el("span", { title: `Cumulative over ${hours} settled hours (and annualized APR)` }, [
                                label,
                                el("b", { class: cumVal >= 0 ? "pp-mt-up" : "pp-mt-down", text: formatRate(cumVal) }),
                                ` (${formatRate(apr)} APR)`,
                            ]));
                        }
                    }
                    if (showFLSum && showFHSum && cumSum.hasDelta) {
                        ui.summary.append(el("span", { title: "Cumulative Lighter − HL funding delta across overlapping buckets (+ = Lighter longs paid more)" }, [
                            "Cumul Δ (L−HL)",
                            el("b", { style: `color:${FUND_DELTA_COLOR}`, text: formatRate(cumSum.lastDelta) }),
                        ]));
                    }
                }
            } else {
                // Daily flow metrics (Fees, Liq Volume, Liq Fees): show Period Total + HL overlap share
                let sumLighter = 0, sumMaker = 0, sumTaker = 0, sumOverlapLighter = 0, sumOverlapHl = 0, maxDay = 0;
                for (const p of pts) {
                    sumLighter += p.lighterUsd;
                    if (p.lighterUsd > maxDay) maxDay = p.lighterUsd;
                    if (p.extra) { sumMaker += p.extra.maker || 0; sumTaker += p.extra.taker || 0; }
                    if (p.hlUsd !== null) {
                        sumOverlapLighter += p.lighterUsd;
                        sumOverlapHl += p.hlUsd;
                    }
                }
                ui.summary.append(el("span", {}, [
                    `${effRange.id} Total`,
                    el("b", { text: formatUSD(sumLighter) }),
                ]));
                if (metric.id === "fees") {
                    ui.summary.append(el("span", {}, [
                        "Maker / Taker",
                        el("b", { text: `${formatUSD(sumMaker)} / ${formatUSD(sumTaker)}` }),
                    ]));
                }
                if (metric.id === "liqFees") {
                    ui.summary.append(el("span", {}, ["Daily Avg", el("b", { text: formatUSD(sumLighter / pts.length) })]));
                    ui.summary.append(el("span", {}, ["Peak Day", el("b", { text: formatUSD(maxDay) })]));
                }
                if (metric.hasHl && sumOverlapHl > 0) {
                    const share = (sumOverlapLighter / sumOverlapHl) * 100;
                    const feeInfo = model.feeInfo;
                    const hlLbl = metric.id === "fees"
                        ? `HL Est. (@${feeInfo ? feeInfo.bps : state.prefs.hlFeeBps}bps${feeInfo?.sampled ? " sampled" : ""})`
                        : "HL Total";
                    ui.summary.append(el("span", {}, [hlLbl, el("b", { text: formatUSD(sumOverlapHl) })]));
                    ui.summary.append(el("span", {}, [metric.hlLabel, el("b", { text: formatPct(share) })]));
                }
            }
        }

        // Notes / status banners
        ui.notes.replaceChildren();
        const note = (text, cls = "") => ui.notes.append(el("div", { class: `pp-mt-note ${cls}`, text }));
        if (state.lighterError) note(`Couldn't load Lighter ${metric.label.toLowerCase()}: ${state.lighterError}.`, "pp-err");
        if (metric.id === "oi" && model?.bucketHours === 1 && model.metric.id === "oi") {
            const recorded = model.points.filter((p) => p.lighterUsd !== null && !p.isLive).length;
            if (recorded < model.points.length - 1 && !state.hasApiKey) {
                note(`Lighter's API only keeps daily OI, so 1h Lighter OI is recorded while a Lighter tab is open (${recorded}/${model.points.length - 1} past hours) — add a 0xArchive key in API keys to backfill.`, "pp-info");
            }
        }
        if (metric.id === "oi" && (state.prefs.fundL || state.prefs.fundH)) {
            if (state.fundError) note(`Couldn't load funding history: ${state.fundError}.`, "pp-err");
            else if (state.loadingFunding) note("Loading funding history…", "pp-info");
            if (state.prefs.fundH && model?.market && !model.hlMatch && !state.prefs.showHlPct) {
                note(`No matching Hyperliquid perpetual found for ${model.market.symbol}, so HL funding is unavailable.`, "pp-info");
            }
        }

        const needs0xA = metric.hlSource === "0xarchive_oi" || metric.hlSource === "0xarchive_liq";
        if (metric.hasHl && state.prefs.showHlPct && model?.market) {
            if (!model.hlMatch) {
                note(`No matching Hyperliquid perpetual found for ${model.market.symbol}.`, "pp-info");
            } else if (needs0xA && !state.hasApiKey) {
                note(`Add a free 0xArchive API key in API keys (top-right) to plot historical ${metric.hlLabel}.`, "pp-info");
            } else if (state.hlError) {
                note(`${needs0xA ? "0xArchive" : "Hyperliquid"} error: ${state.hlError}.`, "pp-err");
            } else if (state.loadingHl) {
                note(`Loading Hyperliquid ${metric.label.toLowerCase()}…`, "pp-info");
            } else if (needs0xA && state.hlPlanLimited30d && (state.prefs.range === "90D" || state.prefs.range === "1Y" || state.prefs.range === "ALL")) {
                note("0xArchive Free key covers the last 30 days (plus any older days cached locally in this browser).", "pp-info");
            } else if (metric.id === "fees") {
                const fi = model.feeInfo;
                if (fi?.sampled) {
                    const s = fi.sample;
                    const qNote = model.exactQuoteCount > 0 ? ` · exact quote volume on ${model.exactQuoteCount}/${model.points.length}d` : "";
                    note(`HL fees: sampled ${fi.bps} bps from ${s.sampleCount} ${model.hlMatch.hlSymbol} fills (taker ${s.takerBps} + maker ${s.makerBps} bps, ex-builder)${qNote}.`, "pp-info");
                } else {
                    note(`HL fees estimated from HL candle volume × ${state.prefs.hlFeeBps} bps (add a 0xArchive key in API keys to auto-sample per-market realized bps + exact quote volume).`, "pp-info");
                }
            }
        }
    }

    function renderChart() {
        if (!ui || !state.open) return;
        const svg = ui.svg;
        svg.replaceChildren();
        ui.geom = null;
        ui.cross = null;
        ui.dotUsd = null;
        ui.dotHl = null;

        const metric = activeMetric();
        if (!state.market) {
            ui.empty.textContent = "Loading market…";
            ui.empty.style.display = "";
            return;
        }
        if (!state.market.isPerp && metric.id !== "fees") {
            ui.empty.textContent = `${metric.label} metrics are only available for perpetual markets.`;
            ui.empty.style.display = "";
            return;
        }
        if (state.loadingLighter && !state.model?.points?.length) {
            ui.empty.textContent = `Loading ${metric.label.toLowerCase()} history…`;
            ui.empty.style.display = "";
            return;
        }

        const pts = state.model?.metric?.id === metric.id ? (state.model?.points || []) : [];
        const bHours = state.model?.bucketHours || 24;
        const hourly = bHours < 24;
        const priceAdj = metric.id === "oi" && state.prefs.priceAdj;
        const valField = priceAdj ? "lighterCoins" : "lighterUsd";
        const showUsd = metric.hasHl ? state.prefs.showUsd : true;
        const showHl = metric.hasHl && state.prefs.showHlPct;
        const hlPts = pts.filter((p) => p.hlPct !== null);
        const canDrawHl = showHl && hlPts.length > 0;
        const hasUsd = pts.some((p) => p[valField] !== null);
        const showFL = metric.id === "oi" && state.prefs.fundL;
        const showFH = metric.id === "oi" && state.prefs.fundH && !!state.model?.hlMatch;
        const fundOn = showFL || showFH;
        const hasFund = pts.some((p) => (showFL && p.fundL !== null) || (showFH && p.fundH !== null));

        if (!pts.length || (!(showUsd && hasUsd) && !canDrawHl && !hasFund)) {
            const needs0xA = metric.hlSource === "0xarchive_oi" || metric.hlSource === "0xarchive_liq";
            ui.empty.textContent = !showUsd && showHl
                ? (needs0xA && !state.hasApiKey
                    ? `Configure a 0xArchive API key (top-right) to chart historical ${metric.hlLabel}.`
                    : (state.loadingHl ? `Loading Hyperliquid ${metric.label.toLowerCase()}…` : `No Hyperliquid ${metric.label.toLowerCase()} overlap for this market/range.`))
                : priceAdj && state.loadingPrices
                    ? "Loading historical prices…"
                    : hourly
                        ? "No hourly Lighter open interest recorded yet: it builds up while a Lighter tab is open."
                        : `No ${metric.label.toLowerCase()} data available for this market.`;
            ui.empty.style.display = "";
            return;
        }
        ui.empty.style.display = "none";

        const W = ui.chart.clientWidth;
        const H = ui.chart.clientHeight;
        if (W < 60 || H < 60) return;

        const fundCum = fundOn ? computeCumulativeFunding(pts, showFL, showFH) : null;
        const hasCum = !!(fundCum && (fundCum.hasL || fundCum.hasH));
        const dual = showUsd && canDrawHl;
        const m = { left: (dual || hasCum) ? 66 : 12, right: 64, top: 14, bottom: 26 };
        const width = W - m.left - m.right;
        const totalH = H - m.top - m.bottom;
        const fundGap = 18;
        const fundH = fundOn ? Math.max(48, Math.round(totalH * 0.32)) : 0;
        const height = fundOn ? totalH - fundH - fundGap : totalH;
        if (width < 20 || height < 20) return;
        const fundTop = m.top + height + fundGap;
        const plotBottom = fundOn ? fundTop + fundH : m.top + height;

        const mult = usdMultiplier(metric);
        const usdValues = pts.map((p) => (p[valField] === null ? null : p[valField] * mult));
        const usdScale = buildUsdYScale(usdValues, m.top, height, state.prefs.logScale);

        const pctValues = hlPts.map((p) => p.hlPct);
        const pctScale = buildUsdYScale(pctValues, m.top, height, state.prefs.logScale);

        const isBar = metric.chartType === "bar";
        const padX = (isBar || fundOn) && pts.length > 1 ? Math.min(12, width / (pts.length * 2)) : 0;
        const plotW = Math.max(1, width - padX * 2);
        const X = (i) => (pts.length === 1 ? m.left + width / 2 : m.left + padX + (i / (pts.length - 1)) * plotW);
        const Yusd = usdScale.yOf;
        const Ypct = pctScale.yOf;
        const fmt = (n) => n.toFixed(1);
        const stepPx = pts.length > 1 ? plotW / (pts.length - 1) : 24;

        ui.geom = { left: m.left, top: m.top, width, height, padX, plotW, Yusd, Ypct, pctIsLog: pctScale.isLog, dual, canDrawHl, showUsd, priceAdj, metric, fundOn, showFL, showFH, fundCum };
        ui.svgRect = null;

        const frag = document.createDocumentFragment();
        const addText = (x, y, anchor, value, fill) => {
            const t = svgEl("text", { x: fmt(x), y: fmt(y), "text-anchor": anchor });
            if (fill) t.style.fill = fill;
            t.textContent = value;
            frag.append(t);
        };
        const gridLine = (y) => frag.append(svgEl("line", {
            x1: m.left, x2: m.left + width, y1: fmt(y), y2: fmt(y),
            stroke: "var(--color-line, #ffffff12)", "stroke-dasharray": "3 3",
        }));
        /** Split indexes into runs where valueAt(i) is drawable, so missing buckets break the line. */
        const runs = (valueAt) => {
            const out = [];
            let cur = [];
            for (let i = 0; i < pts.length; i++) {
                const v = valueAt(i);
                if (v !== null && v !== undefined) cur.push(i);
                else if (cur.length) {
                    out.push(cur);
                    cur = [];
                }
            }
            if (cur.length) out.push(cur);
            return out;
        };

        // Gradient defs for line area fills
        const defs = svgEl("defs");
        const addGrad = (id, color) => {
            const g = svgEl("linearGradient", { id, x1: "0", y1: "0", x2: "0", y2: "1" });
            g.append(
                svgEl("stop", { offset: "0%", "stop-color": color, "stop-opacity": "0.22" }),
                svgEl("stop", { offset: "100%", "stop-color": color, "stop-opacity": "0.01" }),
            );
            defs.append(g);
        };
        addGrad("pp-mt-grad-usd", metric.color);
        addGrad("pp-mt-grad-hl", HL_PCT_COLOR);
        frag.append(defs);

        // Horizontal gridlines & Y-axis ticks (linear or log)
        if (showUsd) {
            for (const v of usdScale.ticks) {
                const y = Yusd(v);
                gridLine(y);
                const lbl = priceAdj ? formatQty(v) : formatUSD(v);
                if (dual) addText(m.left - 6, y + 3, "end", lbl, metric.color);
                else addText(m.left + width + 6, y + 3, "start", lbl);
            }
        }
        if (canDrawHl) {
            for (const v of pctScale.ticks) {
                const y = Ypct(v);
                if (!showUsd) gridLine(y);
                addText(m.left + width + 6, y + 3, "start", formatPct(v), dual ? HL_PCT_COLOR : null);
            }
        }

        // Axis borders
        frag.append(svgEl("line", { x1: m.left, x2: m.left + width, y1: m.top + height, y2: m.top + height, stroke: "var(--color-line, #ffffff12)" }));
        frag.append(svgEl("line", { x1: m.left + width, x2: m.left + width, y1: m.top, y2: m.top + height, stroke: "var(--color-line, #ffffff12)" }));
        if (dual) {
            frag.append(svgEl("line", { x1: m.left, x2: m.left, y1: m.top, y2: m.top + height, stroke: "var(--color-line, #ffffff12)" }));
        }

        // X-axis date / hour ticks
        const maxTicks = Math.max(2, Math.floor(width / 95));
        const tickStep = Math.max(1, Math.ceil((pts.length - 1) / maxTicks));
        for (let i = 0; i < pts.length; i += tickStep) {
            const px = X(i);
            const anchor = i === 0 ? "start" : (i >= pts.length - tickStep ? "end" : "middle");
            addText(px, H - 8, anchor, formatBucketLabel(pts[i].day, bHours));
        }
        if (pts.length > 1 && (pts.length - 1) % tickStep !== 0) {
            const lastX = X(pts.length - 1);
            const prevTickX = X(Math.floor((pts.length - 1) / tickStep) * tickStep);
            if (lastX - prevTickX >= 48) {
                addText(lastX, H - 8, "end", pts[pts.length - 1].isLive ? (bHours === 1 ? "Now" : "Live") : formatBucketLabel(pts[pts.length - 1].day, bHours));
            }
        }

        // Plot Lighter USD series (Line+Area for OI, Bars for daily flows)
        if (showUsd) {
            if (isBar) {
                const barW = Math.max(1.5, Math.min(20, stepPx * 0.68));
                const baseY = m.top + height;
                for (let i = 0; i < pts.length; i++) {
                    const v = usdValues[i];
                    if (!(v > 0)) continue;
                    const y = Yusd(v);
                    const bh = Math.max(1, baseY - y);
                    frag.append(svgEl("rect", {
                        x: fmt(X(i) - barW / 2),
                        y: fmt(y),
                        width: fmt(barW),
                        height: fmt(bh),
                        rx: barW >= 4 ? "1" : "0",
                        fill: metric.color,
                        "fill-opacity": dual ? "0.68" : "0.82",
                    }));
                }
            } else {
                for (const run of runs((i) => usdValues[i])) {
                    if (run.length === 1) {
                        frag.append(svgEl("circle", { cx: fmt(X(run[0])), cy: fmt(Yusd(usdValues[run[0]])), r: 3.5, fill: metric.color }));
                        continue;
                    }
                    const dLine = run.map((i, k) => `${k === 0 ? "M" : "L"}${fmt(X(i))},${fmt(Yusd(usdValues[i]))}`).join("");
                    const dArea = `${dLine}L${fmt(X(run[run.length - 1]))},${fmt(m.top + height)}L${fmt(X(run[0]))},${fmt(m.top + height)}Z`;
                    frag.append(svgEl("path", { d: dArea, fill: "url(#pp-mt-grad-usd)", stroke: "none" }));
                    frag.append(svgEl("path", {
                        d: dLine, fill: "none", stroke: metric.color, "stroke-width": 1.8, "stroke-linejoin": "round", "stroke-linecap": "round",
                    }));
                }
            }
        }

        // Plot % of Hyperliquid (line, breaks cleanly across missing/zero days)
        if (canDrawHl) {
            const pctRuns = runs((i) => {
                const val = pts[i].hlPct;
                return val !== null && (!pctScale.isLog || val > 0) ? val : null;
            });
            for (const run of pctRuns) {
                if (run.length === 1) {
                    frag.append(svgEl("circle", { cx: fmt(X(run[0])), cy: fmt(Ypct(pts[run[0]].hlPct)), r: 3.5, fill: HL_PCT_COLOR }));
                    continue;
                }
                const dLine = run.map((i, k) => `${k === 0 ? "M" : "L"}${fmt(X(i))},${fmt(Ypct(pts[i].hlPct))}`).join("");
                if (!showUsd) {
                    const dArea = `${dLine}L${fmt(X(run[run.length - 1]))},${fmt(m.top + height)}L${fmt(X(run[0]))},${fmt(m.top + height)}Z`;
                    frag.append(svgEl("path", { d: dArea, fill: "url(#pp-mt-grad-hl)", stroke: "none" }));
                }
                frag.append(svgEl("path", {
                    d: dLine,
                    fill: "none",
                    stroke: HL_PCT_COLOR,
                    "stroke-width": 1.8,
                    "stroke-linejoin": "round",
                    "stroke-linecap": "round",
                    "stroke-dasharray": dual && !isBar ? "5 3" : "",
                }));
            }
        }

        // Stacked funding pane: side-by-side bars (right axis) + cumulative funding & L−HL delta lines (left axis)
        if (fundOn) {
            const fvals = [];
            for (const p of pts) {
                if (showFL && p.fundL !== null) fvals.push(p.fundL);
                if (showFH && p.fundH !== null) fvals.push(p.fundH);
            }
            let fMin = Math.min(0, ...fvals);
            let fMax = Math.max(0, ...fvals);
            if (!(fMax - fMin > 0)) {
                fMax = hourly ? 0.001 : 0.02;
                fMin = -fMax;
            }
            const fPad = (fMax - fMin) * 0.12;
            if (fMax > 0) fMax += fPad;
            if (fMin < 0) fMin -= fPad;
            const Yf = (v) => fundTop + fundH - ((v - fMin) / (fMax - fMin)) * fundH;
            const fStep = niceStep(fMax - fMin, Math.max(1, Math.min(3, Math.floor(fundH / 22))));
            for (let k = Math.ceil(fMin / fStep); k * fStep <= fMax; k++) {
                const v = k * fStep;
                if (k !== 0) gridLine(Yf(v));
                addText(m.left + width + 6, Yf(v) + 3, "start", formatRate(v));
            }
            const zeroY = Yf(0);
            frag.append(svgEl("line", { x1: m.left, x2: m.left + width, y1: fmt(zeroY), y2: fmt(zeroY), stroke: "var(--color-meta, #8a8f98)", "stroke-opacity": 0.45 }));
            frag.append(svgEl("line", { x1: m.left + width, x2: m.left + width, y1: fundTop, y2: fundTop + fundH, stroke: "var(--color-line, #ffffff12)" }));
            const fundSpanLabel = bHours === 1 ? "per hour" : bHours < 24 ? `per ${bHours}h` : "per day";
            const cumTitle = showFL && showFH ? " · Cumul % & Δ L−HL dashed (left)" : " · Cumul % (left)";
            addText(m.left + 2, fundTop - 5, "start", `Funding ${fundSpanLabel} (bars, right)${hasCum ? cumTitle : ""} (+ = longs pay)`);

            const barOpacity = hasCum ? "0.45" : "0.85";
            const drawBars = (field, color, barW, xOffset) => {
                for (let i = 0; i < pts.length; i++) {
                    const v = pts[i][field];
                    if (v === null) continue;
                    const y = Yf(v);
                    frag.append(svgEl("rect", {
                        x: fmt(X(i) + xOffset),
                        y: fmt(Math.min(y, zeroY)),
                        width: fmt(barW),
                        height: fmt(Math.max(1, Math.abs(zeroY - y))),
                        rx: barW >= 3 ? "1" : "0",
                        fill: color,
                        "fill-opacity": barOpacity,
                    }));
                }
            };
            if (showFL && showFH) {
                const gap = stepPx >= 7 ? 1 : 0;
                const pairW = Math.max(1.2, Math.min(10, (stepPx * 0.72 - gap) / 2));
                drawBars("fundL", FUND_L_COLOR, pairW, -(pairW + gap / 2));
                drawBars("fundH", FUND_H_COLOR, pairW, gap / 2);
            } else {
                const barW = Math.max(1.5, Math.min(14, stepPx * 0.6));
                if (showFL) drawBars("fundL", FUND_L_COLOR, barW, -barW / 2);
                if (showFH) drawBars("fundH", FUND_H_COLOR, barW, -barW / 2);
            }

            // Cumulative funding lines (left Y-axis of the funding pane)
            if (hasCum) {
                const cvals = [];
                for (let i = 0; i < pts.length; i++) {
                    if (fundCum.cumL[i] !== null) cvals.push(fundCum.cumL[i]);
                    if (fundCum.cumH[i] !== null) cvals.push(fundCum.cumH[i]);
                    if (fundCum.cumDelta[i] !== null) cvals.push(fundCum.cumDelta[i]);
                }
                let cMin = Math.min(0, ...cvals);
                let cMax = Math.max(0, ...cvals);
                if (!(cMax - cMin > 0)) {
                    cMax = 0.01;
                    cMin = -0.01;
                }
                const cPad = (cMax - cMin) * 0.12;
                if (cMax > 0) cMax += cPad;
                if (cMin < 0) cMin -= cPad;
                const Yc = (v) => fundTop + fundH - ((v - cMin) / (cMax - cMin)) * fundH;
                const cStep = niceStep(cMax - cMin, Math.max(1, Math.min(3, Math.floor(fundH / 22))));
                frag.append(svgEl("line", { x1: m.left, x2: m.left, y1: fundTop, y2: fundTop + fundH, stroke: "var(--color-line, #ffffff12)" }));
                for (let k = Math.ceil(cMin / cStep); k * cStep <= cMax; k++) {
                    const v = k * cStep;
                    addText(m.left - 6, Yc(v) + 3, "end", formatRate(v));
                }

                const drawCumLine = (arr, color, dash = "", widthPx = 1.8) => {
                    for (const run of runs((i) => arr[i])) {
                        if (run.length === 1) {
                            frag.append(svgEl("circle", { cx: fmt(X(run[0])), cy: fmt(Yc(arr[run[0]])), r: 2.5, fill: color }));
                            continue;
                        }
                        frag.append(svgEl("path", {
                            d: run.map((i, k) => `${k === 0 ? "M" : "L"}${fmt(X(i))},${fmt(Yc(arr[i]))}`).join(""),
                            fill: "none",
                            stroke: color,
                            "stroke-width": widthPx,
                            "stroke-linejoin": "round",
                            "stroke-linecap": "round",
                            "stroke-dasharray": dash,
                        }));
                    }
                };
                if (showFL && fundCum.hasL) drawCumLine(fundCum.cumL, FUND_L_COLOR);
                if (showFH && fundCum.hasH) drawCumLine(fundCum.cumH, FUND_H_COLOR);
                if (showFL && showFH && fundCum.hasDelta) drawCumLine(fundCum.cumDelta, FUND_DELTA_COLOR, "4 3", 1.6);
            }

            if (!fvals.length) {
                addText(m.left + width / 2, fundTop + fundH / 2 + 3, "middle", state.loadingFunding ? "Loading funding…" : "No funding data for this range");
            }
        }

        // Persistent reusable hover crosshair & point markers
        const cross = svgEl("line", {
            x1: 0, x2: 0, y1: m.top, y2: plotBottom,
            stroke: "var(--color-meta, #8a8f98)", "stroke-opacity": 0.6, "stroke-dasharray": "3 3",
        });
        cross.style.display = "none";
        const dotUsd = svgEl("circle", { r: 3.5, fill: metric.color, stroke: "var(--color-bg, #06060c)", "stroke-width": 1.5 });
        dotUsd.style.display = "none";
        const dotHl = svgEl("circle", { r: 3.5, fill: HL_PCT_COLOR, stroke: "var(--color-bg, #06060c)", "stroke-width": 1.5 });
        dotHl.style.display = "none";

        ui.cross = cross;
        ui.dotUsd = dotUsd;
        ui.dotHl = dotHl;
        frag.append(cross, dotUsd, dotHl);
        svg.replaceChildren(frag);
    }

    function renderTip(px, py) {
        if (!ui || !state.model?.points?.length || state.hoverIdx === null || !ui.geom) return;
        ui.lastTipPos = { x: px, y: py };
        const pts = state.model.points;
        const idx = Math.max(0, Math.min(pts.length - 1, state.hoverIdx));
        const p = pts[idx];
        const { left, width, padX, plotW, Yusd, Ypct, pctIsLog, canDrawHl, showUsd, priceAdj, metric, fundOn, showFL, showFH, fundCum } = ui.geom;
        const mult = usdMultiplier(metric);
        const sym = state.model.market?.symbol || "";
        const rawLighter = priceAdj ? p.lighterCoins : p.lighterUsd;
        const lighterVal = rawLighter === null ? null : rawLighter * mult;

        const cx = pts.length === 1 ? left + width / 2 : left + padX + (idx / (pts.length - 1)) * plotW;
        const cxStr = cx.toFixed(1);
        if (ui.cross) {
            ui.cross.setAttribute("x1", cxStr);
            ui.cross.setAttribute("x2", cxStr);
            ui.cross.style.display = "";
        }
        if (ui.dotUsd) {
            if (showUsd && lighterVal !== null && (!state.prefs.logScale || lighterVal > 0)) {
                ui.dotUsd.setAttribute("cx", cxStr);
                ui.dotUsd.setAttribute("cy", Yusd(lighterVal).toFixed(1));
                ui.dotUsd.style.display = "";
            } else {
                ui.dotUsd.style.display = "none";
            }
        }
        if (ui.dotHl) {
            if (canDrawHl && p.hlPct !== null && (!pctIsLog || p.hlPct > 0)) {
                ui.dotHl.setAttribute("cx", cxStr);
                ui.dotHl.setAttribute("cy", Ypct(p.hlPct).toFixed(1));
                ui.dotHl.style.display = "";
            } else {
                ui.dotHl.style.display = "none";
            }
        }

        const row = (label, value, color) => el("div", { class: "pp-mt-tip-row" }, [
            el("span", { class: "pp-mt-tip-lbl" }, [color ? dot(color) : null, label]),
            el("b", { text: value }),
        ]);

        const lighterTitle = metric.id === "oi"
            ? `Lighter OI (${sideLabel()}${priceAdj ? `, ${sym}` : ""})`
            : `Lighter ${metric.label}`;

        const when = p.hourly ? `${p.day.slice(0, 10)} ${p.day.slice(11, 13)}:00` : p.day;
        const lighterDisp = lighterVal === null
            ? (p.hourly ? "not recorded" : "—")
            : (priceAdj ? formatQty(lighterVal, sym) : formatUSD(lighterVal));
        const rows = [
            el("div", { class: "pp-mt-tip-date", text: p.isLive ? `${when} UTC (Live)` : `${when} UTC` }),
            row(lighterTitle, lighterDisp, metric.color),
        ];
        if (priceAdj && p.lighterUsd !== null && p.price !== null) {
            rows.push(el("div", { class: "pp-mt-tip-sub", text: `${formatUSD(p.lighterUsd * mult)} @ ${formatPrice(p.price)}` }));
        }
        if (metric.id === "fees" && p.extra) {
            rows.push(el("div", { class: "pp-mt-tip-sub", text: `Maker ${formatUSD(p.extra.maker)} · Taker ${formatUSD(p.extra.taker)}` }));
        }
        if (metric.hasHl && p.hlUsd !== null) {
            const fi = state.model.feeInfo;
            const hlTitle = metric.id === "oi"
                ? `Hyperliquid OI (${sideLabel()}${priceAdj ? `, ${sym}` : ""})`
                : metric.id === "fees"
                    ? `HL Est. Fees (@${fi ? fi.bps : state.prefs.hlFeeBps}bps${fi?.sampled ? " sampled" : ""})`
                    : `Hyperliquid ${metric.label}`;
            const hlDisp = priceAdj && p.hlCoins !== null ? formatQty(p.hlCoins * mult, sym) : formatUSD(p.hlUsd * mult);
            rows.push(row(hlTitle, hlDisp));
        }
        if (metric.hasHl && p.hlPct !== null) {
            rows.push(row(metric.hlLabel, formatPct(p.hlPct), HL_PCT_COLOR));
        }
        if (fundOn) {
            const bH = p.bucketHours || (p.hourly ? 1 : 24);
            const fundRow = (label, v, n, color) => {
                rows.push(row(label, formatRate(v), color));
                if (v !== null) {
                    const hrs = bH > 1 && n < bH ? ` · ${n}h settled` : "";
                    rows.push(el("div", { class: "pp-mt-tip-sub", text: `APR ${formatRate(fundingApr(v, n))}${hrs}` }));
                }
            };
            const unit = bucketUnitLabel(bH);
            if (showFL) fundRow(`Lighter funding (${unit})`, p.fundL, p.fundLn, FUND_L_COLOR);
            if (showFH) fundRow(`HL funding (${unit})`, p.fundH, p.fundHn, FUND_H_COLOR);
            if (showFL && showFH && p.fundL !== null && p.fundH !== null && p.fundLn === p.fundHn) {
                rows.push(row(`Bucket Δ (L − HL)`, formatRate(p.fundL - p.fundH)));
            }
            if (fundCum) {
                if (showFL && fundCum.cumL[idx] !== null) rows.push(row("Lighter cumul", formatRate(fundCum.cumL[idx]), FUND_L_COLOR));
                if (showFH && fundCum.cumH[idx] !== null) rows.push(row("HL cumul", formatRate(fundCum.cumH[idx]), FUND_H_COLOR));
                if (showFL && showFH && fundCum.cumDelta[idx] !== null) rows.push(row("Cumul Δ (L − HL)", formatRate(fundCum.cumDelta[idx]), FUND_DELTA_COLOR));
            }
        }

        const tip = ui.tip;
        tip.replaceChildren(...rows);
        tip.style.display = "";
        const W = ui.chart.clientWidth;
        const H = ui.chart.clientHeight;
        const tw = tip.offsetWidth;
        const th = tip.offsetHeight;
        const tx = cx + 14 + tw > W ? cx - 14 - tw : cx + 14;
        const ty = Math.min(Math.max(4, py - th / 2), Math.max(4, H - th - 4));
        tip.style.left = `${Math.max(4, tx)}px`;
        tip.style.top = `${ty}px`;
    }

    // ---------- Main Loop ----------
    let lastMarketKey = null;

    function tick() {
        if (document.visibilityState !== "visible" && !state.open) return;
        const onTrade = /\/trade(\/|$)/.test(location.pathname);
        const refs = onTrade ? findMainTabs() : null;
        if (!refs) {
            setOpen(false);
            return;
        }
        injectStyles();
        ensureMetricsTab(refs);
        if (!state.open) return;
        if (!mountPanel(refs.tabRow)) return;

        const marketKey = location.pathname;
        if (marketKey !== lastMarketKey) {
            lastMarketKey = marketKey;
            state.hoverIdx = null;
            loadCurrentMarketData();
        } else if (activeMetric().id === "oi" && Date.now() - lastLoadAt > 5 * 60_000) {
            // Keep live OI, the 24H grid and settled funding current while the tab stays open
            loadCurrentMarketData();
        }
    }

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") tick();
    });
    setInterval(tick, TICK_MS);

    // Expose pure helpers for unit testing / debugging in isolated content-script world
    window._PP_metrics = {
        METRICS,
        normalizeLighterDaily,
        normalizeLighterMetric,
        lighterLiveOi1Usd,
        normalizeHlArchiveRows,
        normalizeHlLiqRows,
        normalizeHlQuoteRows,
        normalizeHlCandleVolume,
        mergeVolumeMaps,
        combineMakerTakerFees,
        hlFeeMapFromVolume,
        buildUsdYScale,
        buildHlLiveMap,
        resolveHlSymbol,
        buildSeries,
        hourKey,
        bucketKey,
        bucketHoursFor,
        addFundingHours,
        fundingBuckets,
        fundingApr,
        computeCumulativeFunding,
        formatUSD,
        formatQty,
        formatPrice,
        formatPct,
        formatRate,
    };
})();
