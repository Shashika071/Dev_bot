"""Compare fixed manual C5 entry rules on the archived October R_100 ticks."""

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from runpy import run_path

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "research-output/c5-manual-evidence-2026-11-15"
PRIOR = run_path(str(ROOT / "scripts/research-c5-tick-rsi.py"))
RULES = ("immediate", "wait10", "rsi20", "rsi30", "rsi20Rebound",
         "pullbackATR", "threeTicks", "pullbackTurn")
LATENCIES = (0, 2, 5)
SPLIT = int(datetime(2026, 10, 21, tzinfo=timezone.utc).timestamp())


def triggers(t, price, rsi, first, stop, side, atr):
    # Every predicate is evaluated at the observed tick. Earlier tick changes
    # build momentum inside the watch interval only. Never revisit a skipped C5.
    q = price[first:stop]
    osc = rsi[first:stop] if side == 1 else 100 - rsi[first:stop]
    change = side * np.diff(q)
    def first_true(mask, offset=0):
        where = np.flatnonzero(mask)
        return int(first + offset + where[0]) if len(where) else None
    return {
        "immediate": first,
        "wait10": first_true(t[first:stop] >= t[first] + 10),
        "rsi20": first_true(osc <= 20),
        "rsi30": first_true(osc <= 30),
        "rsi20Rebound": first_true((osc[:-1] <= 20) & (osc[1:] > 20), 1),
        "pullbackATR": first_true(side*(q-q[0]) <= -0.15*atr*100),
        "threeTicks": first_true((change[:-2]>0) & (change[1:-1]>0) & (change[2:]>0), 3),
        "pullbackTurn": first_true((change[:-2]<0) & (change[1:-1]<0) & (change[2:]>0), 3),
    }


def score(t, price, tick, side, latency):
    processed = int(t[tick]) + latency
    fill = int(np.searchsorted(t, processed, side="right"))
    expiry = processed + 540
    stop = int(np.searchsorted(t, expiry, side="right"))
    delta = (price[fill+1:stop]-price[fill]) * side
    assert len(delta) > 0 and processed < t[fill] <= processed+2
    return {"decision": int(t[tick]), "fill": int(t[fill]), "entryCents": int(price[fill]),
            "expiry": expiry, "hit": bool(delta.max() >= 1), "opposite": bool(delta.min() <= -1)}


def utc_bounds(rows):
    # A separate day-block bootstrap per contrast retains paired C5 observations
    # and same-day dependence. Bonferroni covers the seven candidate comparisons.
    by_day = {}
    for day, paired, side in rows:
        v = by_day.setdefault(day, [0,0,0])
        v[0] += 1
        v[1] += paired
        v[2] += side
    if len(by_day) < 2:
        return None
    a = np.array(list(by_day.values()))
    rng = np.random.default_rng(15112026)
    samples = a[rng.integers(len(a), size=(20000, len(a)))].sum(axis=1)
    result = samples[:,1:] / samples[:,[0]]
    alpha = 0.05/(len(RULES)-1)
    return {"paired95pp": np.quantile(result[:,0]*100,[.025,.975]).tolist(),
            "pairedFamily95pp": np.quantile(result[:,0]*100,[alpha/2,1-alpha/2]).tolist(),
            "versusRandom95pp": np.quantile(result[:,1]*50,[.025,.975]).tolist()}


def summarize(rows, rule, latency):
    n = hits = opp = base_hits = skipped_hits = skipped_misses = 0
    no_overlap = no_overlap_hits = 0
    first_free = -1
    gaps, pairs = [], []
    for row in rows:
        base = row["rules"]["immediate"][latency]
        entry = row["rules"][rule]
        if entry is None:
            skipped_hits += int(base["hit"])
            skipped_misses += int(not base["hit"])
            continue
        outcome = entry[latency]
        hit, opposite = int(outcome["hit"]), int(outcome["opposite"])
        n += 1
        hits += hit
        opp += opposite
        base_hits += int(base["hit"])
        gaps.append(outcome["decision"]-row["confirmed"])
        pairs.append((row["confirmed"]//86400, hit-int(base["hit"]), hit-opposite))
        if outcome["decision"] >= first_free:
            no_overlap += 1
            no_overlap_hits += hit
            first_free = outcome["expiry"]
    return {"signals": len(rows), "trades": n, "hits": hits, "misses": n-hits,
            "rate": hits/n if n else None, "oppositeHits": opp, "randomRate": (hits+opp)/(2*n) if n else None,
            "immediateHitsOnSameSignals": base_hits, "pairedDeltaHits": hits-base_hits,
            "skippedImmediateHits": skipped_hits, "skippedImmediateMisses": skipped_misses,
            "medianDelay": float(np.median(gaps)) if n else None,
            "oneOpenAtATime":{"n":no_overlap,"hits":no_overlap_hits},
            "intervals": utc_bounds(pairs)}


def write_report(result, excluded):
    labels = {"immediate":"Immediate C5", "wait10":"Wait 10 seconds", "rsi20":"Tick RSI(10) 20/80",
              "rsi30":"Tick RSI(10) 30/70", "rsi20Rebound":"RSI returns through 20/80",
              "pullbackATR":"Adverse pullback of 0.15 × closed M1 ATR(14)",
              "threeTicks":"Three consecutive tick changes in C5 direction",
              "pullbackTurn":"Two adverse tick changes then one favorable change"}
    lines = ["# C5 manual entry timing on R_100", "",
             "October 1–30, 2026 UTC. Original confirmed one-minute C5 only. A RISE uses a barrier 0.01 above the simulated fill, and a FALL uses a barrier 0.01 below it. The observation window ends at the next M1 close. Each rule takes its first eligible tick. The two thresholds for RSI are reversed for FALL. The rebound requires observing the excursion and a return through the level during the window.", "",
             "Processing starts at decision time plus the specified delay. Entry is the first tick strictly after processing. Only later ticks through processing + 540 seconds can reach the target. A missed observation deadline skips the setup. Eligibility requires 260 contiguous RSI warmup ticks and continuous common coverage through confirmation + 605 seconds. %d C5 signals were excluded. All quotes are measured in integer cents." % len(excluded), "",
             "## Two-second processing delay", "",
             "| Entry rule | October hits / entries | Touch rate | Random direction at same fills | Immediate hits on these entries | Early hits / entries | Later hits / entries |",
             "|---|---:|---:|---:|---:|---:|---:|"]
    for key in RULES:
        a, e, l = (result[p][2][key] for p in ("all","early","late"))
        lines.append(f"| {labels[key]} | {a['hits']}/{a['trades']} | {a['rate']:.2%} | {a['randomRate']:.2%} | {a['immediateHitsOnSameSignals']} | {e['hits']}/{e['trades']} | {l['hits']}/{l['trades']} |")
    lines.extend(["", "Random direction is the expected result of choosing a fair side at the identical fill and expiry. The same-signal immediate count is a retrospective timing comparison. Which signals will qualify for a delayed rule is unknown at the original C5 confirmation. October 21 separates the early and late periods. Any earlier outcome that could cross this boundary is excluded from the split analysis. October had already been inspected in earlier studies.", "",
                  "## Price touches across processing delays", "",
                  "| Entry rule | 0s, next tick | 2s, next tick | 5s, next tick | Misses skipped at 2s | Immediate hits forgone at 2s |",
                  "|---|---:|---:|---:|---:|---:|"])
    for key in RULES:
        a,b,c = (result["all"][delay][key] for delay in LATENCIES)
        lines.append(f"| {labels[key]} | {a['rate']:.2%} | {b['rate']:.2%} | {c['rate']:.2%} | {b['skippedImmediateMisses']} | {b['skippedImmediateHits']} |")
    rs = result["all"][2]["rsi20"]
    base = result["all"][2]["immediate"]
    family = rs["intervals"]["pairedFamily95pp"]
    lines.extend(["", f"The earlier ideal RSI test counted the quote that disclosed the trigger as the fill and found 57/57. With two seconds of processing before the next tick, RSI gave {rs['hits']}/{rs['trades']}. It improved the hit count by {rs['pairedDeltaHits']} relative to immediate entry on the selected signals, but the approximate family-adjusted interval for the change was {family[0]:+.2f} to {family[1]:+.2f} percentage points. The intervals use paired UTC-day resampling. A small number of failures and previously examined dates limit inference.", "",
                  f"At two seconds, allowing one open window at a time until expiry gives {base['oneOpenAtATime']['hits']}/{base['oneOpenAtATime']['n']} immediate C5 touches and {rs['oneOpenAtATime']['hits']}/{rs['oneOpenAtATime']['n']} RSI touches. The primary tables allow overlapping windows. This sensitivity does not assume a loss can be recovered with a larger stake.", "",
                  "These data contain underlying prices. Broker quotes, stakes, actual entry spots, settlements and profit for this contract are unavailable. Deriv defines the entry spot for digital options as the next tick after its servers process the contract. [Deriv trading terms](https://deriv.com/terms-and-conditions/trading-terms)", "",
                  "Run `python scripts/research-c5-manual-timing.py` to regenerate [summary counts](timing.json) and [per-signal entries](timing-events.json)."])
    (OUT/"timing.md").write_text("\n".join(lines)+"\n",encoding="utf-8")


def main():
    pp = PRIOR["load"](PRIOR["OUTPUT"]/"protocol.json")
    times, quotes, fingerprint = PRIOR["ticks"](pp)
    t = np.asarray(times, dtype=np.int64)
    price = np.rint(100*quotes).astype(np.int64)
    assert np.all(np.abs(quotes*100-price) < 1e-7)
    rsi, segments, gaps = PRIOR["calculate_rsi"](times,quotes,10,260)
    signals = PRIOR["load"](PRIOR["OBS"])
    start, end = map(PRIOR["epoch"], [pp["fromUTC"],pp["untilUTC"]])
    rows, excluded = [], []
    for sig in signals:
        c = sig["confirmedTime"]
        if not start <= c < end:
            continue
        assert c == sig["signalTime"]+60 and all(sig["flags"][k] for k in ("ut","sma","supertrend","rsi"))
        first, stop, last = np.searchsorted(t,[c,c+60,c+605])
        if (last >= len(t) or t[first]-c >= 2 or t[last]-(c+605) >= 2 or
                segments[first] != segments[last] or not np.isfinite(rsi[first])):
            excluded.append(c)
            continue
        side = 1 if sig["side"]=="RISE" else -1
        candidates = triggers(t,price,rsi,int(first),int(stop),side,sig["features"]["atr14"])
        results = {key: None if tick is None else {lag:score(t,price,tick,side,lag) for lag in LATENCIES}
                   for key,tick in candidates.items()}
        rows.append({"confirmed":c,"side":sig["side"],"rules":results})
    assert len({r["confirmed"] for r in rows}) == len(rows)
    assert rows == sorted(rows,key=lambda x:x["confirmed"])
    cohorts = {"all":rows, "early":[r for r in rows if r["confirmed"]+605<SPLIT],
               "late":[r for r in rows if r["confirmed"]>=SPLIT]}
    result = {name:{lag:{rule:summarize(sample,rule,lag) for rule in RULES} for lag in LATENCIES}
              for name,sample in cohorts.items()}
    OUT.mkdir(parents=True, exist_ok=True)
    report = {"ticks":len(t), "tickHash":fingerprint,
              "signalHash":hashlib.sha256(PRIOR["OBS"].read_bytes()).hexdigest(),
              "archiveGaps":gaps, "excluded":excluded, "split":SPLIT, "cohorts":result}
    (OUT/"timing.json").write_text(json.dumps(report, indent=2)+"\n", encoding="utf-8")
    (OUT/"timing-events.json").write_text(json.dumps(rows,separators=(",",":")),encoding="utf-8")
    write_report(result, excluded)
    for period in cohorts:
        for rule in RULES:
            s = result[period][2][rule]
            print(period, rule, s["hits"], s["trades"], s["pairedDeltaHits"],
                  round(100*s["randomRate"],2) if s["trades"] else None)


if __name__ == "__main__":
    main()
