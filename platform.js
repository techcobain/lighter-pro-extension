// platform.js — Lighter backend config, read-only token auth helper, and UI selectors
// Supports: app.lighter.xyz (mainnet) and robinhoodchain.lighter.xyz

(function () {
    "use strict";

    // Each Lighter site has its own backend, markets, accounts, and read-only token.
    const LIGHTER_MAINNET = {
        isMainnet: true,
        api: "https://mainnet.zklighter.elliot.ai/api/v1",
        stream: "wss://mainnet.zklighter.elliot.ai/stream",
    };
    const LIGHTER_ROBINHOOD = {
        isMainnet: false,
        api: "https://api.rh.lighter.xyz/api/v1",
        stream: "wss://api.rh.lighter.xyz/stream",
    };

    const lighterBackend = location.hostname === "robinhoodchain.lighter.xyz" ? LIGHTER_ROBINHOOD : LIGHTER_MAINNET;
    const lighterApiHost = new URL(lighterBackend.api).hostname;
    const roField = lighterBackend.isMainnet ? "auth_token" : "auth_token_robinhood";

    const AMOUNT_INPUT_SEL = 'input[data-testid="place-order-size-input"], input[placeholder="0.0"], input[placeholder="0"]';

    const lighterConfig = {
        getMarketBtn: () => document.querySelector('[data-testid="select-order-type-market"]'),
        getLimitBtn: () => document.querySelector('[data-testid="select-order-type-limit"]'),
        getAdvancedBtn: () => {
            const dd = document.querySelector('[data-testid="select-order-type-dropdown"]');
            if (dd) return dd;
            for (const b of document.querySelectorAll('button, [role="button"]')) {
                if (/^advanced$/i.test(b.textContent.trim()) ||
                    b.querySelector('span')?.textContent.trim().toLowerCase() === 'advanced') {
                    return b;
                }
            }
            return null;
        },
        getAdvancedLabel: () => "Advanced",
        getTwapBtn: () => document.querySelector('[data-testid="select-order-type-twap"]'),

        getBuySellRow: () => document.querySelector('div.relative.flex.h-8'),
        getSideButtons: (row) => Array.from(row.querySelectorAll('button')),
        findBuyBtn: (btns) => btns.find((b) => /buy|long/i.test(b.textContent)),
        findSellBtn: (btns) => btns.find((b) => /sell|short/i.test(b.textContent)),

        amountInputSelector: AMOUNT_INPUT_SEL,
        getAmountInput: () => document.querySelector(AMOUNT_INPUT_SEL),
        isAmountInput: (el) => !!el?.matches?.(AMOUNT_INPUT_SEL),
        getPlaceOrderBtn: () => document.querySelector('button[data-testid="place-order-button"]'),
        focusDelayMs: 100,
        advancedDropdownNeedsPointerEvents: true,
    };

    // ---------- Read-Only Token Auth (strictly scoped per Lighter site) ----------
    let _roToken = null;
    let _roRejectedStatus = null;
    const _roListeners = new Set();

    function notifyRoListeners() {
        for (const fn of _roListeners) {
            try { fn(_roToken); } catch (e) {}
        }
    }

    function setRoTokenFromSettings(settings, forceNotify = false) {
        const next = (settings?.[roField] || "").trim() || null;
        if (next !== _roToken || (forceNotify && _roRejectedStatus !== null)) {
            _roToken = next;
            _roRejectedStatus = null;
            notifyRoListeners();
        }
    }

    const _roReady = new Promise((resolve) => {
        try {
            chrome.storage.local.get("pp_settings", (d) => {
                setRoTokenFromSettings(d?.pp_settings);
                resolve(_roToken);
            });
        } catch (e) {
            resolve(null);
        }
    });

    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === "local" && changes.pp_settings) {
                setRoTokenFromSettings(changes.pp_settings.newValue, true);
            }
        });
    } catch (e) {}

    function isSameLighterApi(url) {
        try {
            return new URL(String(url), location.origin).hostname === lighterApiHost;
        } catch (e) {
            return false;
        }
    }

    async function lighterFetch(url, opts = {}) {
        await _roReady;
        const token = _roToken;
        if (!token || _roRejectedStatus || !isSameLighterApi(url)) {
            return fetch(url, opts);
        }
        const headers = new Headers(opts.headers || undefined);
        if (!headers.has("Authorization")) headers.set("Authorization", token);
        const resp = await fetch(url, { ...opts, headers });
        // If token is invalid/expired on a public endpoint, fall back to unauthenticated fetch
        if (resp.status === 401 || resp.status === 403) {
            _roRejectedStatus = resp.status;
            notifyRoListeners();
            return fetch(url, opts);
        }
        return resp;
    }

    window._PP_lighterAuth = {
        ready: _roReady,
        field: roField,
        hasToken: () => !!_roToken && !_roRejectedStatus,
        hasConfiguredToken: () => !!_roToken,
        rejectedStatus: () => _roRejectedStatus,
        onChange: (fn) => {
            _roListeners.add(fn);
            return () => _roListeners.delete(fn);
        },
        saveToken: (token) => new Promise((resolve) => {
            const clean = String(token || "").trim();
            try {
                chrome.storage.local.get("pp_settings", (d) => {
                    const next = { ...(d?.pp_settings || {}) };
                    if (clean) next[roField] = clean;
                    else delete next[roField];
                    chrome.storage.local.set({ pp_settings: next }, () => {
                        setRoTokenFromSettings(next, true);
                        resolve(true);
                    });
                });
            } catch (e) {
                resolve(false);
            }
        }),
    };
    window._PP_lighterFetch = lighterFetch;
    window._PP_lighterBackend = lighterBackend;
    window._PP_config = lighterConfig;
})();
