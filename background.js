// background.js — Service worker for Lighter Pro
// Proxies authenticated 0xArchive requests for Hyperliquid historical OI & liquidation volume
// so the API key stays out of page context and avoids CORS restrictions.

const OXARCHIVE_BASE = "https://api.0xarchive.io/v1";
const OXARCHIVE_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
const OXARCHIVE_SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

async function fetch0xArchiveRange(apiKey, dataset, symbol, hip3, startMs, endMs, interval) {
    const family = hip3 ? "hyperliquid/hip3" : "hyperliquid";
    const path = dataset === "liq_volume"
        ? `${family}/liquidations/${encodeURIComponent(symbol)}/volume`
        : `${family}/openinterest/${encodeURIComponent(symbol)}`;
    const rows = [];
    let cursor = null;
    for (let page = 0; page < 5; page++) {
        let url = `${OXARCHIVE_BASE}/${path}?interval=${interval}&start=${Math.floor(startMs)}&end=${Math.floor(endMs)}&limit=1000`;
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
            } else {
                const oi = parseFloat(item.open_interest);
                const markPrice = parseFloat(item.mark_price);
                if (Number.isFinite(oi) && Number.isFinite(markPrice) && markPrice > 0) {
                    rows.push({ ts, oi, markPrice });
                }
            }
        }
        const nextCursor = body?.meta?.next_cursor ?? null;
        if (nextCursor === null || nextCursor === undefined || nextCursor === cursor || items.length < 1000) break;
        cursor = nextCursor;
    }
    return { ok: true, rows };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type !== "pp-0xarchive-oi" && msg.type !== "pp-0xarchive-liq-vol") return false;
    const dataset = msg.type === "pp-0xarchive-liq-vol" ? "liq_volume" : "oi";

    (async () => {
        try {
            const symbol = String(msg.symbol || "").trim();
            const hip3 = !!msg.hip3;
            const interval = OXARCHIVE_INTERVALS.has(msg.interval) ? msg.interval : "1d";
            const endMs = Number.isFinite(msg.endMs) ? msg.endMs : Date.now();
            const startMs = Number.isFinite(msg.startMs) ? msg.startMs : endMs - 30 * 86400_000;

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

            let res = await fetch0xArchiveRange(stored, dataset, symbol, hip3, startMs, endMs, interval);
            let planLimited30d = false;

            // Free keys reject spans/dates older than 30 days (and after day 30, today UTC).
            // Retry with a safe 28-day window ending at yesterday UTC if rejected.
            const spanDays = (endMs - startMs) / 86400_000;
            if (!res.ok && (res.status === 400 || res.status === 403) && spanDays > 28) {
                const nowUtcDay = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
                const fallbackEnd = Math.min(endMs, nowUtcDay - 1000);
                const fallbackStart = fallbackEnd - 28 * 86400_000;
                const retry = await fetch0xArchiveRange(stored, dataset, symbol, hip3, fallbackStart, fallbackEnd, interval);
                if (retry.ok) {
                    res = retry;
                    planLimited30d = true;
                }
            } else if (!res.ok && (res.status === 400 || res.status === 403)) {
                const nowUtcDay = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
                if (endMs >= nowUtcDay) {
                    const fallbackEnd = nowUtcDay - 1000;
                    const fallbackStart = Math.max(startMs, fallbackEnd - 28 * 86400_000);
                    const retry = await fetch0xArchiveRange(stored, dataset, symbol, hip3, fallbackStart, fallbackEnd, interval);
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
