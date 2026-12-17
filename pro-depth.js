// pro-depth.js — Lighter: a "Pro" switch on the Price tab's Depth view that swaps Lighter's
// depth chart for one showing who provides the book's liquidity, as depth stacked by owner.
// Owners come from public REST GET /orderBookOrders (the best 250 orders per side, no auth).
// Depth past those orders comes from the order_book socket and stacks on top as
// "Not attributed", so the layers always add up to the whole book.
// Account labels are the user's own, imported into chrome.storage.local for this site only.

(function () {
    "use strict";

    const BACKEND = _PP_lighterBackend;
    const API = BACKEND.api;
    const ORDER_LIMIT = 250; // server max
    const POLL_MS = 5_000;
    const RATE_LIMIT_PAUSE_MS = 60_000;
    const ERROR_RETRY_MS = 15_000;
    const MARKETS_RETRY_MS = 30_000;
    const TICK_MS = 500;
    const SOCKET_RETRY_MS = 3_000;
    // Public names and owner wallets, for accounts the imported labels don't cover. Each is
    // one REST request against the limit Lighter's app shares (or the account's tier when a read-only token is saved).
    const LOOKUP_INTERVAL_MS = 6_000;
    const LOOKUP_INTERVAL_AUTHED_MS = 1_000;
    const LOOKUP_RETRY_MS = 10 * 60_000;
    const LOOKUP_TOP_ACCOUNTS = 10;
    const lighterFetch = (url, opts) => (window._PP_lighterFetch ? window._PP_lighterFetch(url, opts) : fetch(url, opts));
    const lookupIntervalMs = () => (window._PP_lighterAuth?.hasToken() ? LOOKUP_INTERVAL_AUTHED_MS : LOOKUP_INTERVAL_MS);
    const MIN_SUB_ACCOUNT_INDEX = 2 ** 47;
    const SITE_SUFFIX = BACKEND.isMainnet ? "" : "_robinhood"; // account indexes differ per site
    const LABELS_KEY = "pp_account_labels" + SITE_SUFFIX;
    const PUBLIC_KEY = "pp_account_public" + SITE_SUFFIX;
    const PREFS_KEY = "pp_depth_prefs";
    const RANGES = [0.1, 0.25, 0.5, 1, 2, 5];
    const MAX_RANGE = 100; // thin books can need far more than the presets
    const BO_RANGES = [5, 10, 25, 50]; // cents from mid on binary options (0-100¢)
    const BO_RANGE_MODES = ["full", "fixed", "visibleSides", "visibleMin"];
    const BO_UNITS = ["usd", "shares"];
    const BO_SIDES = ["up", "down"];
    const X_AXES = ["price", "bps"];

    // "fixed": a preset or typed range, the same on both sides. The "visible" modes follow the
    // book: each side reaches its last known order ("visibleSides"), or both sides reach the
    // nearer of the two ("visibleMin"). They change with every refresh.
    const RANGE_MODES = ["fixed", "visibleSides", "visibleMin"];

    function validRange(v) {
        return typeof v === "number" && v > 0 && v <= MAX_RANGE;
    }
    const L1_RE = /^0x[0-9a-fA-F]{40}$/;
    const ZERO_L1 = /^0x0{40}$/i; // protocol accounts share it
    const OTHERS = "others";
    const UNATTRIBUTED = "unattributed";
    const TIP_MEMBERS = 3;
    // An owner needs this share of the attributed depth in range for its own line; smaller
    // ones stack as Others, so near-empty lines don't sit on top of the ones that matter.
    const MIN_LAYER_SHARE = 0.02;
    const TIP_MEMBERS_BUSY = 2; // per layer, once many layers are in view

    // Categorical slots, distinct on adjacent pairs in each theme. A group keeps its slot while
    // it stays in the top set and layers stack in slot order, so nothing repaints on rank changes.
    const PALETTE = {
        dark: ["#2a78d6", "#d85a28", "#1baf7a", "#bd8400", "#c9668a", "#6a5ade", "#e34948"],
        light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#6250d6", "#e34948"],
    };
    const OTHERS_COLOR = { dark: "#8a8f98", light: "#a3a8b0" };

    const state = {
        open: false, // the panel is showing
        pro: false, // off on every page load
        market: null, // { id, symbol, priceDecimals }
        snap: null,
        error: null,
        rateLimited: false,
        fetching: false,
        nextPollAt: 0,
        prefs: { range: 0.5, rangeMode: "fixed", xAxis: "price", boOpen: false, boRange: 25, boRangeMode: "full", boUnit: "usd", boSide: "up" },
        focus: null,
        slots: new Map(), // group key -> palette slot
        labels: { accounts: {}, l1: {} },
        pub: {}, // account index -> { name, l1 } from the public account endpoint
        model: null,
        hoverX: null,
    };

    const book = { marketId: null, ready: false, bids: new Map(), asks: new Map() };
    let socket = null;
    let socketRetryAt = 0;
    let markets = null; // UPPERCASE symbol -> market
    let marketsLoading = false;
    let marketsFailedAt = 0;
    const binaryMarkets = new Map(); // eventSlug -> market | null
    const binaryLoading = new Set();
    const binaryFailedAt = new Map();
    const lookupFailedAt = {};
    let lastLookupAt = 0;
    let lookupPausedUntil = 0;
    let pubSaveTimer = null;
    let ui = null;
    let boShell = null;
    let stylesInjected = false;

    // ---------- Storage ----------
    function storageGet(keys) {
        return new Promise((resolve) => {
            try { chrome.storage.local.get(keys, (d) => resolve(d || {})); } catch (e) { resolve({}); } // extension was reloaded
        });
    }

    function storageSet(items) {
        try { chrome.storage.local.set(items); } catch (e) {}
    }

    storageGet([LABELS_KEY, PUBLIC_KEY, PREFS_KEY]).then((d) => {
        state.labels = normalizeLabels(d[LABELS_KEY]);
        state.pub = d[PUBLIC_KEY] || {};
        const prefs = d[PREFS_KEY] || {};
        if (validRange(prefs.range)) state.prefs.range = prefs.range;
        if (RANGE_MODES.includes(prefs.rangeMode)) state.prefs.rangeMode = prefs.rangeMode;
        if (X_AXES.includes(prefs.xAxis)) state.prefs.xAxis = prefs.xAxis;
        if (typeof prefs.boOpen === "boolean") state.prefs.boOpen = prefs.boOpen;
        if (validRange(prefs.boRange)) state.prefs.boRange = prefs.boRange;
        if (BO_RANGE_MODES.includes(prefs.boRangeMode)) state.prefs.boRangeMode = prefs.boRangeMode;
        if (BO_UNITS.includes(prefs.boUnit)) state.prefs.boUnit = prefs.boUnit;
        if (BO_SIDES.includes(prefs.boSide)) state.prefs.boSide = prefs.boSide;
        tick();
        refresh();
    });

    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== "local" || !changes[LABELS_KEY]) return;
            state.labels = normalizeLabels(changes[LABELS_KEY].newValue);
            refresh();
            renderLabelsPanel();
        });
    } catch (e) {}

    function savePrefs() {
        storageSet({ [PREFS_KEY]: state.prefs });
    }

    function savePublicSoon() {
        if (pubSaveTimer) return;
        pubSaveTimer = setTimeout(() => {
            pubSaveTimer = null;
            storageSet({ [PUBLIC_KEY]: state.pub });
        }, 5_000);
    }

    // ---------- Labels ----------
    // {
    //   "accounts": { "<account index>": { "l1": "0x…", "type": 0, "master": 123, "name": "…" } },
    //   "l1":       { "0x…": { "name": "…", "x": "…", "telegram": "…", "discord": "…", "description": "…", "apiTrader": true } }
    // }
    // Every field is optional; anything else in the file is ignored.
    function cleanText(v, max) {
        return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
    }

    function normalizeLabels(data) {
        const out = { accounts: {}, l1: {} };
        if (!data || typeof data !== "object") return out;
        for (const [key, v] of Object.entries(data.accounts || {})) {
            const idx = Number(key);
            if (!Number.isSafeInteger(idx) || idx < 0 || !v || typeof v !== "object") continue;
            const rec = {};
            if (typeof v.l1 === "string" && L1_RE.test(v.l1)) rec.l1 = v.l1.toLowerCase();
            if (Number.isInteger(v.type) && v.type >= 0) rec.type = v.type;
            if (Number.isSafeInteger(v.master) && v.master >= 0) rec.master = v.master;
            const name = cleanText(v.name, 64);
            if (name) rec.name = name;
            if (Object.keys(rec).length) out.accounts[idx] = rec;
        }
        for (const [key, v] of Object.entries(data.l1 || {})) {
            if (!L1_RE.test(key) || !v || typeof v !== "object") continue;
            const rec = {};
            for (const field of ["name", "x", "telegram", "discord"]) {
                const text = cleanText(v[field], 64);
                if (text) rec[field] = text;
            }
            const description = cleanText(v.description, 280);
            if (description) rec.description = description;
            if (v.apiTrader === true) rec.apiTrader = true;
            if (Object.keys(rec).length) out.l1[key.toLowerCase()] = rec;
        }
        return out;
    }

    function saveLabels(labels) {
        state.labels = labels;
        storageSet({ [LABELS_KEY]: labels });
        refresh();
        renderLabelsPanel();
    }

    function truncate(s, max) {
        return s.length > max ? `${s.slice(0, max - 1)}…` : s;
    }

    function shortAddress(l1) {
        return l1 ? `${l1.slice(0, 6)}…${l1.slice(-4)}` : "—";
    }

    function l1Of(acct) {
        const l1 = state.labels.accounts[acct]?.l1 || state.pub[acct]?.l1 || "";
        return l1 && !ZERO_L1.test(l1) ? l1.toLowerCase() : "";
    }

    function walletMeta(acct) {
        const l1 = l1Of(acct);
        return l1 ? state.labels.l1[l1] : undefined;
    }

    function accountKind(acct) {
        const type = state.labels.accounts[acct]?.type;
        if (type !== undefined) return type === 1 ? "sub" : type === 2 ? "pool" : type >= 3 ? "system" : null;
        return acct >= MIN_SUB_ACCOUNT_INDEX ? "sub" : null;
    }

    function accountLabel(acct) {
        const own = state.labels.accounts[acct]?.name;
        if (own) return truncate(own, 24);
        const pub = state.pub[acct]?.name;
        if (pub) {
            // "Lighter Liquidity Provider (LLP)" -> "LLP"
            return pub.match(/\(([^)]+)\)\s*$/)?.[1] ?? truncate(pub, 20);
        }
        const kind = accountKind(acct);
        const name = walletMeta(acct)?.name;
        const base = name ? truncate(name, 24) : `#${acct}`;
        return kind ? `${base} (${kind})` : base;
    }

    /** Named accounts group by name (any case), pools and system accounts stand alone, the rest by wallet. */
    function ownerKey(acct) {
        const own = state.labels.accounts[acct];
        if (own?.name) return `n:${own.name.toLowerCase()}`;
        if (state.pub[acct]?.name || own?.type >= 2) return `a:${acct}`;
        const name = walletMeta(acct)?.name;
        if (name) return `n:${name.toLowerCase()}`;
        const l1 = l1Of(acct);
        return l1 ? `l:${l1}` : `a:${acct}`;
    }

    function groupLabel(group) {
        if (group.members.length === 1) return accountLabel(group.members[0].acct);
        const count = ` (${group.members.length})`;
        if (group.key.startsWith("n:")) {
            const first = group.members[0].acct;
            const name = state.labels.accounts[first]?.name || walletMeta(first)?.name || group.key.slice(2);
            return `${truncate(name, 24)}${count}`;
        }
        if (group.key.startsWith("l:")) return `${shortAddress(group.key.slice(2))}${count}`;
        return accountLabel(group.members[0].acct);
    }

    // ---------- Public account lookups ----------
    function wantsLookup(acct) {
        const own = state.labels.accounts[acct];
        if (own?.name || state.pub[acct]) return false;
        const hasRealL1 = typeof own?.l1 === "string" && !ZERO_L1.test(own.l1);
        // Pool/system accounts (type >= 2) or zero-address accounts still need /account lookup to get their public name (e.g. LLP)
        if (hasRealL1 && !(own?.type >= 2)) return false;
        return Date.now() - (lookupFailedAt[acct] || 0) >= LOOKUP_RETRY_MS;
    }

    async function lookupNext() {
        const model = state.model;
        if (!model || Date.now() < lookupPausedUntil || Date.now() - lastLookupAt < lookupIntervalMs()) return;
        const acct = model.lookupCandidates.find(wantsLookup);
        if (acct === undefined) return;
        lastLookupAt = Date.now();
        try {
            const resp = await lighterFetch(`${API}/account?by=index&value=${acct}`);
            if (resp.status === 429) {
                lookupPausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
                return;
            }
            const body = await resp.json();
            const a = body.accounts?.[0];
            if (!a) throw new Error("no account");
            state.pub[acct] = { name: a.name || "", l1: L1_RE.test(a.l1_address || "") ? a.l1_address.toLowerCase() : "" };
            savePublicSoon();
            refresh();
        } catch (e) {
            lookupFailedAt[acct] = Date.now();
        }
    }

    // ---------- Markets ----------
    async function loadMarkets() {
        if (markets || marketsLoading || Date.now() - marketsFailedAt < MARKETS_RETRY_MS) return;
        marketsLoading = true;
        try {
            const resp = await lighterFetch(`${API}/orderBookDetails`);
            const body = await resp.json();
            if (body.code !== 200) throw new Error(body.message || `code ${body.code}`);
            const map = {};
            for (const m of [...(body.order_book_details || []), ...(body.spot_order_book_details || [])]) {
                const market = { id: m.market_id, symbol: m.symbol, priceDecimals: m.supported_price_decimals ?? 2 };
                // The site shows rhQQQ as QQQ and 1000PEPE as kPEPE; spot pairs use "_" in the URL
                const upper = m.symbol.toUpperCase();
                for (const name of [upper, upper.replace(/^RH/, ""), upper.replace(/^1000/, "K")]) {
                    map[name] ??= market;
                    map[name.replace("/", "_")] ??= market;
                }
            }
            markets = map;
            if (state.open) tick();
        } catch (e) {
            marketsFailedAt = Date.now();
        } finally {
            marketsLoading = false;
        }
    }

    function currentMarket() {
        if (!markets) return null;
        const seg = location.pathname.match(/\/trade\/(.+?)\/?$/)?.[1];
        const fromUrl = seg && markets[decodeURIComponent(seg).toUpperCase()];
        if (fromUrl) return fromUrl;
        // "1,757.62 • ETH • Lighter"
        const fromTitle = document.title.split("•").map((s) => s.trim().toUpperCase())[1];
        return (fromTitle && markets[fromTitle]) || null;
    }

    function binarySlugFromPath() {
        const m = location.pathname.match(/\/binary-options\/([^/?#]+)\/?$/);
        return m ? decodeURIComponent(m[1]) : null;
    }

    function parseBinarySlug(slug) {
        const i = slug.lastIndexOf("-");
        if (i <= 0) return null;
        const tail = slug.slice(i + 1);
        return /^\d{10,}$/.test(tail) ? { tag: slug.slice(0, i), startAt: Number(tail) * 1000 } : null;
    }

    function binaryMarketFromEvent(ev, slug) {
        const ob = ev?.order_books?.[0];
        if (!ob || ob.market_id === undefined) return null;
        const isUpDown = /-UPDOWN-/i.test(ob.symbol || "") || ev.metadata?.type === "updown";
        return {
            id: ob.market_id,
            symbol: ob.symbol || slug,
            priceDecimals: ob.supported_price_decimals ?? ob.price_decimals ?? 2,
            isBinary: true,
            upLabel: isUpDown ? "Up" : "Yes",
            downLabel: isUpDown ? "Down" : "No",
            status: ob.status || "",
        };
    }

    async function loadBinaryMarket(slug) {
        if (!slug || binaryMarkets.has(slug) || binaryLoading.has(slug)) return;
        const failedAt = binaryFailedAt.get(slug) || 0;
        if (Date.now() - failedAt < MARKETS_RETRY_MS) return;
        binaryLoading.add(slug);
        try {
            let ev = null;
            const parsed = parseBinarySlug(slug);
            if (parsed) {
                const q = `tag=${encodeURIComponent(parsed.tag)}&event_kind=recurrent&start_from=${parsed.startAt}&start_before=${parsed.startAt + 1}&limit=1`;
                const resp = await lighterFetch(`${API}/events?${q}`);
                if (resp.status === 429) {
                    state.rateLimited = true;
                    binaryFailedAt.set(slug, Date.now());
                    return;
                }
                const body = await resp.json();
                if (body.code !== 200) throw new Error(body.message || `code ${body.code}`);
                ev = body.events?.[0] || null;
            }
            if (!ev) {
                const resp = await lighterFetch(`${API}/events?limit=100`);
                const body = await resp.json();
                if (body.code === 200) {
                    const lower = slug.toLowerCase();
                    ev = (body.events || []).find((e) => {
                        const ob = e.order_books?.[0];
                        return ob?.symbol?.toLowerCase() === lower
                            || String(e.event_id) === slug
                            || `${e.tag}-${Math.floor(e.start_at / 1000)}`.toLowerCase() === lower;
                    }) || null;
                }
            }
            const market = binaryMarketFromEvent(ev, slug);
            if (market) {
                binaryMarkets.set(slug, market);
            } else {
                binaryFailedAt.set(slug, Date.now());
            }
            if (state.open) tick();
        } catch (e) {
            binaryFailedAt.set(slug, Date.now());
        } finally {
            binaryLoading.delete(slug);
        }
    }

    function projectSnap(snap) {
        if (!snap || !snap.isBinary) return snap;
        const flip = state.prefs.boSide === "down";
        const inShares = state.prefs.boUnit === "shares";
        const adjPrice = (p) => (flip ? Math.round((1 - p) * 1e6) / 1e6 : p);
        const valOf = (p, size, isBid) => (inShares ? size : (isBid ? p : 1 - p) * size);
        const mapSide = (list, isBid) => list.map((o) => {
            const price = adjPrice(o.price);
            return { acct: o.acct, price, usd: valOf(price, o.size, isBid), pct: 0 };
        });
        const bids = mapSide(flip ? snap.rawAsks : snap.rawBids, true).sort((a, b) => b.price - a.price);
        const asks = mapSide(flip ? snap.rawBids : snap.rawAsks, false).sort((a, b) => a.price - b.price);
        let mid = 0;
        if (bids.length && asks.length) mid = (bids[0].price + asks[0].price) / 2;
        else if (bids.length) mid = bids[0].price >= 0.99 ? (1 + bids[0].price) / 2 : Math.min(0.9999, bids[0].price + 0.005);
        else if (asks.length) mid = asks[0].price <= 0.01 ? asks[0].price / 2 : Math.max(0.0001, asks[0].price - 0.005);
        if (mid > 0) for (const o of [...bids, ...asks]) o.pct = (o.price - mid) * 100;

        let total = null;
        if (snap.rawTotal && mid > 0) {
            const side = (levels, isBid) => {
                let cum = 0;
                return levels
                    .map(([rawP, size]) => [adjPrice(rawP), size])
                    .filter(([p, s]) => p > 0 && p < 1 && s > 0)
                    .sort((a, b) => (isBid ? b[0] - a[0] : a[0] - b[0]))
                    .map(([price, size]) => {
                        cum += valOf(price, size, isBid);
                        return { pct: (price - mid) * 100, cum };
                    });
            };
            total = {
                bids: side(flip ? snap.rawTotal.asks : snap.rawTotal.bids, true).filter((l) => l.pct <= 0),
                asks: side(flip ? snap.rawTotal.bids : snap.rawTotal.asks, false).filter((l) => l.pct >= 0),
            };
        }
        return {
            isBinary: true,
            bids,
            asks,
            mid,
            truncated: flip ? { bids: snap.truncated.asks, asks: snap.truncated.bids } : snap.truncated,
            total,
        };
    }

    // ---------- Orders (REST) ----------
    async function pollOrders() {
        const market = state.market;
        state.fetching = true;
        try {
            const resp = await lighterFetch(`${API}/orderBookOrders?market_id=${market.id}&limit=${ORDER_LIMIT}`);
            if (resp.status === 429) {
                state.rateLimited = true;
                state.nextPollAt = Date.now() + RATE_LIMIT_PAUSE_MS;
                return;
            }
            const body = await resp.json();
            if (body.code !== 200) throw new Error(body.message || `code ${body.code}`);
            if (state.market !== market) return; // switched while loading
            if (market.isBinary) {
                const parseRaw = (list) => (list || [])
                    .map((o) => ({ acct: o.owner_account_index, price: parseFloat(o.price), size: parseFloat(o.remaining_base_amount) }))
                    .filter((o) => o.price > 0 && o.price < 1 && o.size > 0);
                const rawBids = parseRaw(body.bids);
                const rawAsks = parseRaw(body.asks);
                state.snap = {
                    isBinary: true,
                    rawBids,
                    rawAsks,
                    truncated: { bids: rawBids.length >= ORDER_LIMIT, asks: rawAsks.length >= ORDER_LIMIT },
                    rawTotal: book.ready && book.marketId === market.id ? { bids: [...book.bids], asks: [...book.asks] } : null,
                };
            } else {
                const parse = (list) => (list || []).map((o) => {
                    const price = parseFloat(o.price);
                    return { acct: o.owner_account_index, price, usd: price * parseFloat(o.remaining_base_amount), pct: 0 };
                });
                const bids = parse(body.bids).sort((a, b) => b.price - a.price);
                const asks = parse(body.asks).sort((a, b) => a.price - b.price);
                const mid = bids.length && asks.length ? (bids[0].price + asks[0].price) / 2 : bids[0]?.price ?? asks[0]?.price ?? 0;
                if (mid > 0) for (const o of [...bids, ...asks]) o.pct = ((o.price - mid) / mid) * 100;
                state.snap = {
                    bids,
                    asks,
                    mid,
                    truncated: { bids: bids.length >= ORDER_LIMIT, asks: asks.length >= ORDER_LIMIT },
                    total: book.ready && book.marketId === market.id ? bookLevels(mid) : null,
                };
            }
            state.error = null;
            state.rateLimited = false;
            state.nextPollAt = Date.now() + POLL_MS;
        } catch (e) {
            state.error = e instanceof Error ? e.message : String(e);
            state.nextPollAt = Date.now() + ERROR_RETRY_MS;
        } finally {
            state.fetching = false;
            refresh();
        }
    }

    // ---------- Full book (shared Lighter socket when available, fallback to standalone) ----------
    let sharedUnsub = null;
    let sharedChannel = null;

    function handleBookMessage(msg) {
        if (msg.type !== "subscribed/order_book" && msg.type !== "update/order_book") return;
        if (msg.channel !== `order_book:${book.marketId}`) return;
        if (msg.type === "subscribed/order_book") {
            book.bids.clear();
            book.asks.clear();
            book.ready = true;
        }
        applyLevels(book.bids, msg.order_book?.bids);
        applyLevels(book.asks, msg.order_book?.asks);
    }

    function bookLevels(mid) {
        const side = (levels, desc) => {
            let cum = 0;
            return [...levels]
                .sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]))
                .map(([price, size]) => {
                    cum += price * size;
                    return { pct: ((price - mid) / mid) * 100, cum };
                });
        };
        return {
            bids: side(book.bids, true).filter((l) => l.pct <= 0),
            asks: side(book.asks, false).filter((l) => l.pct >= 0),
        };
    }

    function applyLevels(target, levels) {
        for (const { price, size } of levels || []) {
            const p = parseFloat(price), s = parseFloat(size);
            if (!(p > 0)) continue;
            if (s > 0) target.set(p, s);
            else target.delete(p);
        }
    }

    function subscribeBook(marketId) {
        if (book.marketId !== null && book.marketId !== marketId) {
            socket.send(JSON.stringify({ type: "unsubscribe", channel: `order_book/${book.marketId}` }));
        }
        book.marketId = marketId;
        book.ready = false;
        book.bids.clear();
        book.asks.clear();
        socket.send(JSON.stringify({ type: "subscribe", channel: `order_book/${marketId}` }));
    }

    function ensureSocket() {
        const wanted = state.open && state.market ? state.market.id : null;
        if (wanted === null) {
            closeSocket();
            return;
        }
        // Prefer sharing content.js's WebSocket to avoid opening a duplicate connection
        const shared = window._PP_lighterWs;
        if (shared) {
            if (book.marketId === wanted && sharedChannel === `order_book/${wanted}`) return;
            closeSocket();
            book.marketId = wanted;
            book.ready = false;
            sharedChannel = `order_book/${wanted}`;
            shared.subscribe(sharedChannel, handleBookMessage);
            sharedUnsub = shared.onClose(() => {
                book.ready = false;
            });
            return;
        }

        if (!socket) {
            if (Date.now() < socketRetryAt) return;
            try {
                socket = new WebSocket(`${BACKEND.stream}?encoding=json&readonly=true`);
            } catch (e) {
                socketRetryAt = Date.now() + SOCKET_RETRY_MS;
                return;
            }
            const ws = socket;
            ws.onopen = () => {
                if (socket === ws && state.market) subscribeBook(state.market.id);
            };
            ws.onmessage = (event) => {
                if (socket !== ws) return;
                let msg;
                try { msg = JSON.parse(event.data); } catch (e) { return; }
                if (msg.type === "ping") {
                    ws.send(JSON.stringify({ type: "pong" }));
                    return;
                }
                handleBookMessage(msg);
            };
            ws.onclose = () => {
                if (socket !== ws) return;
                socket = null;
                book.marketId = null;
                book.ready = false;
                socketRetryAt = Date.now() + SOCKET_RETRY_MS;
            };
            return;
        }
        if (socket.readyState === WebSocket.OPEN && book.marketId !== wanted) subscribeBook(wanted);
    }

    function closeSocket() {
        if (sharedChannel && window._PP_lighterWs) {
            window._PP_lighterWs.unsubscribe(sharedChannel, handleBookMessage);
            sharedChannel = null;
        }
        if (sharedUnsub) {
            sharedUnsub();
            sharedUnsub = null;
        }
        if (socket) {
            const ws = socket;
            socket = null;
            try { ws.close(); } catch (e) {}
        }
        book.marketId = null;
        book.ready = false;
        book.bids.clear();
        book.asks.clear();
    }

    // ---------- Model ----------
    function theme() {
        return document.documentElement.dataset.theme === "light" ? "light" : "dark";
    }

    /** Colour slots: keep those of groups still in the top set; newcomers take the lowest free slot. */
    function assignSlots(prev, top, size) {
        const next = new Map();
        for (const key of top) if (prev.has(key)) next.set(key, prev.get(key));
        const used = new Set(next.values());
        let free = 0;
        for (const key of top) {
            if (next.has(key)) continue;
            while (used.has(free)) free++;
            if (free >= size) break;
            next.set(key, free);
            used.add(free);
        }
        return next;
    }

    /** How far from mid (in %, positive) each side's known orders reach, or null with no orders. */
    function visibleEdges(snap) {
        const edge = (orders) => (orders.length ? Math.abs(orders.at(-1).pct) : null);
        let bid = edge(snap.bids), ask = edge(snap.asks);
        bid ??= ask;
        ask ??= bid;
        return bid > 0 && ask > 0 ? { bid, ask } : null;
    }

    /** The chart's extent on each side of mid, in % (perp/spot) or cents (binary), positive. */
    function resolveRange(snap) {
        if (snap.isBinary) {
            const maxBid = Math.max(0, snap.mid * 100);
            const maxAsk = Math.max(0, (1 - snap.mid) * 100);
            const fallback = { bid: maxBid || 50, ask: maxAsk || 50 };
            const mode = state.prefs.boRangeMode;
            if (mode === "full") return fallback;
            let bid, ask;
            if (mode === "fixed") {
                bid = Math.min(state.prefs.boRange, maxBid);
                ask = Math.min(state.prefs.boRange, maxAsk);
            } else {
                const edges = visibleEdges(snap);
                if (!edges) return fallback;
                if (mode === "visibleMin") {
                    const nearer = Math.min(edges.bid, edges.ask);
                    bid = Math.min(nearer, maxBid);
                    ask = Math.min(nearer, maxAsk);
                } else {
                    bid = Math.min(edges.bid, maxBid);
                    ask = Math.min(edges.ask, maxAsk);
                }
            }
            return bid + ask > 0 ? { bid, ask } : fallback;
        }
        const fixed = { bid: state.prefs.range, ask: state.prefs.range };
        const edges = state.prefs.rangeMode === "fixed" ? null : visibleEdges(snap);
        if (!edges) return fixed;
        if (state.prefs.rangeMode === "visibleMin") {
            const nearer = Math.min(edges.bid, edges.ask);
            return { bid: nearer, ask: nearer };
        }
        return edges;
    }

    function buildModel() {
        const snap = projectSnap(state.snap);
        if (!snap || !(snap.mid > 0)) return null;
        const { bid: bidPct, ask: askPct } = resolveRange(snap);
        const palette = PALETTE[theme()];

        // Resting USD per account within range
        const byAcct = new Map();
        const rowOf = (acct) => {
            let r = byAcct.get(acct);
            if (!r) byAcct.set(acct, (r = { acct, bid: 0, ask: 0 }));
            return r;
        };
        for (const o of snap.bids) {
            if (o.pct < -bidPct) break;
            rowOf(o.acct).bid += o.usd;
        }
        for (const o of snap.asks) {
            if (o.pct > askPct) break;
            rowOf(o.acct).ask += o.usd;
        }

        const groupMap = new Map();
        for (const r of byAcct.values()) {
            const key = ownerKey(r.acct);
            let g = groupMap.get(key);
            if (!g) groupMap.set(key, (g = { key, members: [], bid: 0, ask: 0 }));
            g.members.push(r);
            g.bid += r.bid;
            g.ask += r.ask;
        }
        const total = (x) => x.bid + x.ask;
        const groups = [...groupMap.values()].sort((a, b) => total(b) - total(a));
        for (const g of groups) g.members.sort((a, b) => total(b) - total(a));

        const attributedAll = groups.reduce((sum, g) => sum + total(g), 0);
        const layered = groups.filter((g) => total(g) >= MIN_LAYER_SHARE * attributedAll).slice(0, palette.length);
        state.slots = assignSlots(state.slots, layered.map((g) => g.key), palette.length);
        const groupOfAcct = new Map();
        for (const g of groups) for (const r of g.members) groupOfAcct.set(r.acct, g);
        const layerOfGroup = new Map([...state.slots].map(([key, slot]) => [key, `L${slot}`]));
        const layerOfAcct = (acct) => layerOfGroup.get(groupOfAcct.get(acct)?.key) ?? OTHERS;

        // Where the 250 orders run out on each side, when the response was cut off
        const reach = {
            bid: snap.truncated.bids && snap.bids.length ? snap.bids.at(-1).pct : null,
            ask: snap.truncated.asks && snap.asks.length ? snap.asks.at(-1).pct : null,
        };
        const fullBook = snap.total !== null;
        const reachInRange = (reach.bid !== null && reach.bid > -bidPct) || (reach.ask !== null && reach.ask < askPct);
        // Largest owner at the bottom of the stack; colours stay with their owner across refreshes
        const slotLayers = [...state.slots.entries()]
            .map(([key, slot]) => ({ key, layer: `L${slot}`, slot }))
            .sort((a, b) => total(groupMap.get(b.key)) - total(groupMap.get(a.key)));
        const hasOthers = groups.length > slotLayers.length;
        const keys = [...slotLayers.map((s) => s.layer), ...(hasOthers ? [OTHERS] : []), ...(fullBook && reachInRange ? [UNATTRIBUTED] : [])];
        const focusKey = state.focus && keys.includes(state.focus) ? state.focus : null;
        const stackKeys = focusKey ? [focusKey, ...keys.filter((k) => k !== focusKey)] : keys;

        // Legend: colour, label and group per layer. Accounts of one owner can share a name.
        const layers = {
            [OTHERS]: { color: OTHERS_COLOR[theme()], label: "Others" },
            [UNATTRIBUTED]: { color: "var(--color-meta, #8a8f98)", label: "Not attributed" },
        };
        const named = slotLayers.map((s) => groupLabel(groupMap.get(s.key)));
        slotLayers.forEach((s, i) => {
            const group = groupMap.get(s.key);
            const dup = named.indexOf(named[i]) !== named.lastIndexOf(named[i]);
            layers[s.layer] = { color: palette[s.slot], label: dup ? `${named[i]} #${group.members[0].acct}` : named[i], group };
        });

        // Price points: every order and book level in range, plus the edges and mid
        const xs = new Set([-bidPct, 0, askPct]);
        for (const o of snap.bids) if (o.pct >= -bidPct) xs.add(o.pct);
        for (const o of snap.asks) if (o.pct <= askPct) xs.add(o.pct);
        for (const l of snap.total?.bids || []) if (l.pct >= -bidPct) xs.add(l.pct);
        for (const l of snap.total?.asks || []) if (l.pct <= askPct) xs.add(l.pct);
        const sorted = [...xs].sort((a, b) => a - b);
        let peak = 0;
        const eps = 1e-12;

        // Sweep a side outward from mid: per-layer sums, plus the full book's depth past the
        // last known order. Up to there the orders are the whole book; comparing the two
        // closer in would only show the gap between the socket and the REST snapshot.
        const sweep = (orders, levels, xsOut, reached, reachPct) => {
            const sums = new Map();
            const pts = [];
            let oi = 0, li = 0, bookCum = 0, bookAtReach = 0;
            if (reachPct !== null) {
                for (const l of levels) {
                    if (!reached(l.pct, reachPct)) break;
                    bookAtReach = l.cum;
                }
            }
            for (const x of xsOut) {
                while (oi < orders.length && reached(orders[oi].pct, x)) {
                    const k = layerOfAcct(orders[oi].acct);
                    sums.set(k, (sums.get(k) || 0) + orders[oi].usd);
                    oi++;
                }
                while (li < levels.length && reached(levels[li].pct, x)) bookCum = levels[li++].cum;
                const vals = [];
                const cum = [];
                let base = 0;
                for (const k of stackKeys) {
                    const past = reachPct !== null && !reached(x, reachPct) && x !== reachPct;
                    const v = k === UNATTRIBUTED ? (past ? Math.max(0, bookCum - bookAtReach) : 0) : sums.get(k) || 0;
                    vals.push(v);
                    base += v;
                    cum.push(base);
                }
                pts.push({ x, vals, cum, top: base });
                peak = Math.max(peak, base);
            }
            return pts;
        };
        const bidReached = (pct, x) => pct >= x - eps;
        const askReached = (pct, x) => pct <= x + eps;
        const bidPts = sweep(snap.bids, snap.total?.bids || [], sorted.filter((x) => x <= 0).reverse(), bidReached, reach.bid);
        const askPts = sweep(snap.asks, snap.total?.asks || [], sorted.filter((x) => x >= 0), askReached, reach.ask);

        const attributed = { bids: 0, asks: 0 };
        for (const r of byAcct.values()) {
            attributed.bids += r.bid;
            attributed.asks += r.ask;
        }
        const inRange = { bids: bidPts.at(-1)?.top || 0, asks: askPts.at(-1)?.top || 0 };
        const totals = {
            bids: Math.max(attributed.bids, inRange.bids),
            asks: Math.max(attributed.asks, inRange.asks),
        };
        totals.unattributed = totals.bids + totals.asks - attributed.bids - attributed.asks;

        const lookupCandidates = [
            ...slotLayers.flatMap((s) => groupMap.get(s.key).members.slice(0, 3).map((r) => r.acct)),
            ...[...byAcct.values()].sort((a, b) => total(b) - total(a)).slice(0, LOOKUP_TOP_ACCOUNTS).map((r) => r.acct),
        ];

        return {
            snap, isBinary: !!snap.isBinary,
            bidPct, askPct, span: bidPct + askPct, keys, stackKeys, layers, groups, groupOfAcct, layerOfAcct, bidPts, askPts,
            maxY: peak * 1.05 || 1, totals, reach, fullBook, lookupCandidates,
            bidReached, askReached,
        };
    }

    // ---------- Formatting ----------
    function formatUSD(value) {
        if (value >= 999_500) return `$${(value / 1_000_000).toFixed(value >= 99_950_000 ? 0 : 1)}M`;
        if (value >= 1000) return `$${(value / 1000).toFixed(0)}K`;
        return `$${value.toFixed(0)}`;
    }

    function formatBinaryUSD(value) {
        if (value >= 999_500) return `$${(value / 1_000_000).toFixed(value >= 99_950_000 ? 0 : 1)}M`;
        if (value >= 10_000) return `$${(value / 1000).toFixed(0)}K`;
        if (value >= 1000) return `$${(value / 1000).toFixed(1)}K`;
        if (value >= 10 || value === 0) return `$${value.toFixed(0)}`;
        return `$${value.toFixed(2)}`;
    }

    function formatShares(value) {
        if (value >= 999_500) return `${(value / 1_000_000).toFixed(value >= 99_950_000 ? 0 : 1)}M`;
        if (value >= 10_000) return `${(value / 1000).toFixed(0)}K`;
        if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
        if (value >= 10 || value === 0) return value.toFixed(0);
        return value.toFixed(1);
    }

    function formatDepth(value, isBinary = !!state.market?.isBinary) {
        if (!isBinary) return formatUSD(value);
        return state.prefs.boUnit === "shares" ? formatShares(value) : formatBinaryUSD(value);
    }

    function formatPct(value, decimals) {
        const text = `${Math.abs(value).toFixed(decimals)}%`;
        return value < 0 && Number(text.slice(0, -1)) !== 0 ? `−${text}` : text;
    }

    function formatBps(value, decimals) {
        const abs = Math.abs(value);
        let text;
        if (decimals !== undefined) {
            text = abs.toFixed(decimals);
        } else {
            const dec = abs < 0.1 ? 3 : abs < 1 ? 2 : abs < 100 ? 1 : 0;
            text = String(Number(abs.toFixed(dec)));
        }
        if (Number(text) === 0) return "0 bps";
        return `${value < 0 ? "−" : "+"}${text} bps`;
    }

    function formatCentsDelta(value) {
        const abs = Math.abs(value);
        const dec = abs < 1 ? 2 : abs < 10 ? 1 : 0;
        const text = `${abs.toFixed(dec)}¢`;
        return value < 0 && Number(text.slice(0, -1)) !== 0 ? `−${text}` : `+${text}`;
    }

    /** Compact % for range labels: 0.042, 0.42, 4.2, 42. */
    function shortPct(value) {
        return value < 0.1 ? value.toFixed(3) : value < 10 ? value.toFixed(2) : value.toFixed(1);
    }

    function shortCents(value) {
        return value < 1 ? value.toFixed(2) : value < 10 ? value.toFixed(1) : value.toFixed(0);
    }

    function rangeText(bidPct, askPct, isBinary = false) {
        if (isBinary) {
            return Math.abs(bidPct - askPct) < 0.05 ? `±${shortCents(bidPct)}¢` : `−${shortCents(bidPct)}¢ / +${shortCents(askPct)}¢`;
        }
        return bidPct === askPct ? `±${shortPct(bidPct)}%` : `−${shortPct(bidPct)}% / +${shortPct(askPct)}%`;
    }

    function formatPrice(value, precise = false) {
        if (state.market?.isBinary) {
            const cents = value * 100;
            const extra = Math.max(0, (state.market.priceDecimals ?? 2) - 2);
            const isWhole = Math.abs(cents - Math.round(cents)) < 0.05;
            const dec = precise ? (isWhole ? extra : Math.max(1, extra)) : (isWhole ? 0 : Math.max(1, extra));
            return `${cents.toFixed(dec)}¢`;
        }
        const decimals = Math.min(state.market?.priceDecimals ?? 2, 8);
        return value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    }

    function niceStep(max, count) {
        const raw = max / count;
        const pow = 10 ** Math.floor(Math.log10(raw));
        const n = raw / pow;
        return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
    }

    // ---------- Styles ----------
    function injectStyles() {
        if (document.getElementById("pp-depth-style")) return;
        const style = document.createElement("style");
        style.id = "pp-depth-style";
        style.textContent = `
.pp-dt { position: absolute; left: 0; right: 0; bottom: 0; z-index: 20; display: flex; flex-direction: column; min-height: 0;
  background: linear-gradient(var(--color-fill, transparent), var(--color-fill, transparent)), var(--color-bg, #06060c);
  color: var(--color-ink, #f3f3f3); font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; }
.pp-dt.pp-dt-embed { position: relative; left: auto; right: auto; top: auto !important; bottom: auto; z-index: 1; flex: 1; width: 100%; height: 100%; }
.pp-dt button { font: inherit; }
.pp-dt-head { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; padding: 8px 10px 4px 12px; }
.pp-dt-title { font-weight: var(--font-weight-medium, 485); color: color-mix(in oklab, var(--color-ink, #f3f3f3) 80%, transparent); white-space: nowrap; }
.pp-dt-meta { color: var(--color-meta, #8a8f98); white-space: nowrap; }
.pp-dt-meta b { font-weight: var(--font-weight-medium, 485); color: var(--color-dim, #b5b8bd); }
.pp-dt-controls { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pp-dt-sep { width: 0.5px; height: 14px; background: var(--color-line, #ffffff12); margin: 0 4px; }
.pp-dt-btn { position: relative; padding: 2px 7px; border: 0; border-radius: var(--radius-card, 4px); background: transparent; cursor: pointer; white-space: nowrap;
  color: color-mix(in oklab, var(--color-ink, #f3f3f3) 80%, transparent); transition: color .15s, background-color .15s; }
.pp-dt-btn:hover { color: var(--color-ink, #f3f3f3); background: color-mix(in oklab, var(--color-ink, #f3f3f3) 5%, transparent); }
.pp-dt-btn[aria-pressed="true"] { color: var(--color-ink, #f3f3f3); font-weight: var(--font-weight-medium, 485); background: var(--color-fill, #ffffff0d);
  box-shadow: inset 0 var(--hl-y, .4px) 0 0 var(--hl-top, #ffffff14), 0 0 0 .5px var(--ring-crisp, #000), 0 1px 0 0 var(--edge-under, transparent); }
:root[data-theme="light"] .pp-dt-btn[aria-pressed="true"] { background: var(--color-surface, #fff); box-shadow: inset 0 0 0 .5px var(--ring-crisp, #0002); }
.pp-dt-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 2px 12px 6px; }
.pp-dt-leg { display: flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; cursor: pointer; color: var(--color-dim, #b5b8bd); transition: opacity .15s; max-width: 220px; }
.pp-dt-leg span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pp-dt-leg:hover { color: var(--color-ink, #f3f3f3); }
.pp-dt-leg.pp-dim { opacity: .4; }
.pp-dt-sw { width: 8px; height: 8px; border-radius: 2px; flex: none; }
.pp-dt-sw.pp-hatch { border: 1px dashed var(--color-meta, #8a8f98); background: none !important; }
.pp-dt-note { padding: 0 12px 4px; color: var(--color-warn, #f5b83d); }
.pp-dt-note.pp-err { color: var(--color-down, #ea5455); }
.pp-dt-chart { position: relative; flex: 1; min-height: 120px; }
.pp-dt-chart svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; overflow: visible; }
.pp-dt-chart text { fill: var(--color-meta, #8a8f98); font-size: 10px; font-variant-numeric: tabular-nums; }
.pp-dt-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; padding: 0 24px; color: var(--color-meta, #8a8f98); }
.pp-dt-tip { position: absolute; z-index: 2; pointer-events: none; min-width: 210px; max-width: 320px; max-height: calc(100% - 8px); overflow: hidden; display: flex; flex-direction: column; gap: 3.5px;
  padding: 7px 10.5px; border: .5px solid var(--color-line, #ffffff12); border-radius: var(--radius-card, 4px); font-size: 11px; line-height: 1.15;
  color: var(--color-muted, var(--color-meta, #8a8f98)); background: var(--color-overlay, var(--color-elevated, #26262c)); box-shadow: var(--shadow-elevate-popover, 0 4px 8px #0008); }
.pp-dt-tip-kv { display: flex; justify-content: space-between; gap: 17.6px; }
.pp-dt-tip-kv b { font-weight: var(--font-weight-medium, 485); }
.pp-dt-tip-kv b.pp-up { color: var(--color-up, #26c281); }
.pp-dt-tip-kv b.pp-down { color: var(--color-down, #ea5455); }
.pp-dt-tip-sep { height: .5px; margin: 2px 0; background: var(--color-line, #ffffff12); }
.pp-dt-tip-row { display: flex; align-items: center; gap: 6px; }
.pp-dt-tip-row .pp-lbl { color: var(--color-dim, #b5b8bd); }
.pp-dt-tip-row .pp-lbl { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pp-dt-tip-row .pp-usd { font-weight: var(--font-weight-medium, 485); }
.pp-dt-tip-row .pp-pct { width: 30px; text-align: right; color: var(--color-meta, #8a8f98); }
.pp-dt-tip-sub { padding-left: 14px; }
.pp-dt-tip-sub .pp-lbl { color: var(--color-muted, var(--color-meta, #8a8f98)); }
.pp-dt-tip-sub .pp-usd { font-weight: 400; }
.pp-dt-tip-idx { color: var(--color-meta, #8a8f98); margin-left: 4px; }
.pp-pro { display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: none; cursor: pointer; font: inherit; font-size: 12px; line-height: 14px;
  color: color-mix(in oklab, var(--color-ink, #f3f3f3) 50%, transparent); transition: color .15s; white-space: nowrap; }
.pp-pro:hover, .pp-pro[aria-pressed="true"] { color: var(--color-ink, #f3f3f3); }
.pp-pro-track { position: relative; width: 22px; height: 12px; border-radius: 6px; background: var(--color-fill, #ffffff0d); box-shadow: inset 0 0 0 .5px var(--color-line, #ffffff12); transition: background-color .15s; }
.pp-pro-knob { position: absolute; top: 2px; left: 2px; width: 8px; height: 8px; border-radius: 50%; background: color-mix(in oklab, var(--color-ink, #f3f3f3) 60%, transparent); transition: transform .15s, background-color .15s; }
.pp-pro[aria-pressed="true"] .pp-pro-track { background: var(--color-up, #26c281); box-shadow: none; }
.pp-pro[aria-pressed="true"] .pp-pro-knob { transform: translateX(10px); background: var(--color-bg, #06060c); }
.pp-dt-pop { position: absolute; z-index: 3; width: 360px; max-width: calc(100% - 20px); max-height: calc(100% - 60px); overflow: auto;
  display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: 6px;
  background: var(--color-elevated, #26262c); box-shadow: var(--shadow-elevate-popover, 0 4px 8px #0008); }
.pp-dt-pop p { margin: 0; color: var(--color-meta, #8a8f98); }
.pp-dt-pop-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.pp-dt-range { width: 52px; box-sizing: border-box; margin-left: 2px; padding: 1px 6px; font: inherit; text-align: center; color: var(--color-ink, #f3f3f3);
  background: transparent; border: .5px solid var(--color-line, #ffffff12); border-radius: var(--radius-card, 4px); outline: none; }
.pp-dt-range::placeholder { color: var(--color-meta, #8a8f98); }
.pp-dt-range:focus { border-color: var(--color-meta, #8a8f98); }
.pp-dt-range.pp-on { font-weight: var(--font-weight-medium, 485); background: var(--color-fill, #ffffff0d);
  box-shadow: inset 0 var(--hl-y, .4px) 0 0 var(--hl-top, #ffffff14), 0 0 0 .5px var(--ring-crisp, #000); border-color: transparent; }
.pp-dt-pop input, .pp-dt-pop textarea { font: inherit; color: var(--color-ink, #f3f3f3); background: var(--color-fill, #ffffff0d); border: .5px solid var(--color-line, #ffffff12);
  border-radius: var(--radius-card, 4px); padding: 4px 6px; outline: none; min-width: 0; }
.pp-dt-pop input:focus, .pp-dt-pop textarea:focus { border-color: var(--color-meta, #8a8f98); }
.pp-dt-pop textarea { width: 100%; box-sizing: border-box; min-height: 110px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.pp-dt-pop pre { margin: 0; padding: 8px; border-radius: var(--radius-card, 4px); background: var(--color-fill, #ffffff0d); color: var(--color-dim, #b5b8bd);
  font: 11px/15px ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre; overflow: auto; }
.pp-dt-pop summary { cursor: pointer; color: var(--color-dim, #b5b8bd); }
.pp-dt-pop details[open] summary { margin-bottom: 6px; }
.pp-dt-cta { padding: 3px 10px; border: 0; border-radius: var(--radius-card, 4px); cursor: pointer; background: var(--color-ink, #f3f3f3); color: var(--color-bg, #06060c); font-weight: var(--font-weight-medium, 485); }
.pp-dt-cta:disabled { opacity: .4; cursor: default; }
.pp-dt-status { color: var(--color-up, #26c281) !important; }
.pp-dt-status.pp-err { color: var(--color-down, #ea5455) !important; }
.pp-dt-danger { color: var(--color-down, #ea5455) !important; }
.pp-bo-card { overflow: hidden; border-radius: var(--radius-panel, 8px); border: .5px solid var(--color-line, #ffffff12);
  background: var(--color-fill, transparent); color: var(--color-ink, #f3f3f3); font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; }
.pp-bo-bar { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px; border: 0;
  background: transparent; cursor: pointer; text-align: left; font: inherit; color: inherit; transition: background-color .15s; }
.pp-bo-bar:hover { background: color-mix(in oklab, var(--color-ink, #f3f3f3) 3%, transparent); }
.pp-bo-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pp-bo-chev { width: 12px; height: 12px; flex: none; color: var(--color-meta, #8a8f98); transition: transform .15s ease; }
.pp-bo-bar[aria-expanded="true"] .pp-bo-chev { transform: rotate(90deg); color: var(--color-ink, #f3f3f3); }
.pp-bo-title { font-weight: var(--font-weight-medium, 500); color: var(--color-ink, #f3f3f3); white-space: nowrap; }
.pp-bo-sub { color: var(--color-meta, #8a8f98); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pp-bo-right { display: flex; align-items: center; gap: 10px; flex: none; }
.pp-bo-summary { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--color-meta, #8a8f98); white-space: nowrap; }
.pp-bo-summary .pp-up { color: var(--color-up, #26c281); }
.pp-bo-summary .pp-down { color: var(--color-down, #ea5455); }
.pp-bo-bar[aria-expanded="true"] .pp-pro-track { background: var(--color-up, #26c281); box-shadow: none; }
.pp-bo-bar[aria-expanded="true"] .pp-pro-knob { transform: translateX(10px); background: var(--color-bg, #06060c); }
.pp-bo-body { position: relative; height: 360px; display: flex; flex-direction: column; border-top: .5px solid var(--color-line, #ffffff12); }
.pp-bo-body .pp-dt.pp-dt-embed { background: transparent; }
@media (max-width: 640px) { .pp-bo-body { height: 300px; } .pp-bo-sub { display: none; } }
`;
        (document.head || document.documentElement).appendChild(style);
    }

    // ---------- DOM helpers ----------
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

    function swatch(key, color) {
        const sw = el("span", { class: `pp-dt-sw${key === UNATTRIBUTED ? " pp-hatch" : ""}` });
        sw.style.backgroundColor = color;
        return sw;
    }

    // ---------- Lighter's Depth view ----------
    // The Price tab's view buttons (TradingView / Original / Depth) mark the selected one
    // with text-ink, the others with text-ink/50.
    let cachedViews = null;
    function findViewButtons() {
        if (cachedViews && cachedViews.row.isConnected && cachedViews.depth.isConnected) {
            return cachedViews;
        }
        for (const btn of document.querySelectorAll("button:not([data-pp-pro])")) {
            if (btn.textContent.trim() !== "TradingView") continue;
            const row = btn.parentElement;
            const depth = [...row.querySelectorAll(":scope > button:not([data-pp-pro])")].find((b) => b.textContent.trim() === "Depth");
            if (depth) {
                cachedViews = { row, depth };
                return cachedViews;
            }
        }
        cachedViews = null;
        return null;
    }

    function ensureProSwitch(depthBtn, depthView) {
        let pro = depthBtn.parentElement.querySelector(":scope > [data-pp-pro]");
        if (!pro) {
            pro = el("button", {
                type: "button",
                class: "pp-pro",
                "data-pp-pro": "",
                title: "Pro: depth stacked by owner (Perpetualpulse)",
                onclick: (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    state.pro = !state.pro;
                    tick();
                },
            }, [el("span", { class: "pp-pro-track" }, [el("span", { class: "pp-pro-knob" })]), el("span", { text: "Pro" })]);
        }
        if (pro.previousElementSibling !== depthBtn) depthBtn.after(pro);
        pro.style.display = depthView ? "" : "none";
        pro.setAttribute("aria-pressed", String(state.pro));
    }

    function setShowing(show) {
        if (show === state.open) return;
        state.open = show;
        if (show) {
            state.nextPollAt = 0;
            return;
        }
        hideTip();
        closeSocket();
        ui?.root.remove();
    }

    // ---------- Binary options collapsible panel (above Positions / Open Orders) ----------
    function findBinaryActivitySection() {
        const posTab = document.querySelector('[data-testid="binary-options-tab-positions"]');
        const section = posTab?.closest("section");
        return section && section.isConnected ? section : null;
    }

    function buildBinaryShell() {
        const chev = svgEl("svg", { class: "pp-bo-chev", viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" });
        chev.append(svgEl("path", { d: "M4.5 2.5L8 6L4.5 9.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" }));
        const title = el("span", { class: "pp-bo-title", text: "Pro Depth" });
        const sub = el("span", { class: "pp-bo-sub", text: "Owner-attributed order book" });
        const summary = el("span", { class: "pp-bo-summary" });
        const toggle = el("span", { class: "pp-pro-track" }, [el("span", { class: "pp-pro-knob" })]);
        const bar = el("button", {
            type: "button",
            class: "pp-bo-bar",
            "aria-expanded": String(state.prefs.boOpen),
            title: "Toggle owner-attributed Pro Depth chart",
            onclick: () => {
                state.prefs.boOpen = !state.prefs.boOpen;
                savePrefs();
                syncBinaryShell();
                tick();
            },
        }, [
            el("span", { class: "pp-bo-left" }, [chev, title, sub]),
            el("span", { class: "pp-bo-right" }, [summary, toggle]),
        ]);
        const body = el("div", { class: "pp-bo-body" });
        body.style.display = state.prefs.boOpen ? "" : "none";
        const card = el("div", { class: "pp-bo-card", "data-pp-bo-depth": "1" }, [bar, body]);
        return { card, bar, summary, body };
    }

    function syncBinaryShell() {
        if (!boShell) return;
        boShell.bar.setAttribute("aria-expanded", String(state.prefs.boOpen));
        boShell.body.style.display = state.prefs.boOpen ? "" : "none";
        if (!state.prefs.boOpen) boShell.summary.replaceChildren();
    }

    function renderBinarySummary() {
        if (!boShell || !boShell.card.isConnected) return;
        const model = state.model;
        if (!state.prefs.boOpen || !model || !model.isBinary) {
            boShell.summary.replaceChildren();
            return;
        }
        const unitSuffix = state.prefs.boUnit === "shares" ? " sh" : "";
        boShell.summary.replaceChildren(
            el("span", { class: "pp-up", text: `Bids ${formatDepth(model.totals.bids, true)}${unitSuffix}` }),
            el("span", { text: "·" }),
            el("span", { class: "pp-down", text: `Asks ${formatDepth(model.totals.asks, true)}${unitSuffix}` }),
        );
    }

    function isBinaryMode() {
        return !!(state.market?.isBinary || binarySlugFromPath());
    }

    // ---------- Panel ----------
    function buildUI() {
        const rangeInput = el("input", {
            class: "pp-dt-range",
            type: "text",
            inputmode: "decimal",
            placeholder: "±%",
            title: `Custom range, 0–${MAX_RANGE}% from mid. Enter to apply.`,
            "aria-label": "Custom range in % from mid",
        });
        const applyCustom = () => {
            const raw = rangeInput.value.trim().replace(/^±/, "").replace(/[%¢cC]$/, "").replace(",", ".");
            const v = Number(raw);
            if (validRange(v)) setRange(Math.round(v * 1000) / 1000);
            renderHeader(); // shows the applied range, or puts back the last one
        };
        rangeInput.addEventListener("keydown", (e) => {
            e.stopPropagation(); // keep Lighter's and the extension's hotkeys out of it
            if (e.key === "Enter") rangeInput.blur();
            if (e.key === "Escape") {
                rangeInput.value = "";
                rangeInput.blur();
            }
        });
        rangeInput.addEventListener("blur", applyCustom);
        const rangeSeg = el("div", { class: "pp-dt-controls" });
        const boUnitSeg = el("div", { class: "pp-dt-controls" }, [
            el("button", {
                class: "pp-dt-btn",
                "data-bo-unit": "usd",
                text: "USD",
                title: "Maker USD collateral at risk (Bid: price × shares, Ask: (1 − price) × shares)",
                onclick: () => setBoUnit("usd"),
            }),
            el("button", {
                class: "pp-dt-btn",
                "data-bo-unit": "shares",
                text: "Shares",
                title: "Share depth (1 share settles to $1; matches Lighter's binary order book)",
                onclick: () => setBoUnit("shares"),
            }),
        ]);
        const boSideUpBtn = el("button", { class: "pp-dt-btn", "data-bo-side": "up", text: "Up", title: "View resting book from the Up / Yes side", onclick: () => setBoSide("up") });
        const boSideDownBtn = el("button", { class: "pp-dt-btn", "data-bo-side": "down", text: "Down", title: "View mirrored book from the Down / No side (100¢ − price)", onclick: () => setBoSide("down") });
        const boSideSeg = el("div", { class: "pp-dt-controls" }, [boSideUpBtn, boSideDownBtn]);
        const xAxisSeg = el("div", { class: "pp-dt-controls" }, [
            el("button", {
                class: "pp-dt-btn",
                "data-xaxis": "price",
                text: "Price",
                title: "Show prices on the horizontal axis",
                onclick: () => setXAxis("price"),
            }),
            el("button", {
                class: "pp-dt-btn",
                "data-xaxis": "bps",
                text: "bps",
                title: "Show basis points from mid on the horizontal axis",
                onclick: () => setXAxis("bps"),
            }),
        ]);
        const perpRightControls = el("div", { class: "pp-dt-controls" }, [
            xAxisSeg,
            el("span", { class: "pp-dt-sep" }),
        ]);
        const boRightControls = el("div", { class: "pp-dt-controls" }, [
            boUnitSeg,
            el("span", { class: "pp-dt-sep" }),
            boSideSeg,
            el("span", { class: "pp-dt-sep" }),
        ]);
        const labelsBtn = el("button", { class: "pp-dt-btn", text: "Labels", onclick: () => toggleLabelsPanel() });
        const rightGroup = el("div", { class: "pp-dt-controls" }, [perpRightControls, boRightControls, labelsBtn]);
        const head = el("div", { class: "pp-dt-head" }, [rangeSeg, rightGroup]);
        const legend = el("div", { class: "pp-dt-legend" });
        const notes = el("div");
        const svg = svgEl("svg");
        const empty = el("div", { class: "pp-dt-empty" });
        const tip = el("div", { class: "pp-dt-tip" });
        tip.style.display = "none";
        const chart = el("div", { class: "pp-dt-chart" }, [svg, empty, tip]);
        const pop = el("div", { class: "pp-dt-pop" });
        pop.style.display = "none";
        const root = el("div", { class: "pp-dt" }, [head, legend, notes, chart, pop]);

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
                const model = state.model;
                if (!ev || !model || !ui?.geom) return;
                const rect = ui.svgRect || (ui.svgRect = svg.getBoundingClientRect());
                const { left, width } = ui.geom;
                const px = ev.clientX - rect.left;
                if (px < left || px > left + width) {
                    hideTip();
                    return;
                }
                state.hoverX = ((px - left) / width) * model.span - model.bidPct;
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

        const built = {
            root, rangeSeg, rangeInput, perpRightControls, xAxisSeg, boRightControls, boUnitSeg, boSideSeg, boSideUpBtn, boSideDownBtn,
            labelsBtn, legend, notes, svg, empty, tip, chart, pop, modeKind: null,
            wrapper: null, geom: null, popStatus: null, cross: null, svgRect: null,
        };
        syncControlsForMode(built, isBinaryMode());
        return built;
    }

    function syncControlsForMode(targetUi, binary) {
        const kind = binary ? "binary" : "perp";
        if (targetUi.modeKind === kind) return;
        targetUi.modeKind = kind;
        targetUi.perpRightControls.style.display = binary ? "none" : "";
        targetUi.boRightControls.style.display = binary ? "" : "none";
        if (binary) {
            targetUi.rangeInput.placeholder = "±¢";
            targetUi.rangeInput.title = `Custom range, 0–${MAX_RANGE}¢ from mid. Enter to apply.`;
            targetUi.rangeInput.setAttribute("aria-label", "Custom range in cents from mid");
            targetUi.rangeSeg.replaceChildren(
                ...BO_RANGES.map((r) => el("button", { class: "pp-dt-btn", "data-range": String(r), text: `±${r}¢`, onclick: () => setRange(r) })),
                el("button", { class: "pp-dt-btn", "data-mode": "full", text: "Full", title: "Full binary range (0¢ to 100¢)", onclick: () => setRangeMode("full") }),
                el("button", { class: "pp-dt-btn", "data-mode": "visibleSides", text: "Attributed", onclick: () => setRangeMode("visibleSides") }),
                el("button", { class: "pp-dt-btn", "data-mode": "visibleMin", text: "Attributed ±", onclick: () => setRangeMode("visibleMin") }),
                targetUi.rangeInput,
            );
        } else {
            targetUi.rangeInput.placeholder = "±%";
            targetUi.rangeInput.title = `Custom range, 0–${MAX_RANGE}% from mid. Enter to apply.`;
            targetUi.rangeInput.setAttribute("aria-label", "Custom range in % from mid");
            targetUi.rangeSeg.replaceChildren(
                ...RANGES.map((r) => el("button", { class: "pp-dt-btn", "data-range": String(r), text: `±${r}%`, onclick: () => setRange(r) })),
                el("button", { class: "pp-dt-btn", "data-mode": "visibleSides", text: "Attributed", onclick: () => setRangeMode("visibleSides") }),
                el("button", { class: "pp-dt-btn", "data-mode": "visibleMin", text: "Attributed ±", onclick: () => setRangeMode("visibleMin") }),
                targetUi.rangeInput,
            );
        }
    }

    function hideTip() {
        state.hoverX = null;
        if (!ui) return;
        ui.tip.style.display = "none";
        if (ui.cross) ui.cross.style.display = "none";
    }

    function setRange(value) {
        if (isBinaryMode()) {
            if (state.prefs.boRangeMode === "fixed" && state.prefs.boRange === value) return;
            state.prefs.boRange = value;
            state.prefs.boRangeMode = "fixed";
        } else {
            if (state.prefs.rangeMode === "fixed" && state.prefs.range === value) return;
            state.prefs.range = value;
            state.prefs.rangeMode = "fixed";
        }
        savePrefs();
        refresh();
    }

    function setRangeMode(mode) {
        if (isBinaryMode()) {
            if (state.prefs.boRangeMode === mode) return;
            state.prefs.boRangeMode = mode;
        } else {
            if (state.prefs.rangeMode === mode) return;
            state.prefs.rangeMode = mode;
        }
        state.focus = null;
        savePrefs();
        refresh();
    }

    function setBoUnit(unit) {
        if (state.prefs.boUnit === unit) return;
        state.prefs.boUnit = unit;
        savePrefs();
        refresh();
    }

    function setBoSide(side) {
        if (state.prefs.boSide === side) return;
        state.prefs.boSide = side;
        savePrefs();
        refresh();
    }

    function setXAxis(axis) {
        if (state.prefs.xAxis === axis) return;
        state.prefs.xAxis = axis;
        savePrefs();
        refresh();
    }

    let embeddedHost = null;

    /** Lays the panel over the chart area under the tab row, where Lighter draws its depth chart. */
    function mountPanel(viewRow) {
        const tabPanel = viewRow.parentElement?.parentElement;
        const wrapper = tabPanel?.parentElement;
        if (!wrapper) return false;
        ui ??= buildUI();
        ui.root.classList.remove("pp-dt-embed");
        if (getComputedStyle(wrapper).position === "static") wrapper.style.position = "relative";
        if (ui.root.parentElement !== wrapper) wrapper.appendChild(ui.root);
        const top = `${Math.max(0, tabPanel.getBoundingClientRect().bottom - wrapper.getBoundingClientRect().top)}px`;
        if (ui.root.style.top !== top) ui.root.style.top = top;
        return true;
    }

    function mountEmbeddedPanel(host) {
        if (!host || !host.isConnected) return false;
        ui ??= buildUI();
        ui.root.classList.add("pp-dt-embed");
        ui.root.style.top = "";
        if (ui.root.parentElement !== host) host.appendChild(ui.root);
        return true;
    }

    // ---------- Render ----------
    function refresh() {
        if (!state.open || !ui) return;
        state.model = buildModel();
        renderHeader();
        renderChart();
        renderBinarySummary();
        if (state.hoverX !== null && ui.lastTipPos) renderTip(ui.lastTipPos.x, ui.lastTipPos.y);
    }

    function renderHeader() {
        const binary = isBinaryMode();
        syncControlsForMode(ui, binary);
        const model = state.model;
        const mode = binary ? state.prefs.boRangeMode : state.prefs.rangeMode;
        const activeRange = binary ? state.prefs.boRange : state.prefs.range;
        const presets = binary ? BO_RANGES : RANGES;
        const fixed = mode === "fixed";
        // The Attributed buttons' hover text says where the known orders end right now
        const proj = model?.snap || projectSnap(state.snap);
        const edges = proj ? visibleEdges(proj) : null;
        const nearer = edges && Math.min(edges.bid, edges.ask);
        const now = (text) => (edges ? ` Now ${text}.` : "");
        for (const b of ui.rangeSeg.querySelectorAll("button")) {
            const on = b.dataset.mode ? b.dataset.mode === mode : fixed && Number(b.dataset.range) === activeRange;
            b.setAttribute("aria-pressed", String(on));
            if (b.dataset.mode === "visibleSides") {
                b.title = `Each side out to its last known order (the best ${ORDER_LIMIT} per side), so every order shown has an owner.${now(edges && rangeText(edges.bid, edges.ask, binary))}`;
            }
            if (b.dataset.mode === "visibleMin") {
                b.title = `Both sides out to the nearer side's last known order, so every order shown has an owner.${now(edges && rangeText(nearer, nearer, binary))}`;
            }
        }
        // The box shows a custom range while it's the one in use
        const custom = fixed && !presets.includes(activeRange);
        if (document.activeElement !== ui.rangeInput) ui.rangeInput.value = custom ? `±${activeRange}${binary ? "¢" : "%"}` : "";
        ui.rangeInput.classList.toggle("pp-on", custom);
        if (binary) {
            ui.boSideUpBtn.textContent = state.market?.upLabel || "Up";
            ui.boSideDownBtn.textContent = state.market?.downLabel || "Down";
            for (const b of ui.boUnitSeg.querySelectorAll("button")) {
                b.setAttribute("aria-pressed", String(b.dataset.boUnit === state.prefs.boUnit));
            }
            for (const b of ui.boSideSeg.querySelectorAll("button")) {
                b.setAttribute("aria-pressed", String(b.dataset.boSide === state.prefs.boSide));
            }
        } else {
            for (const b of ui.xAxisSeg.querySelectorAll("button")) {
                b.setAttribute("aria-pressed", String(b.dataset.xaxis === state.prefs.xAxis));
            }
        }
        ui.labelsBtn.setAttribute("aria-pressed", String(ui.pop.style.display !== "none"));

        // Legend
        ui.legend.replaceChildren();
        if (model) {
            if (state.focus && !model.keys.includes(state.focus)) state.focus = null;
            for (const k of model.keys) {
                const layer = model.layers[k];
                const btn = el("button", {
                    class: `pp-dt-leg${state.focus && state.focus !== k ? " pp-dim" : ""}`,
                    title: k === UNATTRIBUTED ? `Depth past the best ${ORDER_LIMIT} orders per side, whose owners aren't known` : layer.label,
                    onclick: () => {
                        state.focus = state.focus === k ? null : k;
                        refresh();
                    },
                }, [swatch(k, layer.color), el("span", { text: layer.label })]);
                ui.legend.append(btn);
            }
        }

        // Notes
        ui.notes.replaceChildren();
        const note = (text, err) => ui.notes.append(el("div", { class: `pp-dt-note${err ? " pp-err" : ""}`, text }));
        if (state.rateLimited) {
            const hint = window._PP_lighterAuth?.hasToken()
                ? ""
                : " Add a Lighter read-only token in Metrics → API keys (or the extension toolbar icon) to use your account's rate limit.";
            note(`Lighter is rate limiting this browser; retrying in a minute.${hint}`, true);
        }
        else if (state.error) note(`Couldn't load orders: ${state.error}. Retrying.`, true);
        if (model) {
            const reachBid = model.reach.bid !== null && model.reach.bid > -model.bidPct ? model.reach.bid : null;
            const reachAsk = model.reach.ask !== null && model.reach.ask < model.askPct ? model.reach.ask : null;
            if (reachBid !== null || reachAsk !== null) {
                const fmtReach = (v) => (model.isBinary ? formatCentsDelta(v) : formatPct(v, 3));
                const where = [reachBid !== null && `bids to ${fmtReach(reachBid)}`, reachAsk !== null && `asks to ${fmtReach(reachAsk)}`].filter(Boolean).join(", ");
                const all = model.totals.bids + model.totals.asks;
                const spanLabel = model.isBinary && state.prefs.boRangeMode === "full" ? "0–100¢" : rangeText(model.bidPct, model.askPct, model.isBinary);
                note(model.fullBook
                    ? `Owners are only known for the best ${ORDER_LIMIT} orders per side (${where}). Deeper depth is Not attributed: ${all ? ((model.totals.unattributed / all) * 100).toFixed(0) : 0}% of depth within ${spanLabel}.`
                    : `Owners are only known for the best ${ORDER_LIMIT} orders per side (${where}); depth past them is still loading.`);
            }
        }
    }

    function renderChart() {
        if (!ui || !state.open) return;
        const model = state.model;
        const svg = ui.svg;
        svg.replaceChildren();
        ui.geom = null;
        if (!model) {
            const snapEmpty = state.snap && (state.snap.isBinary
                ? !state.snap.rawBids.length && !state.snap.rawAsks.length
                : !state.snap.bids.length && !state.snap.asks.length);
            if (snapEmpty) {
                ui.empty.textContent = state.market?.status === "settled"
                    ? "Market settled — order book closed."
                    : "No resting orders on this market.";
            } else {
                ui.empty.textContent = state.market ? "Loading orders…" : "Loading market…";
            }
            ui.empty.style.display = "";
            return;
        }
        ui.empty.style.display = "none";
        const W = ui.chart.clientWidth, H = ui.chart.clientHeight;
        if (W < 50 || H < 50) return;
        const m = { left: 8, right: 62, top: 12, bottom: 24 };
        const width = W - m.left - m.right, height = H - m.top - m.bottom;
        ui.geom = { left: m.left, top: m.top, width, height };
        ui.svgRect = null;
        const X = (x) => m.left + ((x + model.bidPct) / model.span) * width;
        const Y = (v) => m.top + height - (v / model.maxY) * height;
        const fmt = (n) => n.toFixed(1);

        const frag = document.createDocumentFragment();
        const text = (x, y, anchor, value) => {
            const t = svgEl("text", { x: fmt(x), y: fmt(y), "text-anchor": anchor });
            t.textContent = value;
            frag.append(t);
        };

        // Dashed grid with labels on the right axis, as on Lighter's depth chart
        const step = niceStep(model.maxY, 4);
        for (let i = 1; i * step <= model.maxY; i++) {
            const y = Y(i * step);
            frag.append(svgEl("line", { x1: m.left, x2: m.left + width, y1: fmt(y), y2: fmt(y), stroke: "var(--color-line, #ffffff12)", "stroke-dasharray": "3 3" }));
            text(m.left + width + 6, y + 3, "start", formatDepth(i * step, model.isBinary));
        }
        frag.append(svgEl("line", { x1: m.left + width, x2: m.left + width, y1: m.top, y2: m.top + height, stroke: "var(--color-line, #ffffff12)" }));
        frag.append(svgEl("line", { x1: m.left, x2: m.left + width, y1: m.top + height, y2: m.top + height, stroke: "var(--color-line, #ffffff12)" }));

        // Price axis: the range's edge prices at the ends, round prices between (or bps from mid)
        if (!model.isBinary && state.prefs.xAxis === "bps") {
            const lowBps = -model.bidPct * 100;
            const highBps = model.askPct * 100;
            const bpsStep = niceStep(highBps - lowBps, Math.max(2, Math.floor(width / 110)));
            const first = Math.ceil(lowBps / bpsStep);
            for (let i = first; i * bpsStep <= highBps; i++) {
                const bps = i * bpsStep;
                const px = X(bps / 100);
                if (px - m.left < 72 || m.left + width - px < 72) continue;
                text(px, H - 8, "middle", formatBps(bps));
            }
            text(m.left, H - 8, "start", formatBps(lowBps));
            text(m.left + width, H - 8, "end", formatBps(highBps));
        } else {
            const mid = model.snap.mid;
            const lowPrice = model.isBinary ? Math.max(0, mid - model.bidPct / 100) : Math.max(0, mid * (1 - model.bidPct / 100));
            const highPrice = model.isBinary ? Math.min(1, mid + model.askPct / 100) : mid * (1 + model.askPct / 100);
            const XP = model.isBinary ? (price) => X((price - mid) * 100) : (price) => X((price / mid - 1) * 100);
            const priceStep = niceStep(highPrice - lowPrice, Math.max(2, Math.floor(width / 110)));
            const first = Math.ceil(lowPrice / priceStep);
            for (let i = first; i * priceStep <= highPrice; i++) {
                const px = XP(i * priceStep);
                if (px - m.left < 56 || m.left + width - px < 56) continue;
                text(px, H - 8, "middle", formatPrice(i * priceStep));
            }
            text(m.left, H - 8, "start", formatPrice(lowPrice));
            text(m.left + width, H - 8, "end", formatPrice(highPrice));
        }

        // Each layer is the line at its cumulative top (precomputed in buildModel -> O(layers * points))
        const dim = (k) => state.focus !== null && state.focus !== k;
        const strokePaths = [];
        for (let ki = model.stackKeys.length - 1; ki >= 0; ki--) {
            const k = model.stackKeys[ki];
            const layer = model.layers[k];
            const unattributed = k === UNATTRIBUTED;
            const color = unattributed ? "var(--color-meta, #8a8f98)" : layer.color;
            const focused = state.focus === k;
            for (const pts of [model.bidPts, model.askPts]) {
                if (!pts.length) continue;
                const firstIdx = pts.findIndex((p) => p.vals[ki] > 0);
                if (firstIdx < 0) continue;
                const loFirst = ki > 0 ? pts[firstIdx].cum[ki - 1] : 0;
                const hiFirst = pts[firstIdx].cum[ki];
                const parts = [`M${fmt(X(pts[firstIdx].x))},${fmt(Y(loFirst))}V${fmt(Y(hiFirst))}`];
                for (let i = firstIdx + 1; i < pts.length; i++) {
                    parts.push(`H${fmt(X(pts[i].x))}V${fmt(Y(pts[i].cum[ki]))}`);
                }
                const d = parts.join("");
                if (focused && ki === 0) {
                    frag.append(svgEl("path", {
                        d: `${d}V${fmt(Y(0))}Z`,
                        fill: color,
                        "fill-opacity": unattributed ? 0.08 : 0.12,
                        stroke: "none",
                    }));
                }
                strokePaths.push(svgEl("path", {
                    d,
                    fill: "none",
                    stroke: color,
                    "stroke-width": focused ? 2.25 : 1.5,
                    "stroke-linejoin": "round",
                    "stroke-dasharray": unattributed ? "4 3" : "",
                    "stroke-opacity": dim(k) ? 0.2 : 1,
                }));
            }
        }
        frag.append(...strokePaths);

        // Where the known orders run out
        for (const reach of [model.reach.bid, model.reach.ask]) {
            if (reach === null || reach <= -model.bidPct || reach >= model.askPct) continue;
            frag.append(svgEl("line", { x1: fmt(X(reach)), x2: fmt(X(reach)), y1: m.top, y2: m.top + height, stroke: "var(--color-warn, #f5b83d)", "stroke-dasharray": "2 4" }));
        }

        // Persistent reusable crosshair line (avoids DOM create/destroy on every mousemove)
        const cross = svgEl("line", { class: "pp-cross", x1: 0, x2: 0, y1: m.top, y2: m.top + height, stroke: "var(--color-meta, #8a8f98)", "stroke-opacity": 0.6, "stroke-dasharray": "3 3" });
        cross.style.display = "none";
        ui.cross = cross;
        frag.append(cross);
        svg.replaceChildren(frag);
    }

    /** Value of each layer at a % from mid, and who is behind it (binary search). */
    function stackAt(x) {
        const model = state.model;
        const bid = x < 0;
        const pts = bid ? model.bidPts : model.askPts;
        let lo = 0, hi = pts.length - 1, idx = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (bid ? pts[mid].x >= x : pts[mid].x <= x) { idx = mid; lo = mid + 1; }
            else hi = mid - 1;
        }
        const point = idx >= 0 ? pts[idx] : null;
        if (!point) return null;
        const reached = bid ? model.bidReached : model.askReached;
        const perAcct = new Map();
        for (const o of bid ? model.snap.bids : model.snap.asks) {
            if (!reached(o.pct, x)) break;
            perAcct.set(o.acct, (perAcct.get(o.acct) || 0) + o.usd);
        }
        const membersOf = new Map(); // layer -> [[acct, usd]]
        for (const [acct, usd] of perAcct) {
            const k = model.layerOfAcct(acct);
            if (!membersOf.has(k)) membersOf.set(k, []);
            membersOf.get(k).push([acct, usd]);
        }
        for (const list of membersOf.values()) list.sort((a, b) => b[1] - a[1]);
        return { bid, point, membersOf };
    }

    function renderTip(px, py) {
        const model = state.model;
        if (!ui || !model || state.hoverX === null || !ui.geom) return;
        ui.lastTipPos = { x: px, y: py };
        const x = state.hoverX;
        const stack = Math.abs(x) < 1e-9 ? null : stackAt(x);
        if (!stack || !(stack.point.top > 0)) {
            ui.tip.style.display = "none";
            if (ui.cross) ui.cross.style.display = "none";
            return;
        }
        const { left, width } = ui.geom;
        const cx = (left + ((x + model.bidPct) / model.span) * width).toFixed(1);
        if (ui.cross) {
            ui.cross.setAttribute("x1", cx);
            ui.cross.setAttribute("x2", cx);
            ui.cross.style.display = "";
        }

        const decimals = model.span < 0.1 ? 4 : model.span < 1 ? 3 : 2;
        const mid = model.snap.mid;
        const price = model.isBinary ? Math.max(0, Math.min(1, mid + x / 100)) : mid * (1 + x / 100);
        const total = stack.point.top;
        const fmtVal = (v) => formatDepth(v, model.isBinary);
        const totalText = model.isBinary && state.prefs.boUnit === "shares" ? `${fmtVal(total)} shares` : fmtVal(total);
        const depthLabel = model.isBinary ? (state.prefs.boUnit === "shares" ? "Total Shares" : "Total Collateral") : "Total Depth";
        const rows = model.stackKeys
            .map((k, i) => ({ k, v: stack.point.vals[i] }))
            .filter((r) => r.v > 0)
            .sort((a, b) => b.v - a.v);

        const tip = ui.tip;
        const kv = (label, value, cls = "") => el("div", { class: "pp-dt-tip-kv" }, [el("span", { text: label }), el("b", { class: cls, text: value })]);
        const bpsDecimals = model.span < 0.1 ? 2 : model.span <= 2 ? 1 : 0;
        const rangeValue = model.isBinary
            ? formatCentsDelta(x)
            : state.prefs.xAxis === "bps"
                ? formatBps(x * 100, bpsDecimals)
                : formatPct(x, decimals);
        tip.replaceChildren(
            kv("Price", `${stack.bid ? "≥" : "≤"} ${formatPrice(price, true)}`),
            kv(depthLabel, totalText, stack.bid ? "pp-up" : "pp-down"),
            kv(model.isBinary ? "From Mid" : "Range", rangeValue),
            el("div", { class: "pp-dt-tip-sep" }),
        );
        for (const { k, v } of rows) {
            const layer = model.layers[k];
            const members = stack.membersOf.get(k) || [];
            const single = members.length === 1 && k !== OTHERS ? members[0][0] : null;
            const label = el("span", { class: "pp-lbl", text: layer.label });
            if (single !== null && !layer.label.startsWith("#")) label.append(el("span", { class: "pp-dt-tip-idx", text: `#${single}` }));
            tip.append(el("div", { class: "pp-dt-tip-row" }, [
                swatch(k, layer.color),
                label,
                el("span", { class: "pp-usd", text: fmtVal(v) }),
                el("span", { class: "pp-pct", text: `${((v / total) * 100).toFixed(0)}%` }),
            ]));
            if (single !== null || k === UNATTRIBUTED) continue;
            // Inside one owner the name is already on the row above: just tell its accounts apart
            const ownGroup = k !== OTHERS;
            const shown = rows.length > 5 ? TIP_MEMBERS_BUSY : TIP_MEMBERS;
            for (const [acct, usd] of members.slice(0, shown)) {
                const kind = accountKind(acct);
                const name = ownGroup ? (kind ? `${kind} #${acct}` : `#${acct}`) : accountLabel(acct);
                const sub = el("span", { class: "pp-lbl", text: name });
                if (!ownGroup && !name.startsWith("#")) sub.append(el("span", { class: "pp-dt-tip-idx", text: `#${acct}` }));
                tip.append(el("div", { class: "pp-dt-tip-row pp-dt-tip-sub" }, [sub, el("span", { class: "pp-usd", text: fmtVal(usd) }), el("span", { class: "pp-pct" })]));
            }
            if (members.length > shown) {
                tip.append(el("div", { class: "pp-dt-tip-row pp-dt-tip-sub" }, [el("span", { class: "pp-lbl", text: `+${members.length - shown} more accounts` })]));
            }
        }

        tip.style.display = "";
        const W = ui.chart.clientWidth, H = ui.chart.clientHeight;
        const tw = tip.offsetWidth, th = tip.offsetHeight;
        const tx = px + 14 + tw > W ? px - 14 - tw : px + 14;
        const ty = Math.min(Math.max(4, py - th / 2), Math.max(4, H - th - 4));
        tip.style.left = `${Math.max(4, tx)}px`;
        tip.style.top = `${ty}px`;
    }

    // ---------- Labels panel ----------
    const FORMAT_EXAMPLE = `{
  "accounts": {
    "<main account index>": { "l1": "<wallet>", "type": 0, "master": <main account index> },
    "<sub-account index>": { "l1": "<wallet>", "type": 1, "master": <main account index> },
    "<another account index>": { "name": "My desk" }
  },
  "l1": {
    "<wallet>": {
      "name": "Market Maker A",
      "x": "@handle",
      "telegram": "@handle",
      "description": "Free text"
    }
  }
}`;

    function toggleLabelsPanel(force) {
        if (!ui) return;
        const show = force ?? ui.pop.style.display === "none";
        ui.pop.style.display = show ? "" : "none";
        ui.popStatus = null;
        ui.confirmClear = false;
        if (show) {
            renderLabelsPanel();
            const btnRect = ui.labelsBtn.getBoundingClientRect();
            const rootRect = ui.root.getBoundingClientRect();
            const left = btnRect.left - rootRect.left;
            const top = btnRect.bottom - rootRect.top + 6;
            ui.pop.style.left = `${Math.max(10, Math.min(left, ui.root.clientWidth - ui.pop.offsetWidth - 10))}px`;
            ui.pop.style.top = `${top}px`;
        }
        renderHeader();
    }

    function setPopStatus(text, err) {
        ui.popStatus = { text, err };
        renderLabelsPanel();
    }

    function importText(text) {
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            setPopStatus(`Not valid JSON: ${e.message}`, true);
            return;
        }
        if (!data || typeof data !== "object" || Array.isArray(data) || (!data.accounts && !data.l1)) {
            setPopStatus('Expected an object with "accounts" and/or "l1".', true);
            return;
        }
        const incoming = normalizeLabels(data);
        const accounts = Object.keys(incoming.accounts).length;
        const wallets = Object.keys(incoming.l1).length;
        if (!accounts && !wallets) {
            setPopStatus("Nothing usable in that file. Check the format below.", true);
            return;
        }
        // Merge: imported entries win, field by field
        const merged = { accounts: { ...state.labels.accounts }, l1: { ...state.labels.l1 } };
        for (const [k, v] of Object.entries(incoming.accounts)) merged.accounts[k] = { ...merged.accounts[k], ...v };
        for (const [k, v] of Object.entries(incoming.l1)) merged.l1[k] = { ...merged.l1[k], ...v };
        ui.pasteOpen = false;
        saveLabels(merged);
        setPopStatus(`Imported ${accounts} accounts and ${wallets} wallets.`);
    }

    function exportLabels() {
        const blob = new Blob([JSON.stringify(state.labels, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = el("a", { href: url, download: `lighter-account-labels${SITE_SUFFIX}.json` });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1_000);
    }

    function renderLabelsPanel() {
        if (!ui || ui.pop.style.display === "none") return;
        const pop = ui.pop;
        const accounts = Object.keys(state.labels.accounts).length;
        const wallets = Object.keys(state.labels.l1).length;
        const site = BACKEND.isMainnet ? "app.lighter.xyz" : "robinhoodchain.lighter.xyz";

        const fileInput = el("input", { type: "file", accept: ".json,application/json" });
        fileInput.style.display = "none";
        fileInput.addEventListener("change", async () => {
            const file = fileInput.files?.[0];
            if (file) importText(await file.text());
        });

        const textarea = el("textarea", { placeholder: "Paste labels JSON", spellcheck: "false" });
        const pasteBox = ui.pasteOpen
            ? el("div", { class: "pp-dt-pop-row" }, [textarea, el("button", { class: "pp-dt-cta", text: "Import", onclick: () => importText(textarea.value) })])
            : null;

        const idxInput = el("input", { placeholder: "Account index", inputmode: "numeric", size: "14" });
        const nameInput = el("input", { placeholder: "Name", size: "16" });
        const saveOne = () => {
            const idx = Number(idxInput.value.trim());
            if (!Number.isSafeInteger(idx) || idx < 0 || !idxInput.value.trim()) {
                setPopStatus("Account index must be a whole number.", true);
                return;
            }
            const name = cleanText(nameInput.value, 64);
            const accountsCopy = { ...state.labels.accounts };
            const rec = { ...accountsCopy[idx] };
            if (name) rec.name = name;
            else delete rec.name;
            if (Object.keys(rec).length) accountsCopy[idx] = rec;
            else delete accountsCopy[idx];
            saveLabels({ ...state.labels, accounts: accountsCopy });
            setPopStatus(name ? `#${idx} is now "${name}".` : `Removed the name of #${idx}.`);
        };
        nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveOne(); });

        const clearBtn = el("button", {
            class: `pp-dt-btn${ui.confirmClear ? " pp-dt-danger" : ""}`,
            text: ui.confirmClear ? "Click again to clear" : "Clear",
            onclick: () => {
                if (!ui.confirmClear) {
                    ui.confirmClear = true;
                    renderLabelsPanel();
                    return;
                }
                ui.confirmClear = false;
                saveLabels({ accounts: {}, l1: {} });
                setPopStatus("Labels cleared.");
            },
        });

        const children = [
            el("div", { class: "pp-dt-pop-row" }, [
                el("span", { class: "pp-dt-title", text: "Account labels" }),
                el("span", { class: "pp-dt-meta", text: `${accounts} accounts · ${wallets} wallets` }),
            ]),
            el("p", { text: `Names for account indexes on ${site}. Kept only in this browser's extension storage; never uploaded.` }),
            el("div", { class: "pp-dt-pop-row" }, [
                el("button", { class: "pp-dt-cta", text: "Import file", onclick: () => fileInput.click() }),
                el("button", { class: "pp-dt-btn", "aria-pressed": String(!!ui.pasteOpen), text: "Paste JSON", onclick: () => { ui.pasteOpen = !ui.pasteOpen; renderLabelsPanel(); } }),
                el("button", { class: "pp-dt-btn", text: "Export", onclick: exportLabels }),
                clearBtn,
                fileInput,
            ]),
            pasteBox,
            ui.popStatus ? el("p", { class: `pp-dt-status${ui.popStatus.err ? " pp-err" : ""}`, text: ui.popStatus.text }) : null,
            el("div", { class: "pp-dt-pop-row" }, [idxInput, nameInput, el("button", { class: "pp-dt-btn", text: "Save", onclick: saveOne })]),
            el("p", { text: "Imports merge into what's stored. Accounts that share a name, or a wallet, stack as one owner." }),
            el("details", {}, [
                el("summary", { text: "File format" }),
                el("p", { text: 'A JSON object with "accounts" (account index → wallet, type, master account, name) and "l1" (wallet → name and socials). Every field is optional; other fields are ignored. type: 0 main, 1 sub-account, 2 public pool, 3+ system.' }),
                el("p", { text: "Replace each <…> with real values: indexes as numbers (keys in quotes), wallets as 0x addresses." }),
                el("pre", { text: FORMAT_EXAMPLE }),
            ]),
        ];
        pop.replaceChildren(...children.filter(Boolean));
        if (ui.pasteOpen) textarea.focus();
    }

    // ---------- Loop ----------
    function tick() {
        const visible = document.visibilityState === "visible";
        const embedded = !!(embeddedHost && embeddedHost.isConnected);
        if (!visible && !state.open && !embedded) return;
        const onTrade = /\/trade(\/|$)/.test(location.pathname);
        const boSlug = binarySlugFromPath();
        if (!onTrade && !boSlug) {
            embeddedHost = null;
            if (boShell?.card.isConnected) boShell.card.remove();
            setShowing(false);
            return;
        }

        const wasOpen = state.open;
        let market = null;
        if (boSlug) {
            embeddedHost = null;
            if (!stylesInjected) { injectStyles(); stylesInjected = true; }
            const section = findBinaryActivitySection();
            if (!section) {
                setShowing(false);
                return;
            }
            boShell ??= buildBinaryShell();
            if (boShell.card.parentElement !== section || section.firstElementChild !== boShell.card) {
                section.prepend(boShell.card);
            }
            syncBinaryShell();
            if (!state.prefs.boOpen) {
                setShowing(false);
                return;
            }
            setShowing(true);
            if (!mountEmbeddedPanel(boShell.body)) return;
            loadBinaryMarket(boSlug);
            market = binaryMarkets.get(boSlug) || null;
        } else {
            if (boShell?.card.isConnected) boShell.card.remove();
            const views = findViewButtons(); // only present on the Price tab
            if (views) {
                if (!stylesInjected) { injectStyles(); stylesInjected = true; }
                const depthView = views.depth.classList.contains("text-ink");
                ensureProSwitch(views.depth, depthView);
                if (!embedded) {
                    setShowing(depthView && state.pro);
                    if (!state.open || !mountPanel(views.row)) return;
                }
            } else if (!embedded) {
                setShowing(false);
                return;
            }

            if (embedded) {
                if (!stylesInjected) { injectStyles(); stylesInjected = true; }
                setShowing(true);
                if (!mountEmbeddedPanel(embeddedHost)) return;
            }

            loadMarkets();
            market = currentMarket();
        }

        if (market?.id !== state.market?.id) {
            state.market = market;
            state.snap = null;
            state.model = null;
            state.error = null;
            state.slots = new Map();
            state.focus = null;
            state.nextPollAt = 0;
            hideTip();
            refresh();
        } else if (!wasOpen && state.open) {
            refresh();
        }
        ensureSocket();
        if (state.market && visible && !state.fetching && Date.now() >= state.nextPollAt) pollOrders();
        if (visible) lookupNext();
        if (!state.model) renderChart(); // "Loading…" until the first snapshot
    }

    // Expose embedded mount API so Metrics tab can also render Pro Depth directly
    window._PP_proDepth = {
        mountEmbedded(host) {
            embeddedHost = host;
            if (!stylesInjected) { injectStyles(); stylesInjected = true; }
            tick();
            refresh();
        },
        unmountEmbedded() {
            if (!embeddedHost) return;
            embeddedHost = null;
            ui?.root.classList.remove("pp-dt-embed");
            tick();
        },
    };

    window._PP_lighterAuth?.onChange?.(() => {
        if (window._PP_lighterAuth.hasToken()) {
            lookupPausedUntil = 0;
            state.rateLimited = false;
            state.nextPollAt = 0;
        }
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") tick();
    });
    setInterval(tick, TICK_MS);
})();
