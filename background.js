// background.js — Service worker for Lighter Pro
// Proxies authenticated 0xArchive requests for Hyperliquid historical OI, liquidation volume,
// daily quote_volume candles, and per-market fill fee-rate sampling so the API key stays out
// of page context and avoids CORS restrictions.

const OXARCHIVE_BASE = "https://api.0xarchive.io/v1";
const OXARCHIVE_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
const OXARCHIVE_SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

async function fetch0xArchiveRange(apiKey, dataset, symbol, hip3, startMs, endMs, interval, limit = 1000, maxPages = 5, robinhood = false) {
    const family = dataset === "lighter_oi"
        ? (robinhood ? "rh-lighter" : "lighter")
        : (hip3 ? "hyperliquid/hip3" : "hyperliquid");
    const path = dataset === "liq_volume"
        ? `${family}/liquidations/${encodeURIComponent(symbol)}/volume`
        : dataset === "candles"
            ? `${family}/candles/${encodeURIComponent(symbol)}`
            : dataset === "trades"
                ? `${family}/trades/${encodeURIComponent(symbol)}`
                : `${family}/openinterest/${encodeURIComponent(symbol)}`;
    const rows = [];
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
        let url = `${OXARCHIVE_BASE}/${path}?start=${Math.floor(startMs)}&end=${Math.floor(endMs)}&limit=${limit}`;
        if (dataset !== "trades") url += `&interval=${interval}`;
        if (cursor !== null) url += `&cursor=${encodeURIComponent(cursor)}`;
        const resp = await fetch(url, {
            headers: { "X-API-Key": apiKey },
        });
        let body = null;
        try { body = await resp.json(); } catch (_) {}
        if (!resp.ok) {
            const errMsg = typeof body?.error === "string"
                ? body.error
                : (body?.error?.message || body?.message || `HTTP ${resp.status}`);
            return { ok: false, status: resp.status, error: errMsg, rows };
        }
        const items = Array.isArray(body?.data) ? body.data : [];
        for (const item of items) {
            const ts = typeof item.timestamp === "number" ? item.timestamp : Date.parse(item.timestamp);
            if (!Number.isFinite(ts)) continue;
            if (dataset === "liq_volume") {
                const totalUsd = parseFloat(item.total_usd);
                if (Number.isFinite(totalUsd) && totalUsd >= 0) {
                    rows.push({
                        ts,
                        totalUsd,
                        longUsd: parseFloat(item.long_usd) || 0,
                        shortUsd: parseFloat(item.short_usd) || 0,
                        count: Number(item.count) || 0,
                    });
                }
            } else if (dataset === "candles") {
                const qv = parseFloat(item.quote_volume);
                const vol = parseFloat(item.volume);
                const o = parseFloat(item.open), h = parseFloat(item.high), l = parseFloat(item.low), c = parseFloat(item.close);
                const fallbackUsd = Number.isFinite(vol) && Number.isFinite(c) ? vol * ((Number.isFinite(o) && Number.isFinite(h) && Number.isFinite(l)) ? (o + h + l + c) / 4 : c) : NaN;
                const quoteVolume = Number.isFinite(qv) && qv >= 0 ? qv : fallbackUsd;
                if (Number.isFinite(quoteVolume) && quoteVolume >= 0) {
                    rows.push({ ts, quoteVolume, exactQuote: Number.isFinite(qv) && qv >= 0 });
                }
            } else if (dataset === "trades") {
                const price = parseFloat(item.price);
                const size = parseFloat(item.size);
                const fee = parseFloat(item.fee);
                const builderFee = parseFloat(item.builder_fee) || 0;
                if (Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0 && Number.isFinite(fee)) {
                    rows.push({
                        notional: price * size,
                        netFee: fee - builderFee,
                        crossed: typeof item.crossed === "boolean" ? item.crossed : null,
                    });
                }
            } else if (dataset === "lighter_oi") {
                // 0xArchive Lighter / RH-Lighter open_interest is already 1-sided USD
                const oi1Usd = parseFloat(item.open_interest);
                if (Number.isFinite(oi1Usd) && oi1Usd >= 0) {
                    rows.push({ ts, oi1Usd });
                }
            } else {
                const oi = parseFloat(item.open_interest);
                const markPrice = parseFloat(item.mark_price);
                if (Number.isFinite(oi) && Number.isFinite(markPrice) && markPrice > 0) {
                    rows.push({ ts, oi, markPrice });
                }
            }
        }
        const nextCursor = body?.meta?.next_cursor ?? null;
        if (nextCursor === null || nextCursor === undefined || nextCursor === cursor || items.length < limit) break;
        cursor = nextCursor;
    }
    return { ok: true, rows };
}

function summarizeTradeFeeSample(rows) {
    let takerFee = 0, takerNotional = 0, takerCount = 0;
    let makerFee = 0, makerNotional = 0, makerCount = 0;
    for (const r of rows || []) {
        if (r.crossed === true) {
            takerFee += r.netFee;
            takerNotional += r.notional;
            takerCount++;
        } else if (r.crossed === false) {
            makerFee += r.netFee;
            makerNotional += r.notional;
            makerCount++;
        }
    }
    if (!(takerNotional > 0) || !(makerNotional > 0)) return null;
    const takerBps = (takerFee / takerNotional) * 10_000;
    const makerBps = (makerFee / makerNotional) * 10_000;
    const effectiveBps = takerBps + makerBps;
    if (!Number.isFinite(effectiveBps) || effectiveBps <= 0 || effectiveBps > 50) return null;
    return {
        effectiveBps: Math.round(effectiveBps * 100) / 100,
        takerBps: Math.round(takerBps * 100) / 100,
        makerBps: Math.round(makerBps * 100) / 100,
        takerCount,
        makerCount,
        sampleCount: takerCount + makerCount,
    };
}

const MSG_TO_DATASET = {
    "pp-0xarchive-oi": "oi",
    "pp-0xarchive-lighter-oi": "lighter_oi",
    "pp-0xarchive-liq-vol": "liq_volume",
    "pp-0xarchive-candles": "candles",
    "pp-0xarchive-fee-sample": "trades",
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const dataset = MSG_TO_DATASET[msg?.type];
    if (!dataset) return false;

    (async () => {
        try {
            const symbol = String(msg.symbol || "").trim();
            const hip3 = !!msg.hip3;
            const robinhood = !!msg.robinhood;
            const interval = OXARCHIVE_INTERVALS.has(msg.interval) ? msg.interval : "1d";
            const nowMs = Date.now();
            const nowUtcDay = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate());

            if (!OXARCHIVE_SYMBOL_RE.test(symbol)) {
                sendResponse({ ok: false, error: "Invalid symbol" });
                return;
            }
            const stored = await new Promise((r) =>
                chrome.storage.local.get("pp_0xarchive_key", (d) => r((d?.pp_0xarchive_key || "").trim()))
            );
            if (!stored) {
                sendResponse({ ok: false, noKey: true, error: "No 0xArchive API key configured" });
                return;
            }

            // Per-market realized fee-rate sampling: sample 1,000 fills ending at yesterday UTC
            // (so it works identically on Free & paid keys with just 1 API credit!)
            if (dataset === "trades") {
                const sampleEnd = nowUtcDay - 1000;
                const sampleStart = sampleEnd - 3 * 86400_000;
                const res = await fetch0xArchiveRange(stored, "trades", symbol, hip3, sampleStart, sampleEnd, "1d", 1000, 1);
                if (!res.ok) {
                    sendResponse(res);
                    return;
                }
                const summary = summarizeTradeFeeSample(res.rows);
                if (!summary) {
                    sendResponse({ ok: false, error: "Insufficient taker/maker fills to sample fee rate" });
                    return;
                }
                sendResponse({ ok: true, ...summary, sampledAt: nowMs });
                return;
            }

            const endMs = Number.isFinite(msg.endMs) ? msg.endMs : nowMs;
            const startMs = Number.isFinite(msg.startMs) ? msg.startMs : endMs - 30 * 86400_000;

            let res = await fetch0xArchiveRange(stored, dataset, symbol, hip3, startMs, endMs, interval, 1000, 5, robinhood);
            let planLimited30d = false;

            // Free keys reject spans/dates older than 30 days (and after day 30, today UTC).
            // Retry with a safe 28-day window ending at yesterday UTC if rejected.
            const spanDays = (endMs - startMs) / 86400_000;
            if (!res.ok && (res.status === 400 || res.status === 403) && spanDays > 28) {
                const fallbackEnd = Math.min(endMs, nowUtcDay - 1000);
                const fallbackStart = fallbackEnd - 28 * 86400_000;
                const retry = await fetch0xArchiveRange(stored, dataset, symbol, hip3, fallbackStart, fallbackEnd, interval, 1000, 5, robinhood);
                if (retry.ok) {
                    res = retry;
                    planLimited30d = true;
                }
            } else if (!res.ok && (res.status === 400 || res.status === 403)) {
                if (endMs >= nowUtcDay) {
                    const fallbackEnd = nowUtcDay - 1000;
                    const fallbackStart = Math.max(startMs, fallbackEnd - 28 * 86400_000);
                    const retry = await fetch0xArchiveRange(stored, dataset, symbol, hip3, fallbackStart, fallbackEnd, interval, 1000, 5, robinhood);
                    if (retry.ok) {
                        res = retry;
                        planLimited30d = true;
                    }
                }
            }

            sendResponse({ ...res, planLimited30d });
        } catch (e) {
            sendResponse({ ok: false, error: e.message || String(e) });
        }
    })();
    return true;
});
