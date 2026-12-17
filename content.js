// ==UserScript==
// @name         Perpetualpulse Trading Metrics
// @version      1.8
// @description  Injects long/short summary, leverage stats, and live funding rates into lighter.xyz
// ==/UserScript==

console.log("[Perpetualpulse] content.js injected");

// Single global pointerdown handler for TV equation copy (avoids listener leaks)
document.addEventListener("pointerdown", (e) => {
    const row = e.target?.closest?.("[data-pp-tv]");
    if (!row || !row._ppHandler) return;
    e.stopPropagation();
    e.preventDefault();
    row._ppHandler();
}, true);

// Extension accent color — slight bluish hue to distinguish injected content
const EXT_COLOR = "rgba(160, 195, 255, 0.95)";
const EXT_COLOR_DIM = "rgba(160, 195, 255, 0.70)";
const EXT_BG = "transparent";

let lastHref = location.href;
let _waitTimer = null;

function onUrlChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    attempt = 0;
    if (_waitTimer) { clearTimeout(_waitTimer); _waitTimer = null; }
    if (/\/trade(\/|$|\?)/.test(location.pathname)) {
        waitForDomAndData();
    } else if (observer) {
        observer.disconnect();
        observer = null;
    }
}

if (typeof navigation !== "undefined" && navigation.addEventListener) {
    navigation.addEventListener("navigatesuccess", onUrlChange);
} else {
    window.addEventListener("popstate", onUrlChange);
    setInterval(onUrlChange, 1000);
}

const maxTries = 40;
let attempt = 0;
let observer = null;

// Persistent mask state (id -> true = masked)
const maskedRows = {};

// ---------- Risk Constants (fetched from Lighter bundle, cached per bundle URL) ----------
const RISK_CACHE_KEY = _PP_lighterBackend.isMainnet ? "pp_risk_constants" : "pp_risk_constants_robinhood";
let _riskConstants = null; // { beta: {market_id: val}, vol: {...}, drift: {...} }
let _symbolToMarketId = {}; // symbol -> market_id
let _riskConstantsPromise = null;

// Standard normal CDF approximation (Abramowitz & Stegun)
function normCDF(x, mean = 0, std = 1) {
    const z = (x - mean) / std;
    const a = 1 / (1 + 0.2316419 * Math.abs(z));
    let s = 0.3989423 * Math.exp(-z * z / 2) * a *
        (0.3193815 + a * (-0.3565638 + a * (1.781478 + a * (-1.821256 + a * 1.330274))));
    if (z > 0) s = 1 - s;
    return s;
}

// Per-position liquidation probability
function positionLiqProb(sign, markPrice, liqPrice, volatility, drift) {
    if (!liqPrice) return 0;
    const pctToLiq = (liqPrice - markPrice) / (markPrice || 1);
    let prob = normCDF(pctToLiq, drift, volatility);
    if (sign < 0) prob = 1 - prob;
    return prob;
}

function fetchRiskConstants() {
    if (_riskConstants) return Promise.resolve(_riskConstants);
    if (_riskConstantsPromise) return _riskConstantsPromise;

    _riskConstantsPromise = (async () => {
        try {
            // Get the bundle URL from the page
            const scripts = document.querySelectorAll('script[src*="/assets/index-"]');
            let bundleUrl = null;
            for (const s of scripts) {
                if (s.src.includes('/assets/index-')) { bundleUrl = s.src; break; }
            }
            if (!bundleUrl) {
                // Fallback: fetch the HTML and find it
                const html = await (await fetch(location.origin)).text();
                const m = html.match(/src="(\/assets\/index-[^"]+\.js)"/);
                if (m) bundleUrl = location.origin + m[1];
            }
            if (!bundleUrl) { console.warn("[Perpetualpulse] Could not find bundle URL"); return null; }

            // Reuse cached constants if the hashed bundle URL hasn't changed
            try {
                const cached = await new Promise((r) => chrome.storage.local.get(RISK_CACHE_KEY, (d) => r(d?.[RISK_CACHE_KEY] || null)));
                if (cached && cached.bundleUrl === bundleUrl && cached.beta && cached.vol && cached.drift) {
                    _riskConstants = { beta: cached.beta, vol: cached.vol, drift: cached.drift };
                    return _riskConstants;
                }
            } catch (e) {}

            const js = await (await fetch(bundleUrl)).text();

            // Parse ALL numeric-keyed objects from the bundle, then classify by value range
            // (variable names change every Lighter deploy, so detect by content instead)
            const allObjs = {};
            const objRe = /([A-Za-z_$][A-Za-z0-9_$]*)=\{((?:\d+:[0-9e.+\-]+,?)+)\}/g;
            let om;
            while ((om = objRe.exec(js)) !== null) {
                const name = om[1];
                const pairs = om[2];
                const obj = {};
                let count = 0;
                for (const pair of pairs.split(',')) {
                    const ci = pair.indexOf(':');
                    if (ci < 0) continue;
                    const k = Number(pair.slice(0, ci));
                    const v = Number(pair.slice(ci + 1));
                    if (!isNaN(k) && !isNaN(v)) { obj[k] = v; count++; }
                }
                if (count >= 20) allObjs[name] = obj; // only objects with many market entries
            }

            // Classify: beta ~0.1-3 centered near 1, vol ~0.001-0.2 all positive, drift ~(-0.05,0.05) mostly negative
            function classify(obj) {
                const vals = Object.values(obj).filter(v => isFinite(v));
                if (!vals.length) return null;
                const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
                const allPos = vals.every(v => v >= 0);
                const maxV = Math.max(...vals), minV = Math.min(...vals);
                if (allPos && mean > 0.5 && mean < 2.5 && maxV < 5) return 'beta';
                if (allPos && mean < 0.15 && maxV < 0.25) return 'vol';
                if (Math.abs(mean) < 0.03 && minV < -0.001) return 'drift';
                return null;
            }

            const beta = {}, vol = {}, drift = {};
            for (const [name, obj] of Object.entries(allObjs)) {
                const type = classify(obj);
                if (type === 'beta') Object.assign(beta, obj);
                else if (type === 'vol') Object.assign(vol, obj);
                else if (type === 'drift') Object.assign(drift, obj);
            }

            _riskConstants = { beta, vol, drift };
            try {
                chrome.storage.local.set({ [RISK_CACHE_KEY]: { bundleUrl, beta, vol, drift } });
            } catch (e) {}
            console.log("[Perpetualpulse] Risk constants loaded:", Object.keys(beta).length, "beta,", Object.keys(vol).length, "vol,", Object.keys(drift).length, "drift markets");
        } catch (e) {
            console.warn("[Perpetualpulse] Failed to fetch risk constants:", e);
            _riskConstantsPromise = null;
        }
        return _riskConstants;
    })();
    return _riskConstantsPromise;
}

async function fetchSymbolToMarketId() {
    if (Object.keys(_symbolToMarketId).length > 0) return _symbolToMarketId;
    await fetchFundingRates();
    return _symbolToMarketId;
}

function computeRiskMetrics(positions, equity) {
    // positions: [{ symbol, sign (+1/-1), notional, markPrice, liqPrice }]
    if (!_riskConstants || positions.length === 0 || !equity) return null;

    const DEFAULT_VOL = 0.05;
    const DEFAULT_DRIFT = 0;

    let totalLong = 0, totalShort = 0;
    let longBetaSum = 0, shortBetaSum = 0;
    let varCurrent = 0, varTotal = 0;
    let survivalProduct = 1;

    for (const p of positions) {
        const mid = _symbolToMarketId[p.symbol.toUpperCase()];
        if (mid === undefined) continue;

        const beta = _riskConstants.beta[mid] ?? 1;
        const vol = _riskConstants.vol[mid] ?? DEFAULT_VOL;
        const drift = _riskConstants.drift[mid] ?? DEFAULT_DRIFT;
        const notional = p.notional;

        if (p.sign > 0) {
            totalLong += notional;
            longBetaSum += notional * beta;
        } else {
            totalShort += notional;
            shortBetaSum += notional * beta;
        }

        varCurrent += notional * Math.min(vol * 1.65, 1);
        varTotal += notional;

        const liqProb = positionLiqProb(p.sign, p.markPrice, p.liqPrice, vol, drift);
        survivalProduct *= (1 - liqProb);
    }

    const netBetaNum = longBetaSum - shortBetaSum;
    // Net beta as % of equity: how much the portfolio moves per 1% market move
    const netBeta = equity ? netBetaNum / equity : 0;
    const valueAtRisk = varTotal ? varCurrent / varTotal : 0;
    const probLiq = 1 - survivalProduct;

    return { netBeta, valueAtRisk, probLiq };
}

// ---------- Funding Rate Cache (WebSocket + REST fallback) ----------
let _fundingRates = {};  // symbol -> { lighter: rate, binance: rate, ... }
let _wsFundingRates = {}; // market_id -> current_funding_rate (from WS)
let _fundingLastFetch = 0;
const FUNDING_CACHE_MS = 30_000; // REST fallback refresh every 30s
let _fundingWs = null;
let _fundingWsRetries = 0;
let _marketStats = {}; // UPPERCASE symbol -> { marketId, bid, ask, mid, change24h, fundingRate, fundingTs, oi, oiUsd2, mark } (read by market-columns.js & metrics-tab.js)
let _marketStatsUpdatedAt = 0;

function storeMarketStats(update) {
    _marketStatsUpdatedAt = Date.now();
    for (const data of Object.values(update || {})) {
        if (!data.symbol) continue;
        const stats = { marketId: data.market_id };
        if (data.best_bid_price !== undefined) stats.bid = data.best_bid_price;
        if (data.best_ask_price !== undefined) stats.ask = data.best_ask_price;
        if (data.mid_price !== undefined) stats.mid = data.mid_price; // what Lighter shows as Last Price
        if (data.daily_price_change !== undefined) stats.change24h = data.daily_price_change; // and 24h
        if (data.funding_rate !== undefined) stats.fundingRate = data.funding_rate;
        if (data.funding_timestamp !== undefined) stats.fundingTs = data.funding_timestamp;
        // Perps only: open_interest is 1-sided base, open_interest_usd is 2-sided USD (read by metrics-tab.js)
        if (data.open_interest !== undefined) stats.oi = data.open_interest;
        if (data.open_interest_usd !== undefined) stats.oiUsd2 = data.open_interest_usd;
        if (data.mark_price !== undefined) stats.mark = data.mark_price;
        // The selector shows rhQQQ/USDC as QQQ/USDC and 1000NOT as kNOT
        const displayName = data.symbol.replace(/^rh/, "").replace(/^1000/, "k");
        for (const symbol of [data.symbol, displayName]) {
            const key = symbol.toUpperCase();
            _marketStats[key] = { ..._marketStats[key], ...stats };
        }
    }
}
const FUNDING_WS_MAX_RETRIES = 10;

// market_id -> symbol reverse map (built from _symbolToMarketId)
function getMarketIdToSymbol() {
    const map = {};
    for (const [sym, mid] of Object.entries(_symbolToMarketId)) {
        map[mid] = sym;
    }
    return map;
}

// Shared channel listeners so pro-depth.js can reuse this WebSocket instead of opening a second one
const _wsChannelListeners = new Map(); // normalized "order_book:0" -> { channel: "order_book/0", listeners: Set }
const _wsCloseListeners = new Set();

function _normChannel(ch) {
    return String(ch || "").replace("/", ":");
}

window._PP_lighterWs = {
    subscribe(channel, fn) {
        const key = _normChannel(channel);
        let entry = _wsChannelListeners.get(key);
        const isNew = !entry;
        if (!entry) {
            entry = { channel, listeners: new Set() };
            _wsChannelListeners.set(key, entry);
        }
        entry.listeners.add(fn);
        connectFundingWebSocket();
        if (isNew && _fundingWs?.readyState === WebSocket.OPEN) {
            _fundingWs.send(JSON.stringify({ type: "subscribe", channel }));
        }
    },
    unsubscribe(channel, fn) {
        const key = _normChannel(channel);
        const entry = _wsChannelListeners.get(key);
        if (!entry) return;
        entry.listeners.delete(fn);
        if (entry.listeners.size === 0) {
            _wsChannelListeners.delete(key);
            if (_fundingWs?.readyState === WebSocket.OPEN) {
                _fundingWs.send(JSON.stringify({ type: "unsubscribe", channel: entry.channel }));
            }
        }
    },
    onClose(fn) {
        _wsCloseListeners.add(fn);
        return () => _wsCloseListeners.delete(fn);
    },
};

function connectFundingWebSocket() {
    if (_fundingWs && (_fundingWs.readyState === WebSocket.OPEN || _fundingWs.readyState === WebSocket.CONNECTING)) return;

    try {
        _fundingWs = new WebSocket(`${_PP_lighterBackend.stream}?encoding=json&readonly=true`);

        _fundingWs.onopen = () => {
            console.log("[Perpetualpulse] Funding WS connected");
            _fundingWsRetries = 0;
            // Subscribe to market stats (includes current_funding_rate)
            _fundingWs.send(JSON.stringify({ type: "subscribe", channel: "market_stats/all", flush_interval: "5000" }));
            _fundingWs.send(JSON.stringify({ type: "subscribe", channel: "spot_market_stats/all" }));
            for (const entry of _wsChannelListeners.values()) {
                _fundingWs.send(JSON.stringify({ type: "subscribe", channel: entry.channel }));
            }
        };

        _fundingWs.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.type === "ping") {
                    _fundingWs.send(JSON.stringify({ type: "pong" }));
                    return;
                }
                // Handle both subscribed/market_stats and update/market_stats
                if (msg.type === "subscribed/market_stats" || msg.type === "update/market_stats") {
                    const stats = msg.market_stats || {};
                    storeMarketStats(stats);
                    for (const [marketId, data] of Object.entries(stats)) {
                        if (data.current_funding_rate !== undefined) {
                            _wsFundingRates[marketId] = Number(data.current_funding_rate);
                        }
                    }
                    return;
                }
                if (msg.type === "subscribed/spot_market_stats" || msg.type === "update/spot_market_stats") {
                    storeMarketStats(msg.spot_market_stats);
                    return;
                }
                if (msg.channel) {
                    const entry = _wsChannelListeners.get(_normChannel(msg.channel));
                    if (entry) {
                        for (const fn of entry.listeners) fn(msg);
                    }
                }
            } catch (e) {
                // ignore parse errors
            }
        };

        _fundingWs.onclose = () => {
            _fundingWs = null;
            for (const fn of _wsCloseListeners) {
                try { fn(); } catch (e) {}
            }
            if (_fundingWsRetries < FUNDING_WS_MAX_RETRIES) {
                const delay = Math.min(3000 * Math.pow(1.5, _fundingWsRetries), 30000);
                _fundingWsRetries++;
                console.log(`[Perpetualpulse] Funding WS closed, reconnecting in ${Math.round(delay)}ms (attempt ${_fundingWsRetries})`);
                setTimeout(connectFundingWebSocket, delay);
            }
        };

        _fundingWs.onerror = () => {
            // onclose will fire after this
        };
    } catch (e) {
        console.warn("[Perpetualpulse] Failed to open funding WS:", e);
    }
}

window.addEventListener("online", () => {
    _fundingWsRetries = 0;
    connectFundingWebSocket();
});

let _fundingFetchPromise = null;

async function fetchFundingRates() {
    // Start WS if not running
    connectFundingWebSocket();

    // Also fetch REST as fallback / for other exchange rates
    if (Date.now() - _fundingLastFetch < FUNDING_CACHE_MS && Object.keys(_fundingRates).length > 0) {
        return _fundingRates;
    }
    if (_fundingFetchPromise) return _fundingFetchPromise;

    _fundingFetchPromise = (async () => {
        try {
            const lFetch = window._PP_lighterFetch || fetch;
            const resp = await lFetch(`${_PP_lighterBackend.api}/funding-rates`);
            const data = await resp.json();
            const rates = data.funding_rates || data.fundingRates || [];
            const newRates = {};
            for (const r of rates) {
                const sym = (r.symbol || "").toUpperCase();
                if (!sym) continue;
                if (!newRates[sym]) newRates[sym] = {};
                newRates[sym][r.exchange || "lighter"] = r.rate;
                if (r.exchange === "lighter" && r.market_id !== undefined) {
                    _symbolToMarketId[sym] = r.market_id;
                }
            }
            _fundingRates = newRates;
            _fundingLastFetch = Date.now();
        } catch (e) {
            console.warn("[Perpetualpulse] Failed to fetch funding rates:", e);
        } finally {
            _fundingFetchPromise = null;
        }
        return _fundingRates;
    })();
    return _fundingFetchPromise;
}

function getFundingRate(symbol) {
    const sym = (symbol || "").toUpperCase();

    // Prefer live WS current_funding_rate (predicted next rate)
    // WS values are already in percentage form (e.g. 0.0048 = 0.0048%)
    // Convert to raw decimal to match REST format (divide by 100)
    const marketId = _symbolToMarketId[sym];
    if (marketId !== undefined && _wsFundingRates[marketId] !== undefined) {
        return _wsFundingRates[marketId] / 100;
    }

    // Fallback to REST settled rate (already raw decimal, e.g. 4.8e-05 = 0.0048%)
    const rates = _fundingRates[sym];
    if (!rates) return null;
    return rates.lighter ?? rates.binance ?? rates.bybit ?? Object.values(rates)[0] ?? null;
}

function formatFundingRate(rate) {
    if (rate === null || rate === undefined) return "";
    const pct = (rate * 100).toFixed(4);
    const sign = rate >= 0 ? "+" : "";
    return `${sign}${pct}%`;
}

// ---------- Info Icon / Tooltip ----------
function createInfoIcon(tooltipText) {
    const info = document.createElement("span");
    info.textContent = "ⓘ";
    info.title = tooltipText;
    info.style.cssText = `cursor:help;font-size:11px;opacity:0.6;color:${EXT_COLOR_DIM};margin-left:3px;`;
    info.addEventListener("mousedown", (e) => { e.stopPropagation(); });
    return info;
}

// ---------- Utils ----------
function applyMask(span, realText, isMasked) {
    const nextText = isMasked ? "******" : realText;
    const nextFlag = isMasked ? "1" : "0";
    if (span.textContent !== nextText) span.textContent = nextText;
    if (span.getAttribute("data-masked") !== nextFlag) span.setAttribute("data-masked", nextFlag);
}

function formatRow(label, value, id = "", isFirst = false, tooltip = null) {
    const row = document.createElement("div");
    row.className = "flex w-full items-center justify-between";
    row.setAttribute("data-injected", "ls-info");
    if (id) row.setAttribute("data-injected-id", id);
    if (isFirst) {
        row.style.borderTop = "1px solid rgba(130, 170, 255, 0.15)";
        row.style.paddingTop = "4px";
        row.style.marginTop = "4px";
    }

    const labelDiv = document.createElement("div");
    labelDiv.setAttribute("data-state", "closed");

    const labelSpan = document.createElement("span");
    labelSpan.className = "text-xs";
    labelSpan.textContent = label;
    labelSpan.style.cursor = "pointer";
    labelSpan.style.color = EXT_COLOR_DIM;
    labelSpan.style.textDecoration = "underline";

    const valueSpan = document.createElement("span");
    valueSpan.className = "text-xs";
    valueSpan.style.cssText = `color: ${EXT_COLOR} !important;`;
    valueSpan.setAttribute("data-real", value);

    const isMasked = !!maskedRows[id];
    applyMask(valueSpan, value, isMasked);

    valueSpan.style.cursor = "pointer";
    valueSpan.addEventListener("mousedown", function (e) {
        maskedRows[id] = !(valueSpan.getAttribute("data-masked") === "1");
        applyMask(valueSpan, valueSpan.getAttribute("data-real") || "", maskedRows[id]);
        e.stopPropagation();
        e.preventDefault();
    }, true);

    labelDiv.appendChild(labelSpan);
    if (tooltip) {
        labelDiv.appendChild(createInfoIcon(tooltip));
    }
    row.appendChild(labelDiv);
    row.appendChild(valueSpan);
    row._ppValueSpan = valueSpan;
    return row;
}

/** Action row: whole line clickable to copy equation */
function formatCopyEquationRow(onClick, id = "") {
    const row = document.createElement("div");
    row.className = "flex w-full items-center justify-between";
    row.setAttribute("data-injected", "ls-info");
    if (id) row.setAttribute("data-injected-id", id);

    const leftWrap = document.createElement("div");
    leftWrap.className = "flex items-center gap-2";

    const labelSpan = document.createElement("span");
    labelSpan.className = "text-xs";
    labelSpan.textContent = "Copy TradingView equation";
    labelSpan.style.cursor = "pointer";
    labelSpan.style.color = EXT_COLOR_DIM;
    labelSpan.style.textDecoration = "underline";

    const icon = document.createElement("span");
    icon.textContent = "📋";
    icon.setAttribute("aria-hidden", "true");
    icon.style.fontSize = "12px";

    const info = createInfoIcon("Paste into TradingView to see a consolidated chart of your current positions. TradingView only supports 10 combined tickers. This equation implies a 1x leverage relative to your equity.");

    leftWrap.appendChild(icon);
    leftWrap.appendChild(labelSpan);
    leftWrap.appendChild(info);

    row.style.cursor = "pointer";
    row.style.userSelect = "none";

    row.addEventListener("mouseenter", () => {
        labelSpan.style.opacity = "0.8";
    });
    row.addEventListener("mouseleave", () => {
        labelSpan.style.opacity = "1";
    });

    row.setAttribute("data-pp-tv", "1");
    row._ppHandler = () => {
        _feedbackUntil = Date.now() + 2100;
        onClick().then((eq) => {
            labelSpan.textContent = eq || "Copied!";
            setTimeout(() => { labelSpan.textContent = "Copy TradingView equation"; }, 2000);
        }).catch(() => {});
    };

    row.appendChild(leftWrap);
    return row;
}

function parseUSD(str) {
    return parseFloat((str || "").replace(/[\s\u00A0,$%x]/gi, "")) || 0;
}

// ---------- Robust Equity Detection ----------
let _lastGoodEquity = 0;

function getAccountContainer() {
    for (const testId of [
        'account-overview-perps-equity',
        'account-overview-trading-equity',
        'account-overview-total-account-value'
    ]) {
        const el = document.querySelector(`[data-testid="${testId}"]`);
        if (el?.parentElement) return el.parentElement;
    }
    return document.querySelector('div.flex.flex-col.gap-1\\.5.overflow-auto');
}

function getPortfolioValue() {
    for (const testId of [
        'account-overview-perps-equity',
        'account-overview-trading-equity',
        'account-overview-total-account-value'
    ]) {
        const el = document.querySelector(`[data-testid="${testId}"]`);
        if (el) {
            const valEl = el.querySelector('.tabular-nums span, span') || el;
            const val = parseUSD(valEl.textContent);
            if (isFinite(val) && val > 0) return val;
        }
    }

    const container = getAccountContainer();
    if (!container) return 0;

    const rows = container.querySelectorAll(
        ':scope > div.flex.w-full.justify-between, :scope > div.flex.w-full.items-center.justify-between'
    );

    for (const row of rows) {
        const labelEl = row.querySelector('p, span');
        const label = (labelEl?.textContent || "").trim().toLowerCase();

        if (
            /trading\s*equity/.test(label) ||
            /portfolio\s*value/.test(label) ||
            /perps?\s*equity/.test(label) ||
            /unified\s*equity/.test(label) ||
            /\bequity\b/.test(label)
        ) {
            const valueSpan = row.querySelector('.tabular-nums span, span.text-xs.text-gray-0, span');
            if (valueSpan) {
                const val = parseUSD(valueSpan.textContent);
                if (isFinite(val) && val > 0) return val;
            }
        }
    }
    return 0;
}

function safePortfolioValue() {
    const v = getPortfolioValue();
    if (v > 0) _lastGoodEquity = v;
    return v > 0 ? v : _lastGoodEquity;
}

// ---------- Table helpers ----------

function getPositionsTable() {
    return document.querySelector('table[data-testid="positions-table"]') || document.querySelector("table");
}

function tableHasData(table) {
    const rows = table.querySelectorAll("tbody tr");
    for (let row of rows) {
        const tds = row.querySelectorAll("td");
        if (tds.length < 3) continue;
        const value = parseUSD(tds[2].textContent);
        if (value > 0) return true;
    }
    return false;
}

function normalizeToUSDT(rawSymbol) {
    if (!rawSymbol) return "";
    let sym = String(rawSymbol).split("\n")[0].trim();
    sym = sym.replace(/[:/.\-\s]/g, "");
    sym = sym.replace(/USDT$/i, "");
    sym = sym.replace(/^k(?=[A-Z0-9])/, "");
    return `${sym.toUpperCase()}USDT`;
}

function getSymbolFromMarketCell(td0) {
    const spans = td0.querySelectorAll("span");
    for (const sp of spans) {
        const txt = (sp.textContent || "").trim();
        if (txt && /^[A-Za-z0-9]{2,15}$/.test(txt)) return txt;
    }
    return (td0.textContent || "").trim().split(/\s+/)[0] || "";
}

async function copyTradingViewEquationFromTable(table, weightDecimals = 4) {
    if (!table) throw new Error("No table");

    const rows = table.querySelectorAll("tbody tr[data-testid^='row-']");

    const positions = [];
    rows.forEach((row) => {
        const tds = row.querySelectorAll("td");
        if (tds.length < 3) return;

        const td0 = tds[0];
        const isLong = !!td0.querySelector('[data-testid="direction-long"]');
        const isShort = !!td0.querySelector('[data-testid="direction-short"]');
        if (!isLong && !isShort) return;

        const notional = Math.abs(parseUSD(tds[2].textContent));
        if (!(notional > 0)) return;

        const rawSym = getSymbolFromMarketCell(td0);
        positions.push({
            symbol: normalizeToUSDT(rawSym),
            side: isShort ? "Short" : "Long",
            notional,
        });
    });

    if (positions.length === 0) {
        await navigator.clipboard.writeText("");
        return "";
    }

    const top = positions.sort((a, b) => b.notional - a.notional).slice(0, 10);
    const sumAbs = top.reduce((s, p) => s + Math.abs(p.notional), 0) || 1;

    const terms = top.map((p) => {
        const w = p.notional / sumAbs;
        const exp = (p.side === "Short" ? -w : w).toFixed(weightDecimals);
        return `${p.symbol}^${exp}`;
    });

    const equation = terms.join("*");
    await navigator.clipboard.writeText(equation);
    console.log("[Perpetualpulse] Copied TradingView equation:", equation);
    return equation;
}

// ---------- Column resizing & funding injection ----------

// Column width adjustments — modify inline width on flex-based th/td
// Size: 120px -> 90px, Funding: 70px -> 100px (net zero change)
const COL_WIDTHS = { "size": "90px", "funding": "100px" };

function adjustColumnWidths(table) {
    if (!table) return;

    const ths = table.querySelectorAll("thead th");
    const colMap = {}; // header text -> index
    ths.forEach((th, i) => {
        const text = (th.textContent || "").trim().toLowerCase();
        if (text.startsWith("size")) colMap["size"] = i;
        if (text.startsWith("funding")) colMap["funding"] = i;
    });

    function setWidth(el, w) {
        if (!el) return;
        if (el.style.width !== w) el.style.width = w;
        if (el.style.minWidth !== w) el.style.minWidth = w;
    }

    // Apply to headers
    for (const [col, w] of Object.entries(COL_WIDTHS)) {
        const idx = colMap[col];
        if (idx !== undefined && ths[idx]) setWidth(ths[idx], w);
    }

    // Apply to all body rows
    const rows = table.querySelectorAll("tbody tr");
    rows.forEach(row => {
        const tds = row.querySelectorAll("td");
        for (const [col, w] of Object.entries(COL_WIDTHS)) {
            const idx = colMap[col];
            if (idx !== undefined && tds[idx]) setWidth(tds[idx], w);
        }
    });
}

function injectFundingRatesIntoTable(table) {
    if (!table) return;

    const rows = table.querySelectorAll("tbody tr[data-testid^='row-']");

    // Find funding column index by scanning headers
    const ths = table.querySelectorAll("thead th, thead td");
    let fundingColIdx = -1;
    ths.forEach((th, i) => {
        const text = (th.textContent || "").trim().toLowerCase();
        if (text.includes("funding")) fundingColIdx = i;
    });

    // Fallback: scan all columns for cells containing "$" that look like funding values
    // Funding column is typically the last or second-to-last column with $ values
    if (fundingColIdx < 0) {
        // Try to detect from row data — funding cells often have small $ values
        const firstRow = rows[0];
        if (firstRow) {
            const tds = firstRow.querySelectorAll("td");
            for (let i = tds.length - 1; i >= 3; i--) {
                const text = (tds[i].textContent || "").trim();
                if (text.includes("$") && !text.includes("/")) {
                    fundingColIdx = i;
                    break;
                }
            }
        }
    }

    if (fundingColIdx < 0) {
        return;
    }

    rows.forEach((row) => {
        const tds = row.querySelectorAll("td");
        if (tds.length <= fundingColIdx) return;

        const td0 = tds[0];
        const symbol = getSymbolFromMarketCell(td0);
        const rate = getFundingRate(symbol);

        const fundingTd = tds[fundingColIdx];
        let rateEl = fundingTd.querySelector("[data-pp-funding]");

        if (rate === null) {
            if (rateEl) rateEl.remove();
            return;
        }

        const nextText = formatFundingRate(rate);
        const nextColor = rate >= 0 ? "rgba(130, 255, 170, 0.9)" : "rgba(255, 130, 130, 0.9)";

        if (!rateEl) {
            rateEl = document.createElement("span");
            rateEl.setAttribute("data-pp-funding", "1");
            rateEl.style.fontSize = "inherit";
            rateEl.style.fontFamily = "inherit";
            rateEl.style.marginRight = "4px";
            rateEl.style.whiteSpace = "nowrap";
            rateEl.style.color = nextColor;
            rateEl.textContent = nextText;
            fundingTd.insertBefore(rateEl, fundingTd.firstChild);
        } else {
            if (rateEl.textContent !== nextText) rateEl.textContent = nextText;
            if (rateEl.style.color !== nextColor) rateEl.style.color = nextColor;
        }
    });
}

// ---------- Core injection ----------
let _rowNodes = {}; // id -> row element (reused in place)
let _rowContainer = null;

function syncMetricRows(container, specs) {
    const needsRebuild = _rowContainer !== container ||
        specs.some((s) => !_rowNodes[s.id] || _rowNodes[s.id].parentElement !== container) ||
        Object.keys(_rowNodes).length !== specs.length;

    if (!needsRebuild) {
        for (const s of specs) {
            if (s.type === "tv") continue;
            const row = _rowNodes[s.id];
            const valueSpan = row._ppValueSpan;
            if (valueSpan.getAttribute("data-real") !== s.value) {
                valueSpan.setAttribute("data-real", s.value);
                applyMask(valueSpan, s.value, !!maskedRows[s.id]);
            }
        }
        return;
    }

    container.querySelectorAll('[data-injected="ls-info"]').forEach((el) => el.remove());
    _rowNodes = {};
    _rowContainer = container;
    const frag = document.createDocumentFragment();
    for (const s of specs) {
        const row = s.type === "tv"
            ? formatCopyEquationRow(s.onClick, s.id)
            : formatRow(s.label, s.value, s.id, s.isFirst, s.tooltip);
        _rowNodes[s.id] = row;
        frag.appendChild(row);
    }
    container.appendChild(frag);
}

async function injectMetrics() {
    _injecting = true;
    try {
    const container = getAccountContainer();
    if (!container) return;

    const table = getPositionsTable();
    if (!table) return;

    // Fetch funding rates (also populates _symbolToMarketId) + risk constants (cached)
    await Promise.all([fetchFundingRates(), fetchRiskConstants()]);
    adjustColumnWidths(table);

    // Inject funding rates into position rows (in place)
    injectFundingRatesIntoTable(table);

    // Find column indices from headers
    const ths = table.querySelectorAll("thead th");
    let markPriceIdx = -1, liqPriceIdx = -1;
    ths.forEach((th, i) => {
        const text = (th.textContent || "").trim().toLowerCase();
        if (text.includes("mark")) markPriceIdx = i;
        if (text.includes("liq")) liqPriceIdx = i;
    });

    let longSum = 0,
        shortSum = 0;
    let longCount = 0,
        shortCount = 0;
    const riskPositions = []; // for risk metric computation

    const rows = table.querySelectorAll("tbody tr[data-testid^='row-']");
    rows.forEach((row) => {
        const tds = row.querySelectorAll("td");
        if (tds.length < 3) return;

        const td0 = tds[0];
        const value = parseUSD(tds[2].textContent);

        const isLong = !!td0.querySelector('[data-testid="direction-long"]');
        const isShort = !!td0.querySelector('[data-testid="direction-short"]');

        if (isLong) {
            longSum += value;
            longCount++;
        } else if (isShort) {
            shortSum += value;
            shortCount++;
        }

        // Collect data for risk metrics
        if (isLong || isShort) {
            const symbol = getSymbolFromMarketCell(td0);
            const markPrice = markPriceIdx >= 0 && tds[markPriceIdx] ? parseUSD(tds[markPriceIdx].textContent) : 0;
            const liqPrice = liqPriceIdx >= 0 && tds[liqPriceIdx] ? parseUSD(tds[liqPriceIdx].textContent) : 0;
            riskPositions.push({
                symbol,
                sign: isLong ? 1 : -1,
                notional: value,
                markPrice,
                liqPrice,
            });
        }
    });

    const portVal = safePortfolioValue();

    const longPVx = portVal ? longSum / portVal : 0;
    const shortPVx = portVal ? shortSum / portVal : 0;

    const total = longSum + shortSum;
    const longRatio = total > 0 ? (longSum / total).toFixed(2) : "0.00";
    let lsRatio;
    if (longSum === 0 && shortSum === 0) {
        lsRatio = "0.00";
    } else if (shortSum === 0) {
        lsRatio = "∞";
    } else if (longSum >= shortSum) {
        lsRatio = (longSum / shortSum).toFixed(2);
    } else {
        lsRatio = (-shortSum / longSum).toFixed(2);
    }

    const netExposure = longSum - shortSum;
    const netLeverage = portVal ? netExposure / portVal : 0;

    const fmtDollar = (n) => `$${Math.round(n).toLocaleString()}`;

    // Compute risk metrics
    const risk = computeRiskMetrics(riskPositions, portVal);

    const fmtPct = (n) => `${(n * 100).toFixed(2)}%`;

    const specs = [
        { id: "ls-line-1", label: "Long vs Short:", value: `${fmtDollar(longSum)} / ${fmtDollar(shortSum)}`, isFirst: true },
        { id: "ls-line-2", label: "L/S Ratio:", value: `${lsRatio} (Longs = ${longRatio})` },
        { id: "ls-line-3", label: "Long vs Portfolio:", value: `${longPVx.toFixed(2)}x (${longCount} pairs)` },
        { id: "ls-line-4", label: "Short vs Portfolio:", value: `${shortPVx.toFixed(2)}x (${shortCount} pairs)` },
        { id: "ls-line-5", label: "Net Leverage:", value: `${netLeverage.toFixed(2)}x (${fmtDollar(netExposure)})` },
    ];

    // Risk metrics (only show if constants loaded)
    if (risk) {
        specs.push(
            { id: "ls-line-var", label: "Value at Risk:", value: fmtPct(risk.valueAtRisk),
                tooltip: "Expected maximum loss over 24 hours at 95% confidence, based on per-market historical volatility." },
            { id: "ls-line-liq", label: "Risk of Liq:", value: fmtPct(risk.probLiq),
                tooltip: "Probability of liquidation in the next 24 hours, based on per-position distance to liquidation price and market volatility." },
            { id: "ls-line-beta", label: "Net Beta:", value: fmtPct(risk.netBeta),
                tooltip: "Weighted portfolio beta relative to BTC. >100% = more volatile than BTC, <100% = less volatile. Negative = inversely correlated." },
        );
    }

    specs.push({
        id: "ls-line-tv",
        type: "tv",
        onClick: () => {
            const tableEl = getPositionsTable();
            return copyTradingViewEquationFromTable(tableEl, 4);
        },
    });

    syncMetricRows(container, specs);
    } finally { _injecting = false; }
}

const INJECT_THROTTLE_MS = 200;
let _injectTimer = null;
let _injecting = false; // guard to ignore mutations we cause
let _feedbackUntil = 0; // suppress re-injection during copy feedback

function scheduleInject() {
    if (_injecting || Date.now() < _feedbackUntil || document.visibilityState !== "visible") return;
    if (_injectTimer) return;
    _injectTimer = setTimeout(() => {
        _injectTimer = null;
        if (!_injecting && document.visibilityState === "visible") injectMetrics();
    }, INJECT_THROTTLE_MS);
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && /\/trade(\/|$|\?)/.test(location.pathname)) {
        _fundingWsRetries = 0;
        connectFundingWebSocket();
        if (observer) scheduleInject();
    }
});

function observeTable(table) {
    if (observer) {
        observer.disconnect();
        observer = null;
    }
    observer = new MutationObserver(scheduleInject);
    observer.observe(table, { childList: true, subtree: true, characterData: true });
}

function waitForDomAndData() {
    const table = getPositionsTable();
    const container = getAccountContainer();

    if (table && container) {
        if (tableHasData(table)) injectMetrics();
        observeTable(table);
    } else if (attempt < maxTries) {
        attempt++;
        _waitTimer = setTimeout(waitForDomAndData, 500);
    }
}

// Only inject metrics on trade pages
if (/\/trade(\/|$|\?)/.test(location.pathname)) {
    waitForDomAndData();
}
