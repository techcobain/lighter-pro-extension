// hotkeys.js — Unified keyboard shortcuts for Lighter & Hyperliquid via platform.js
// Adds Option/Alt+M, L, B, S, A, T hotkeys with dynamic badges, double Option/Alt tap to pin/hide, and delegated Enter-to-trade.

(function () {
    "use strict";

    const cfg = window._PP_config;
    if (!cfg) return;

    const isMac = /Mac/i.test(navigator.platform);
    const focusDelay = cfg.focusDelayMs || 100;

    function focusAmountInput() {
        const inp = cfg.getAmountInput();
        if (inp) {
            inp.focus();
            inp.select?.();
        }
    }

    // Add styles for all hotkey badges once head/documentElement exists
    function injectHotkeyStyles() {
        if (document.getElementById("pp-hotkey-styles")) return;
        const style = document.createElement("style");
        style.id = "pp-hotkey-styles";
        style.textContent = `
    .pp-hk-badge span {
        margin-left: 0.5em;
        font-size: 0.8em;
        padding: 0.1em 0.4em;
        border-radius: 4px;
        background: rgba(120,120,120,0.08);
        color: inherit !important;
        font-weight: 400;
    }
    `;
        (document.head || document.documentElement).appendChild(style);
    }
    if (document.head || document.documentElement) injectHotkeyStyles();
    else document.addEventListener("DOMContentLoaded", injectHotkeyStyles, { once: true });

    function clickAndFocus(el, delay = focusDelay) {
        if (!el) return;
        setTimeout(() => {
            el.click();
            setTimeout(focusAmountInput, delay);
        }, 0);
    }

    function switchToSide(findFn) {
        const row = cfg.getBuySellRow();
        if (!row) return;
        const buttons = cfg.getSideButtons(row);
        clickAndFocus(findFn(buttons));
    }

    const keyBadge = (key) => (isMac ? `⌥+${key}` : `Alt+${key}`);

    function toggleBadge(el, cls, key, show) {
        if (!el) return;
        let span = el.querySelector(`.${cls}`);
        if (show) {
            if (!span) {
                span = document.createElement("span");
                span.className = `pp-hk-badge ${cls}`;
                const inner = document.createElement("span");
                inner.textContent = keyBadge(key);
                span.append(" ", inner);
                el.appendChild(span);
            }
        } else if (span) {
            span.remove();
        }
    }

    function showHotkeyLabels(show) {
        if (show) injectHotkeyStyles();
        toggleBadge(cfg.getMarketBtn(), "market-hotkey", "M", show);
        toggleBadge(cfg.getLimitBtn(), "limit-hotkey", "L", show);
        const sideRow = cfg.getBuySellRow();
        if (sideRow) {
            const buttons = cfg.getSideButtons(sideRow);
            toggleBadge(cfg.findBuyBtn(buttons), "buy-hotkey", "B", show);
            toggleBadge(cfg.findSellBtn(buttons), "sell-hotkey", "S", show);
        }
    }

    let lastAltTap = 0;
    let hotkeysPinned = false;

    document.addEventListener("keydown", (e) => {
        // Delegated Enter-to-trade when focused in Amount input (survives React re-renders)
        if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey && cfg.isAmountInput(e.target)) {
            const btn = cfg.getPlaceOrderBtn();
            if (btn && !btn.disabled) btn.click();
            return;
        }

        // Double tap detection for Alt/Option only (not Mac Cmd/Meta)
        if (e.key === "Alt" && !e.repeat) {
            const now = Date.now();
            if (now - lastAltTap < 400) {
                hotkeysPinned = !hotkeysPinned;
                showHotkeyLabels(hotkeysPinned);
            }
            lastAltTap = now;
        }

        if (e.altKey && !e.repeat) {
            if (!hotkeysPinned) showHotkeyLabels(true);
            switch (e.code) {
                case "KeyM":
                    clickAndFocus(cfg.getMarketBtn());
                    e.preventDefault();
                    break;
                case "KeyL":
                    clickAndFocus(cfg.getLimitBtn());
                    e.preventDefault();
                    break;
                case "KeyB":
                    switchToSide(cfg.findBuyBtn);
                    e.preventDefault();
                    break;
                case "KeyS":
                    switchToSide(cfg.findSellBtn);
                    e.preventDefault();
                    break;
                case "KeyA": {
                    const dd = cfg.getAdvancedBtn();
                    if (dd) {
                        if (cfg.advancedDropdownNeedsPointerEvents) {
                            dd.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
                            dd.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
                        }
                        dd.click();
                    }
                    e.preventDefault();
                    break;
                }
                case "KeyT": {
                    const twap = cfg.getTwapBtn();
                    if (twap) {
                        twap.click();
                        setTimeout(focusAmountInput, 150);
                    }
                    e.preventDefault();
                    break;
                }
            }
        }
    });

    document.addEventListener("keyup", (e) => {
        if (!e.altKey && !hotkeysPinned) showHotkeyLabels(false);
    });
    window.addEventListener("blur", () => {
        if (!hotkeysPinned) showHotkeyLabels(false);
    });
})();
