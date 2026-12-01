"""Summarize measured arms. Usage: summarize.py OUT_DIR RESULTS_DIR ARM...

Each ARM directory holds one wave's client log, worker and dispatcher trace,
samplers, audit commit times, details and uncached-oracle records. Writes
samples.csv (one row per Editor), arms.csv and summary.json to RESULTS_DIR.
All quantiles are nearest rank. Rank 19 of 20 is the p95."""
import csv, json, math, sys
from pathlib import Path

out_root, results = Path(sys.argv[1]), Path(sys.argv[2])
results.mkdir(parents=True, exist_ok=True)

def load(path):
    if not path.exists():
        return []
    return [json.loads(l) for l in path.read_text().splitlines() if l.startswith("{")]

def q(values, p):
    values = sorted(values)
    return values[math.ceil(p * len(values)) - 1] if values else None

def stats(values):
    return {k: (round(q(values, p), 3) if values else None) for k, p in (("p50", .5), ("p95", .95), ("max", 1))}

from datetime import datetime
def epoch_ms(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000

editors, arms = [], {}
for label in sys.argv[3:]:
    d = out_root / label
    client = load(d / "client.log")
    samples = [r for r in client if "wallReady" in r or "error" in r and "id" in r]
    wave = next(r for r in client if "passed" in r)
    usage = [r for r in client if r.get("phase") == "api process"]
    # Container arms run every API as pid 1. docker-arm.sh keeps each
    # container's records in CONTAINER.worker.jsonl and CONTAINER.loop.jsonl;
    # series are keyed by replica and pid.
    replica_logs = sorted(d.glob("*.worker.jsonl"))
    if replica_logs:
        wk, loop = [], []
        for n, path in enumerate(replica_logs):
            name = path.name.removesuffix(".worker.jsonl")
            wk += [dict(r, replica=n) for r in load(path)]
            loop += [dict(r, replica=n) for r in load(d / (name + ".loop.jsonl"))]
    else:
        wk, loop = load(d / "worker.jsonl"), load(d / "loop.jsonl")
    process_key = lambda r: (r.get("replica"), r.get("pid"))
    claims = {r["id"]: r for r in wk if r["type"] == "claim"}
    jobs = {r["id"]: r for r in wk if r["type"] == "job"}
    warms = [r for r in wk if r["type"] == "warm"]
    ticks = [r for r in wk if r["type"] == "tick"]
    audit = {r["setId"]: epoch_ms(r["timestamp"]) for r in load(d / "audit.jsonl")}
    details = {r["setId"]: r for r in load(d / "details.jsonl")}
    oracle = {r["id"]: r for r in load(d / "oracle.jsonl")}
    sampled = load(d / "samples.jsonl")
    size = int(label.split("-")[1])
    # Settings the arm passed to the API and client (issue 212), from arm.sh.
    settings = dict(l.split("=", 1) for l in (d / "settings.txt").read_text().splitlines() if "=" in l) if (d / "settings.txt").exists() else {}
    debounce = int(settings.get("NSGFW_PREVIEW_DEBOUNCE_MS", 500))
    target = 2000 if size <= 200 else 60000
    ok = [s for s in samples if "wallReady" in s]
    w0 = min(s["wallStart"] for s in ok)
    w1 = max(s["wallReady"] for s in ok)
    rows = []
    for s in ok:
        sid = s["setId"]
        j, c, det = jobs[sid], claims[sid], details[sid]
        assert det["artifactSha256"] == oracle[sid]["digest"], sid
        assert det["updateNsg"] == det["nsGs"] == size
        put_end = s["wallStart"] + s["editMs"]
        commit = audit.get(sid)
        row = dict(arm=label, editor=s["id"], setId=sid, revision=1,
            diffNsgs=det["nsGs"], updateNsg=det["updateNsg"], steps=det["steps"],
            computingPolls=s["pending"],
            editToReadyMs=round(s["ms"], 3), putMs=round(s["editMs"], 3),
            commitToPutEndMs=round(put_end - commit, 3) if commit else None,
            dueToClaimMs=round(c["wall"] - (commit + debounce), 3) if commit else None,
            putEndToClaimMs=round(c["wall"] - put_end, 3),
            putEndToStartMs=round(j["startWall"] - put_end, 3),
            claimToStartMs=j["startWall"] - c["wall"],
            serviceMs=round(j["serviceMs"], 3), loadMs=round(j["loadMs"], 3),
            engineMs=round(j.get("engineMs", 0), 3),
            endToReadyMs=round(s["wallReady"] - j["endWall"], 3),
            cache="warm" if j["pinnedHit"] and j["deployedHit"] else ("partial" if j["pinnedHit"] or j["deployedHit"] else "cold"),
            pid=j.get("pid"), threadId=j["threadId"],
            heapUsedMiB=round(j["heapUsed"] / 2**20, 1) if "heapUsed" in j else None,
            artifactSha256=det["artifactSha256"], summarySha256=det["summarySha256"], planSha256=det["planSha256"],
            putBytes=s.get("putBytes"))
        rows.append(row)
    editors.extend(rows)
    def window(rows, key="wall"):
        return [r for r in rows if w0 <= r[key] <= w1]
    # API CPU across all replicas, from the sampler at 250 ms.
    def api_cpu(r):
        return sum(p["cpuSeconds"] for p in (r["api"] or [])) if isinstance(r["api"], list) else (r["api"] or {}).get("cpuSeconds", 0)
    def api_rss(r):
        return sum(p["rssKiB"] for p in r["api"]) if isinstance(r["api"], list) else (r["api"] or {}).get("rssKiB", 0)
    if not sampled:
        # Capped containers: the API's own monitor, one series per process.
        by_pid = {}
        for r in loop:
            by_pid.setdefault(process_key(r), []).append(r)
        walls = sorted({r["wall"] for r in loop})
        sampled = []
        for wall in walls:
            api = []
            for series in by_pid.values():
                prior = [x for x in series if x["wall"] <= wall]
                if prior:
                    api.append(dict(pid=prior[-1]["pid"], rssKiB=prior[-1]["rssKiB"], cpuSeconds=prior[-1]["cpuSeconds"]))
            sampled.append(dict(wall=wall, api=api, pgCpuSeconds=0, pgRssKiB=0))
    inside = window(sampled)
    before = [r for r in sampled if w0 - 1500 <= r["wall"] < w0 and r["api"]]
    span = (w1 - w0) / 1000
    def cores(key):
        if len(inside) < 2:
            return None
        return round((key(inside[-1]) - key(inside[0])) / ((inside[-1]["wall"] - inside[0]["wall"]) / 1000), 2)
    idle = next((r for r in client if r.get("phase") == "idle"), None)
    warm_before = [r for r in warms if r["endWall"] <= w0]
    first_warms = {}
    for r in warms:
        first_warms.setdefault((process_key(r), r["threadId"]), r)
    arms[label] = dict(
        commit=(d / "commit.txt").read_text().strip(), size=size, targetMs=target, settings=settings,
        slots=None, replicas=len(usage), samples=len(samples), errors=wave["errors"], timeouts=wave["timeouts"],
        withinTarget=sum(r["editToReadyMs"] <= target for r in rows), passed=wave["passed"],
        oracleMatches=len(oracle), claims=sum(1 for r in wk if r["type"] == "claim"),
        releases=sum(1 for r in wk if r["type"] == "release"),
        jobs=len(jobs), threadsUsed=len({(process_key(r), r["threadId"]) for r in jobs.values()}),
        cache={k: sum(r["cache"] == k for r in rows) for k in ("warm", "partial", "cold")},
        idleBeforeBurstMs=idle["ms"] if idle else 0,
        warmups=dict(count=len(warms), threads=len(first_warms), loaded=sum(r["loaded"] for r in warms),
                     errors=sum(bool(r.get("error")) for r in warms),
                     firstMs=stats([r["ms"] for r in first_warms.values()]),
                     firstCpuMs=stats([r["cpuMs"] for r in first_warms.values()]),
                     laterMs=stats([r["ms"] for r in warms if r not in first_warms.values()]),
                     finishedBeforeBurst=len({(process_key(r), r["threadId"]) for r in warm_before}),
                     lastFirstWarmEndToBurstMs=round(w0 - max(r["endWall"] for r in first_warms.values()), 1) if first_warms else None),
        postgresStatementTimeouts=sum("canceling statement due to statement timeout" in l for l in (d / "pg.log").read_text().splitlines()),
        apiPeakRssMiB=[round(u["maxRSS"] / 1024, 1) for u in usage],
        apiSampledPeakRssMiB=round(max(api_rss(r) for r in sampled if r["api"]) / 1024, 1),
        apiRssBeforeBurstMiB=round(api_rss(before[-1]) / 1024, 1) if before else None,
        apiMeanCoresInWave=cores(api_cpu), postgresMeanCoresInWave=cores(lambda r: r["pgCpuSeconds"]),
        apiCpuSecondsInWave=round(api_cpu(inside[-1]) - api_cpu(inside[0]), 2) if len(inside) > 1 else None,
        waveSeconds=round(span, 3),
        eventLoopMaxMsInWave=round(max((r["maxMs"] for r in window(loop)), default=0), 1),
        dispatcherMaxTickGapMsInWave=max((r["gap"] for r in window(ticks)), default=None),
        dispatcherMaxTickMsInWave=round(max((r["ms"] for r in window(ticks)), default=0), 1),
        **{k: stats([r[k] for r in rows if r[k] is not None]) for k in (
            "editToReadyMs", "putMs", "commitToPutEndMs", "dueToClaimMs", "putEndToClaimMs", "putEndToStartMs",
            "claimToStartMs", "serviceMs", "loadMs", "engineMs", "endToReadyMs")},
        warmServiceMs=stats([r["serviceMs"] for r in rows if r["cache"] == "warm"]),
        putBytes=stats([r["putBytes"] for r in rows if r["putBytes"] is not None]),
        coldServiceMs=stats([r["serviceMs"] for r in rows if r["cache"] != "warm"]),
    )
    if not isinstance(wave["p95"], str):
        assert round(wave["p95"], 3) == arms[label]["editToReadyMs"]["p95"], label

with (results / "samples.csv").open("w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(editors[0]), lineterminator="\n")
    w.writeheader()
    w.writerows(editors)
(results / "summary.json").write_text(json.dumps(arms, indent=2) + "\n")
flat = []
for label, a in arms.items():
    flat.append(dict(arm=label, commit=a["commit"][:8], size=a["size"], replicas=a["replicas"],
        settings=" ".join(k + "=" + v for k, v in sorted(a["settings"].items())),
        idleBeforeBurstMs=a["idleBeforeBurstMs"], withinTarget=a["withinTarget"], errors=a["errors"],
        oracleMatches=a["oracleMatches"], editToReadyP50=a["editToReadyMs"]["p50"], editToReadyP95=a["editToReadyMs"]["p95"],
        putP95=a["putMs"]["p95"], putEndToClaimP95=a["putEndToClaimMs"]["p95"], putEndToStartP95=a["putEndToStartMs"]["p95"], dueToClaimP95=a["dueToClaimMs"]["p95"],
        serviceWarmP95=a["warmServiceMs"]["p95"], serviceColdP95=a["coldServiceMs"]["p95"],
        warmJobs=a["cache"]["warm"], coldJobs=a["cache"]["cold"] + a["cache"]["partial"],
        releases=a["releases"], apiPeakRssMiB=max(a["apiPeakRssMiB"]) if len(a["apiPeakRssMiB"]) == 1 else sum(a["apiPeakRssMiB"]),
        apiRssBeforeBurstMiB=a["apiRssBeforeBurstMiB"], apiMeanCores=a["apiMeanCoresInWave"],
        postgresMeanCores=a["postgresMeanCoresInWave"], eventLoopMaxMs=a["eventLoopMaxMsInWave"]))
with (results / "arms.csv").open("w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(flat[0]), lineterminator="\n")
    w.writeheader()
    w.writerows(flat)
for r in flat:
    print(json.dumps(r))
