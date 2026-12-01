// popup.js — Toolbar popup for configuring Lighter Read-Only tokens, 0xArchive key & HL fee bps

(function () {
    "use strict";

    const SETTINGS_KEY = "pp_settings";
    const OXA_KEY = "pp_0xarchive_key";
    const PREFS_KEY = "pp_metrics_prefs";
    const HL_CACHE_KEYS = ["pp_hl_oi_daily", "pp_hl_liq_daily", "pp_hl_vol_daily", "pp_hl_fee_rate_cache"];
    const DEFAULT_BPS = 3.5;

    const $ = (id) => document.getElementById(id);

    function setStatus(id, text, err = false) {
        const el = $(id);
        if (!el) return;
        el.textContent = text;
        el.className = err ? "status err" : "status";
    }

    function setBadge(id, active, text) {
        const el = $(id);
        if (!el) return;
        el.textContent = text;
        el.className = active ? "badge active" : "badge";
    }

    function refreshUI() {
        chrome.storage.local.get([SETTINGS_KEY, OXA_KEY, PREFS_KEY], (data) => {
            const settings = data?.[SETTINGS_KEY] || {};
            const hasMainnet = !!(settings.auth_token || "").trim();
            const hasRh = !!(settings.auth_token_robinhood || "").trim();
            const hasOxa = !!(data?.[OXA_KEY] || "").trim();
            const prefs = data?.[PREFS_KEY] || {};
            const bps = Number.isFinite(prefs.hlFeeBps) ? prefs.hlFeeBps : DEFAULT_BPS;
            const auto = prefs.hlFeeAuto !== false;

            setBadge("ro-mainnet-badge", hasMainnet, hasMainnet ? "Saved ✓" : "Not set");
            $("ro-mainnet-input").placeholder = hasMainnet ? "Token saved — paste new to replace" : "ro:account:...";
            $("ro-mainnet-clear").style.display = hasMainnet ? "" : "none";

            setBadge("ro-rh-badge", hasRh, hasRh ? "Saved ✓" : "Not set");
            $("ro-rh-input").placeholder = hasRh ? "Token saved — paste new to replace" : "ro:account:...";
            $("ro-rh-clear").style.display = hasRh ? "" : "none";

            setBadge("oxa-badge", hasOxa, hasOxa ? "Saved ✓" : "Not set");
            $("oxa-input").placeholder = hasOxa ? "Key saved — paste new to replace" : "0xa_...";
            $("oxa-clear").style.display = hasOxa ? "" : "none";

            $("bps-badge").textContent = auto && hasOxa ? "Auto (sampled)" : `${bps} bps`;
            $("bps-input").value = String(bps);
        });
    }

    function saveRoToken(field, inputId, statusId) {
        const val = $(inputId).value.trim();
        if (!val) {
            setStatus(statusId, "Paste a read-only token first.", true);
            return;
        }
        chrome.storage.local.get(SETTINGS_KEY, (data) => {
            const next = { ...(data?.[SETTINGS_KEY] || {}), [field]: val };
            chrome.storage.local.set({ [SETTINGS_KEY]: next }, () => {
                $(inputId).value = "";
                const tip = !val.startsWith("ro:") ? " (Tip: prefer a ro:... read-only token.)" : "";
                setStatus(statusId, `Saved — applied to open Lighter tabs.${tip}`);
                refreshUI();
            });
        });
    }

    function clearRoToken(field, statusId) {
        chrome.storage.local.get(SETTINGS_KEY, (data) => {
            const next = { ...(data?.[SETTINGS_KEY] || {}) };
            delete next[field];
            chrome.storage.local.set({ [SETTINGS_KEY]: next }, () => {
                setStatus(statusId, "Removed (using IP rate limit).");
                refreshUI();
            });
        });
    }

    $("ro-mainnet-save").addEventListener("click", () => saveRoToken("auth_token", "ro-mainnet-input", "ro-mainnet-status"));
    $("ro-mainnet-clear").addEventListener("click", () => clearRoToken("auth_token", "ro-mainnet-status"));
    $("ro-mainnet-input").addEventListener("keydown", (e) => { if (e.key === "Enter") $("ro-mainnet-save").click(); });

    $("ro-rh-save").addEventListener("click", () => saveRoToken("auth_token_robinhood", "ro-rh-input", "ro-rh-status"));
    $("ro-rh-clear").addEventListener("click", () => clearRoToken("auth_token_robinhood", "ro-rh-status"));
    $("ro-rh-input").addEventListener("keydown", (e) => { if (e.key === "Enter") $("ro-rh-save").click(); });

    $("oxa-save").addEventListener("click", () => {
        const val = $("oxa-input").value.trim();
        if (!val) {
            setStatus("oxa-status", "Paste a 0xArchive API key first.", true);
            return;
        }
        chrome.storage.local.set({ [OXA_KEY]: val }, () => {
            $("oxa-input").value = "";
            setStatus("oxa-status", "Saved — open Lighter tabs updated.");
            refreshUI();
        });
    });
    $("oxa-clear").addEventListener("click", () => {
        chrome.storage.local.remove(OXA_KEY, () => {
            setStatus("oxa-status", "0xArchive API key removed.");
            refreshUI();
        });
    });
    $("oxa-input").addEventListener("keydown", (e) => { if (e.key === "Enter") $("oxa-save").click(); });

    $("oxa-clear-cache").addEventListener("click", () => {
        chrome.storage.local.remove(HL_CACHE_KEYS, () => {
            setStatus("oxa-status", "Cached Hyperliquid history cleared.");
        });
    });

    $("bps-save").addEventListener("click", () => {
        const v = parseFloat($("bps-input").value);
        if (!Number.isFinite(v) || v <= 0 || v > 50) {
            setStatus("bps-status", "Enter a value between 0.1 and 50 bps.", true);
            return;
        }
        const rounded = Math.round(v * 100) / 100;
        chrome.storage.local.get(PREFS_KEY, (data) => {
            const next = { ...(data?.[PREFS_KEY] || {}), hlFeeBps: rounded, hlFeeAuto: false };
            chrome.storage.local.set({ [PREFS_KEY]: next }, () => {
                setStatus("bps-status", `Manual override saved (${rounded} bps).`);
                refreshUI();
            });
        });
    });
    $("bps-auto").addEventListener("click", () => {
        chrome.storage.local.get(PREFS_KEY, (data) => {
            const next = { ...(data?.[PREFS_KEY] || {}), hlFeeAuto: true };
            chrome.storage.local.set({ [PREFS_KEY]: next }, () => {
                setStatus("bps-status", "Auto per-market sampling enabled.");
                refreshUI();
            });
        });
    });
    $("bps-input").addEventListener("keydown", (e) => { if (e.key === "Enter") $("bps-save").click(); });

    refreshUI();
})();
