# V100 Rise/Fall Bot

Deriv R_100, one-minute candles, with automatic **Rise/Fall** entries. The active flow no longer buys Touch contracts. Browser and VPS share the same signal, order, settlement and recovery code.

## Entry rules

A new, **completed-candle C5** signal must agree with the adapted Trend Reactor filter:

| Check | Rise | Fall |
|---|---|---|
| UT Bot, key 2 / ATR10 | Fresh buy crossover | Fresh sell crossover |
| Supertrend, ATR7 × 2 | Bullish | Bearish |
| SMA20 | Close above, SMA rising | Close below, SMA falling |
| RSI14 | Greater than 52, less than 70 | Greater than 30, less than 48 |
| CCI25 on closes | Bullish persistent bias | Bearish persistent bias |
| EMA200 | Close above | Close below |

CCI crossing above +50 sets bullish bias; crossing below −50 sets bearish bias. C5 supplies the fresh trigger. AO is recorded but is not required. This adapts the pasted indicator's CCI/EMA filter; it does not reproduce its standalone first-arrow-per-bias-phase rule. Attribution and the CC BY-NC-SA 4.0 notice remain in the source.

At least 200 consecutive completed minutes are needed. Forming candles and historical signals never trigger buys. Entries expire ten seconds after candle close; a stale/disconnected feed blocks automatic purchases. Only one account contract can be open, including older Touch contracts.

**Rise uses CALL; Fall uses PUT.** Price must finish strictly above/below the broker entry price at expiry. An earlier favorable touch does not win. The default expiry is **nine minutes**, configurable in Trade settings.

## Recovery cycle

- Starting stake: **0.35 USD**; desired cycle profit: **0.30 USD**.
- Minimum net win return: **86%**, allowing broker cent rounding. This is a quote filter, not a promised payout or win probability.
- After a loss, size from unrecovered losses plus target profit, divided by actual quoted net return, rounded up to cents. The final quote must cover that amount.
- A full recovery resets the next stake. **Six consecutive losses stop the cycle.** Unaffordable stakes and invalid quotes are blocked.
- Broker settlements update a per-account ledger. Reloads and restarts preserve pending orders and debt. Ambiguous buy replies block purchases until broker reconciliation.
- Manual orders use the same cycle. “Accept cycle losses and reset” abandons the recorded recovery target; it does not refund losses.

At an exact 86% return, illustrative stakes are 0.35, 0.76, 1.64, 3.55, 7.68 and 16.61. Six losses cost **30.59**, leaving 25.41 from 56. Broker rounding can change the stakes. No strategy guarantees a win within six trades or growth from 56 to 1,000.

## Validation result

An offline check of the existing 43,260-candle dataset (30 September–30 October 2026 UTC), using nine-minute expiry, produced **304 wins / 589 trades = 51.61%**, and a longest losing sequence of **seven**. At an assumed 86% net return, break-even is **53.76%**; flat-stake performance was **−23.56 stake units**.

This is a candle approximation: next-minute open for entry, expiry-minute close for exit, ties lose, overlapping contracts skipped. It uses no execution delay or broker quotes and does not simulate recovery staking or the six-loss halt. Indicator seeds depend on history length. This previously inspected dataset is not an untouched holdout. These results do **not** establish a profitable edge. No trained ML model is claimed.

Reproduce without connecting an account:

~~~powershell
node scripts/research-rise-fall.mjs research-output/candles.json 9
~~~

## Run and test

Node.js 20.19+ and a modern browser supporting Web Locks are required.

~~~powershell
npm install
npm run dev
npm test
npm run build
npm run lint
~~~

In **Trade settings**, load accounts, select the intended account, connect, and review expiry and recovery amounts. Use a demo account for forward validation. Auto is OFF on a fresh installation or Touch migration. Automatic and manual controls can place actual broker orders once connected and enabled/clicked.

The UI shows C5 checks, CCI bias, EMA, recovery debt and pending settlement. Trade-history exports identify CALL/PUT separately from old Touch trades. **Previous Touch research** preserves the earlier studies and decision journal; touch percentages are not Rise/Fall win rates. Earlier documentation is preserved in [docs/LEGACY_RESEARCH.md](docs/LEGACY_RESEARCH.md).

## VPS worker

Deploy updated **frontend and autotrade worker together** (protocol 3). A legacy worker cannot be enabled from this UI. The existing production composition can be rebuilt with:

~~~powershell
docker compose -p deriv -f docker-compose.prod.yml -f docker-compose.ssl-ports.yml --env-file .env.prod up -d --build --force-recreate frontend research autotrade edge
~~~

Retain the named data volumes. The worker stores atomic per-account recovery files in `auto-trade-data` and prevents a second worker from using the same directory. Old Touch settings migrate with Auto OFF and full-balance staking removed. An old `AUTO_TRADE_ENABLED` environment value does not enable trading.

Set matching `AUTO_TRADE_API_TOKEN` / frontend `VITE_AUTO_API_TOKEN` for control authentication. Production compose passes the token during the frontend build. Health checks are public; status and controls require authentication. Broker credentials stay out of status responses.

With an authenticated worker, the Auto switch transfers settings and recovery state to it. After VPS ownership, browser purchases remain blocked until a successful stop response. Ambiguous control responses or conflicting histories block transfer. Browser execution needs the tab open; VPS execution can continue after it closes. Use one execution installation per account: different devices and unrelated trading apps do not share the browser lock or worker ledger.

Checked with mocked broker tests, an isolated worker integration test and a production build. This change has not been deployed or forward-tested on a connected Deriv account.
