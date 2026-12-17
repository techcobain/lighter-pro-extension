# Lighter Pro Extension

A lightweight, dependency-free Chrome extension that enhances [Lighter.xyz](https://app.lighter.xyz) (`app.lighter.xyz` and `robinhoodchain.lighter.xyz`) with portfolio & risk metrics, live funding rates, sortable market selector columns, owner-attributed Pro Depth, a historical Metrics tab (with Hyperliquid comparisons), and keyboard shortcuts.

Zero third-party libraries, zero `MAIN`-world script injection, and minimal permissions (`storage` only).

## Features

### Portfolio & Risk Metrics
- **Long vs Short**, **L/S Ratio**, **Long/Short vs Portfolio** (with pair counts), **Net Leverage**
- **Value at Risk (24H 95%)**, **Risk of Liquidation**, **Net Beta** (vs BTC) — constants auto-extracted from Lighter's bundle and cached per deploy hash
- **Show/Hide Values:** Click any metric value to mask it
- **Live Funding Rates:** Inline predicted next funding rate on each position row via Lighter's WebSocket (`market_stats/all`) with REST fallback
- **TradingView Equation:** One-click copy of a top-10 notional-weighted TradingView expression (`SYMBOLUSDT^weight`)

### Market Selector Columns
Adds two sortable columns to Lighter's market selector in list view:
- **Spread bps:** Live best bid/ask spread in basis points (amber ≥ 10 bps, red ≥ 50 bps)
- **7D Funding** *(perps)*: Cumulative hourly funding over the last 7 days, cached locally per Lighter site

### Pro Depth
Accessible from **two places**:
1. Lighter's **Price → Depth** view via the **Pro** switch next to `Depth`
2. The **Metrics → Pro Depth** tab

Shows resting orderbook depth stacked by owner (from `orderBookOrders` + full book depth past the best 250 orders via the shared `order_book` WebSocket as **Not attributed**), with custom ±% ranges, **Attributed** / **Attributed ±** modes, owner highlight on legend click, and local JSON account label import/export.

### Metrics Tab
Injects a **Metrics** tab next to Lighter's **Price / Funding / Details** tabs:
- **Open Interest (`OI (USD)` / `OI (coin)` & `% of HL`):** Adaptive resolution across timeframes (`1h` on `24H`, `4h` on `7D` and `12h` on `30D` via [0xArchive](https://0xarchive.io) + local WS snapshots, and `1d` back to genesis on `90D` / `1Y` / `ALL` via Lighter `exchangeMetrics` + live `orderBookDetails`), compared against Hyperliquid (`metaAndAssetCtxs` + 0xArchive). Supports core perps, `1000`/`k`-prefixed memes, and HIP-3 equities (`xyz:NVDA` / `rhQQQ`). Internally normalized to **1-sided USD** with **`1-sided / 2-sided`**, **`Price-adj`** (divides OI USD by Lighter's `/candles` close price at matching `1h`/`4h`/`12h`/`1d` resolution to plot pure coin/contract units), and optional stacked **Lighter Funding** & **HL Funding** (side-by-side bars + cumulative funding lines per exchange and cumulative `Lighter − HL` delta when both are active).
- **Fees (`Fees (USD)` & `% of HL (est.)`):** Daily Lighter trading fees (`maker_fee + taker_fee`, with maker/taker breakdown on hover). When a 0xArchive key is set, Hyperliquid fees automatically sample 1,000 real fills per market (`taker + maker` net of `builder_fee`, cached 24h) and use exact daily `quote_volume` from 0xArchive candles (falling back to HL's free `candleSnapshot` × configurable manual bps for older dates or when no key is set).
- **Liq Volume (`Liq Vol (USD)` & `% of HL`):** Daily Lighter liquidation volume and `% of Hyperliquid` via 0xArchive `/liquidations/{symbol}/volume`.
- **Liq Fees (`Liq Fees (USD)`):** Daily Lighter liquidation fees (standalone).
- **Pro Depth:** Embedded Pro Depth chart directly inside Metrics.
- **Funding (stacked under Open Interest):** Toggle **Lighter Funding** and/or **HL Funding** to add a funding pane below OI that shares its time axis. Lighter comes from `/fundings` (the source of Lighter's Funding tab) and Hyperliquid from the free `fundingHistory` info endpoint. Bars show the settled rate per hour on `24H` and the daily sum on longer ranges. Positive means longs pay. Hovering shows each value with its APR and the Lighter − HL spread, and the summary strip shows the average APR for the range. Settled history is cached locally as daily sums and backfilled once per range.
- **24H (hourly, Open Interest only):** Hourly buckets for OI, `% of HL` and funding. Lighter's API only keeps daily OI history, so the extension records hourly Lighter OI snapshots from the shared `market_stats` WebSocket while a Lighter tab is open (kept for 8 days). Hours with no snapshot show as gaps. Hourly HL OI uses 0xArchive `interval=1h`.

Toggle USD and `% of HL` independently to view either metric alone or overlaid on a dual Y-axis across `24H` (OI only), `7D`, `30D`, `90D`, `1Y`, or `ALL`, and toggle **Log** to switch the Y-axis (both USD and `% of HL`) to a logarithmic scale on Open Interest, Fees, Liq Volume, and Liq Fees.

### API keys (Toolbar Popup & Lighter UI)
Click the extension's toolbar icon (or **API keys** inside the Metrics tab) to configure:
- **Lighter Read-Only Token (`ro:...`):** Stored separately for `app.lighter.xyz` and `robinhoodchain.lighter.xyz`. Attached as `Authorization` on all Lighter REST calls so requests count against your account's rate-limit tier (e.g. Builder tier) instead of the 60 req/min IP limit, with automatic faster pacing and 401/403 unauthenticated fallback.
- **0xArchive API Key:** Used for historical Hyperliquid OI and Liquidation Volume (free keys cover 30 days; daily bars cache locally in `chrome.storage.local` so history accumulates over time).
- **HL Effective Fee Rate (bps):** Adjusts the fee rate used for `Fees % of HL (est.)`.

### Hotkey Controls

| Action | Mac | Windows/Linux |
|---|---|---|
| Switch to Market tab | ⌥ + M | Alt + M |
| Switch to Limit tab | ⌥ + L | Alt + L |
| Open Advanced dropdown | ⌥ + A | Alt + A |
| Select TWAP (when dropdown open) | ⌥ + T | Alt + T |
| Switch to Buy / Long | ⌥ + B | Alt + B |
| Switch to Sell / Short | ⌥ + S | Alt + S |
| Execute trade (in Amount input) | Enter | Enter |
| Pin/hide hotkey badges | Double-tap ⌥ | Double-tap Alt |

## Architecture

```
manifest.json      — MV3, Lighter-only content scripts, storage permission, toolbar popup
background.js      — MV3 service worker: 0xArchive proxy (OI & liquidation volume)
popup.html/css/js  — Extension toolbar popup for API keys & HL fee bps
platform.js        — Lighter backend config, site-scoped RO token auth, UI selectors
content.js         — Portfolio & risk metrics, shared Lighter WS, funding rates, TV equation
hotkeys.js         — Keyboard shortcuts & delegated Enter-to-trade
market-columns.js  — Sortable Spread bps & 7D Funding columns in the market selector
pro-depth.js       — Owner-attributed depth chart (Price → Depth → Pro & Metrics → Pro Depth)
metrics-tab.js     — Metrics tab (OI, Fees, Liq Volume, Liq Fees, embedded Pro Depth, API keys)
```

## Installation

1. Clone this repository.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Visit [app.lighter.xyz/trade](https://app.lighter.xyz/trade) or [robinhoodchain.lighter.xyz/trade](https://robinhoodchain.lighter.xyz/trade).

## Credits & License

Originally forked from [hansolar21/perpetualpulse_extension](https://github.com/hansolar21/perpetualpulse_extension) (MIT License, Copyright © 2025 hansolar) and adapted into a standalone Lighter-focused extension. See [LICENSE](LICENSE).

