"""Replay the pre-existing C5 + tick RSI(10) 20/80 rule on separate November dates."""

from datetime import datetime, timezone
from importlib.util import spec_from_file_location, module_from_spec
import json
from pathlib import Path

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "research-output/c5-manual-evidence-2026-11-15/independent"
SOURCE = spec_from_file_location("previous_rsi", ROOT / "scripts/research-c5-tick-rsi.py")
PREVIOUS = module_from_spec(SOURCE)
SOURCE.loader.exec_module(PREVIOUS)


def utc(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat()


def fill(times, cents, decision, side, latency):
    processed = decision + latency
    index = int(np.searchsorted(times, processed, side="right"))
    stop = int(np.searchsorted(times, processed+540, side="right"))
    changes = side*(cents[index+1:stop]-cents[index])
    assert len(changes) > 0 and times[index] > processed and times[stop-1] <= processed+540
    return {"entry": int(times[index]), "price": int(cents[index])/100, "hit": bool(max(changes) >= 1),
            "opposite": bool(min(changes) <= -1), "expiry": processed+540}


def score(rows, field):
    n = len(rows)
    hits = sum(r[field]["hit"] for r in rows)
    opp = sum(r[field]["opposite"] for r in rows)
    return {"n": n, "hits": hits, "misses": n-hits, "oppositeHits": opp,
            "rate": hits/n if n else None, "fairRate": (hits+opp)/(2*n) if n else None}


def nonoverlapping(rows, field, latency):
    eligible = []
    previous_expiry = -1
    for r in rows:
        decision = r["confirmed"] if field == "immediate" else r["trigger"]
        if decision >= previous_expiry:
            eligible.append(r)
            previous_expiry = r[field]["expiry"]
    return score(eligible, field)


def interval(rows):
    day_stats = {}
    for r in rows:
        d = day_stats.setdefault(r["confirmed"]//86400, np.zeros(6))
        d[0] += 1
        d[1] += r["immediate"]["hit"]
        if r["delayed"]:
            dl = r["delayed"]
            d[2:] += [1, dl["hit"], dl["opposite"], r["immediate"]["hit"]]
    stats = np.array(list(day_stats.values()))
    rng = np.random.default_rng(20261115)
    sample = stats[rng.integers(len(stats), size=(20000, len(stats)))].sum(axis=1)
    n, base, kept, wins, opposite, matched = sample[sample[:,2] > 0].T
    def band(deltas):
        return np.quantile(100*deltas, [0.025,0.975]).tolist()
    return {"combinedVsAllPP": band(wins/kept-base/n), "timingVsMatchedPP": band((wins-matched)/kept),
            "directionVsFairPP": band((wins-opposite)/(2*kept))}


def main():
    data = json.loads((OUT/"series.json").read_bytes())
    ticks = np.asarray(data["ticks"], dtype=np.int64)
    times, cents = ticks[:,0], ticks[:,1]
    assert np.all(np.diff(times)>0)
    rsi, segments, _ = PREVIOUS.calculate_rsi(times, cents/100, 10, 260)
    results = {0: [], 2: [], 5: []}
    excluded = []
    seen = set()
    for sig in data["signals"]:
        t, side = sig["confirmed"], 1 if sig["side"] == "RISE" else -1
        assert t not in seen and t%60 == 0
        seen.add(t)
        start = int(np.searchsorted(times, t))
        end = int(np.searchsorted(times, t+606))
        if (start >= len(times) or times[start]-t >= 2 or end >= len(times) or times[end]-t-606 >= 2
                or segments[start] != segments[end] or not np.isfinite(rsi[start])):
            excluded.append(t)
            continue
        cut = int(np.searchsorted(times, t+60))
        allowed = rsi[start:cut]
        matches = np.flatnonzero(allowed <= 20 if side == 1 else allowed >= 80)
        wait_time = int(times[start + matches[0]]) if len(matches) else None
        for latency, rows in results.items():
            rows.append({"confirmed":t, "side":sig["side"], "trigger":wait_time,
                         "immediate":fill(times, cents, int(times[start]), side, latency),
                         "delayed":fill(times, cents, wait_time, side, latency) if wait_time is not None else None})

    report = {"protocol":json.loads((OUT/"protocol.json").read_bytes()),
              "data":json.loads((OUT/"data-manifest.json").read_bytes()),"excluded":excluded,"latency":{}}
    lines = ["# Separate November tick replay of C5 entry timing", "",
             "R_100 C5 signal times run from 1 November 00:00 through 14 November 00:00 UTC, exclusive. The sample contains the 13 complete November days available at selection time. The RSI rule was fixed from the preceding October study. Times and prices come from public underlying quotes. The archive contains no matched historical ONETOUCH purchases, prices, payouts or settlements for ±0.01 and nine minutes.", "",
             "| Processing delay | Immediate C5 | Immediate on the RSI subset | RSI decision | Random side at RSI times |",
             "|---|---:|---:|---:|---:|"]
    for latency, rows in results.items():
        selected = [r for r in rows if r["delayed"] is not None]
        skipped = [r for r in rows if r["delayed"] is None]
        baseline, matched, delayed = score(rows,"immediate"),score(selected,"immediate"),score(selected,"delayed")
        report["latency"][latency] = {
            "immediate":baseline, "matchedImmediate":matched, "delayed":delayed, "skippedImmediate":score(skipped,"immediate"),
            "oneAtATimeImmediate":nonoverlapping(rows, "immediate", latency),
            "oneAtATimeDelayed":nonoverlapping(selected, "delayed", latency),
            "bySide":{s:score([r for r in selected if r["side"]==s],"delayed") for s in ("RISE","FALL")},
            "medianWaitSeconds":float(np.median([r["trigger"]-r["confirmed"] for r in selected])) if selected else None,
            "missToHit":sum(not r["immediate"]["hit"] and r["delayed"]["hit"] for r in selected),
            "hitToMiss":sum(r["immediate"]["hit"] and not r["delayed"]["hit"] for r in selected),
            "pairedUtcDayBootstrap95":interval(rows) if selected else None}
        def shown(s):
            return f"{s['hits']}/{s['n']} ({s['rate']:.2%})" if s["n"] else "No entries"
        fair = f"{delayed['fairRate']:.2%}" if selected else "N/A"
        lines.append(f"| {latency} seconds | {shown(baseline)} | {shown(matched)} | {shown(delayed)} | {fair} |")
    lines += ["", f"The replay used {len(times):,} quotes, {len(data['signals']):,} confirmed production signals, and excluded {len(excluded)} signals for incomplete contiguous tick coverage or insufficient RSI warmup. The first public quote strictly after decision plus processing delay represents the entry spot. The barrier is 0.01 from this entry. Only later quotes through processing plus 540 seconds can touch. A qualifying RSI reading must appear during the first minute after the C5 confirmation. A sensitivity delay can place the modeled fill after that minute. Signal windows can overlap.",
              "", "Chance comparison is the expected touch rate for a uniformly random side at identical fill times. Day-cluster intervals and individual fills are available in the adjacent JSON files. Thirteen days give limited precision, especially for the smaller RSI group. Primary comparison uses zero added processing delay with a mandatory next-tick fill. The 2- and 5-second processing delays are sensitivity checks.",
              "", "Reproduce with `node scripts/research-c5-independent-ticks.mjs --download`, then `python -B scripts/research-c5-independent-fill.py`. Omit `--download` after the public quote pages have been cached."]
    (OUT/"report.json").write_text(json.dumps(report, indent=2)+"\n",encoding="utf-8")
    (OUT/"report.md").write_text("\n".join(lines)+"\n",encoding="utf-8")
    (OUT/"entries.json").write_text(json.dumps(results, separators=(",",":")),encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
