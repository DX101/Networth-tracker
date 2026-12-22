# NetWorth Tracker Release Notes

## v2.5.8 (2026-12-22)

### Cloud Startup, Desktop Recovery & Mobile/Desktop Update Prompts
- **Fast Render Cloud Boot & Bounded Drive Timeout**: Express now binds immediately on startup with a `dbReadyPromise` readiness guard on API routes (`GET /api/health` responds right away) and a `15s` timeout on Google Drive boot lookup/download, eliminating cold-start port-bind hangs.
- **Self-Healing Login Wake-Up & Retry**: The Login screen continuously polls remote `/health` every `3.5s` through transient `502`/`503` restarts or `dbReady: false` boot states, automatically switching to **🟢 Cloud Server Online** once ready, while idempotent `GET` and `/auth/*` requests retry transient `502`/`503`/`504` responses.
- **One-Click Desktop Local Fallback**: Added a direct **💻 Use Local Desktop Server (Offline)** recovery button inside the login error box and Server Settings for Desktop users when Render is asleep or unreachable.
- **Cross-Platform Update Prompts (Desktop & Mobile)**: Added mobile/APK GitHub Release update checking (`Settings → About → Check for Updates` and top **Download Update** banner) alongside Desktop auto-updates (`v2.5.8`), and bumped Android `versionCode` (`20508`) / `versionName` (`2.5.8`).

## v2.5.7 (2026-12-11)

### Portfolio, Investments & Day's P&L
- **Stocks & Mutual Funds Day's P&L and % Change**: Tracks `previous_close` from Yahoo Finance, Google Finance, and MFAPI, displaying daily gain/loss and percentage in a Portfolio summary card and table column (including expanded lot rows and INR/native dual currency support).
- **Accurate Same-Day & Mixed-Lot Day's P&L**: Lots purchased today calculate Day's P&L against their `buy_price` baseline instead of yesterday's `previous_close`, preventing pre-buy gap-up distortions.
- **SIP / Lumpsum Buy & Bank Deduction (`➕ SIP / Buy`)**: Added quick SIP/lumpsum modal on Stocks and Mutual Funds with auto-calculated units from Amount Invested ÷ NAV, `Monthly SIP Amount` persistence, and optional Edit-mode bank deduction + Cashflow logging.
- **NPS Contributions & Edit Deduction (`➕ Contribute / SIP`)**: Added dedicated NPS SIP / voluntary contribution modal with 6-decimal unit precision (`total_cost_override`) and fixed NPS Edit modal bank deduction math.
- **Bidirectional Tenure ↔ Maturity Date Sync (Bonds, FDs, RDs)**: Entering Tenure (e.g., `18 Months`, `555 Days`, `1 Year 6 Months`) automatically computes Maturity Date, and changing Maturity Date or Start Date recalculates Tenure using month-end-safe local dates.
- **Automatic Bank & Cashflow Reversal on Investment Deletion**: Deleting an investment lot (`DELETE /api/investments/:id`) now automatically deletes its linked `Investment Deposit` Cashflow entries (including legacy unlinked deposits) and refunds the deducted Bank Account balance atomically.
- **Live Price Auto-Fetch Overhaul**: Added Yahoo v7 crumb batch quotes, Yahoo v8/search fallbacks, Google Finance consent fallback, FX `er-api` fallback, inline `⚡ Fetch Live` button in Add/Edit Investment modal, and automatic 90s portfolio sync on open.

### Liabilities & Debt Management
- **Pay EMI & Foreclose in Liabilities**: Added **`✓ Pay EMI`** and **`Foreclose`** action buttons directly in the **Liabilities** table with optional **Paid From Account** bank deduction, `remaining_emis` countdown, Cashflow `EMI/Loan Payments` logging, and **Direct Principal Reduction** (`principal_only`) option.

### Cloud Sync, Security & Stability
- **Multi-Table Cloud Sync & Offline Resilience**: Immediate custom category persistence, multi-table cloud merge with stale-overwrite protection (`pullNewerFromGoogleDriveIfAvailable`), and 68 full-stack security, validation, and reliability fixes across API routes and SQLite persistence.
- **Cashflow & Mobile UI Polish**: Added monthly/category Cashflow breakdown report, horizontal table scroll buttons, mobile modal/slider swipe guards, and removed duplicate Hide buttons from Dashboard and Cashflow.
- **Desktop Window & Auto-Updater Fixes**: Resolved packaged Electron window visibility race, added fallback updater feed configuration (`app-update.yml`), added top in-app update download/restart prompt banner, and updated Settings → About to display the live package version.
