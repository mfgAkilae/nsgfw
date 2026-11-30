"""Prepare the public sample table and the sanitized diagnostic record from one pair of waves."""
import csv
import gzip
import json
import math
import sys
from pathlib import Path

root, out = map(Path, sys.argv[1:])
out.mkdir(parents=True, exist_ok=True)
raw = []
rows = []
report = {}

def load(file):
    return [json.loads(line) for line in (root/file).read_text().splitlines() if line.startswith("{")]

def quantiles(values):
    values = sorted(values)
    return {k: round(values[math.ceil(q*len(values))-1], 3) for k,q in (("p50",.5),("p95",.95),("max",1))}

for size in (200,201):
    name = str(size)
    client = load(f"{name}-{name}-client.log")
    samples = [r for r in client if "wallReady" in r]
    wave = next(r for r in client if "passed" in r)
    usage = next(r for r in client if r.get("phase") == "api process")
    wk = load(name+"-worker.jsonl")
    claims = [r for r in wk if r["type"]=="claim"]
    jobs = [r for r in wk if r["type"]=="job"]
    c = {r["id"]: r for r in claims}
    j = {r["id"]: r for r in jobs}
    details = {r["setId"]:r for r in load(f"{name}-{name}-details.jsonl")}
    oracle = {r["id"]:r for r in load(f"{name}-{name}-oracle.jsonl")}
    assert len(samples)==len(claims)==len(jobs)==len(c)==len(j)==len(details)==len(oracle)==20
    assert {r["setId"] for r in samples}==set(c)==set(j)==set(details)==set(oracle)
    assert len({r["id"] for r in samples})==20
    for sample in samples:
        sid=sample["setId"]
        job, detail = j[sid],details[sid]
        assert detail["id"]==sample["id"] and detail["artifactSha256"]==oracle[sid]["digest"]
        assert oracle[sid]["revision"]==detail["revision"]==job["revision"]==1
        assert detail["updateNsg"]==detail["nsGs"]==size and sample.get("error") is None
        assert job["written"] is True and job["pinnedHit"]==job["deployedHit"]
        rows.append(dict(size=size,editor=sample["id"],setId=sid,revision=1,
            diffNsgs=detail["nsGs"],updateNsg=detail["updateNsg"],writes=detail["writes"],steps=detail["steps"],
            computingPolls=sample["pending"],ready=1,timeout=0,
            editToReadyMs=round(sample["ms"],3),putMs=round(sample["editMs"],3),
            editToClaimMs=c[sid]["wall"]-sample["wallStart"],
            putResponseToWorkerMs=round(job["startWall"]-sample["wallStart"]-sample["editMs"],3),
            claimToWorkerMs=job["startWall"]-c[sid]["wall"],
            coldWarm="warm" if job["pinnedHit"] else "cold",threadId=job["threadId"],
            serviceMs=round(job["serviceMs"],3),loadMs=round(job["loadMs"],3),
            jobRssMiB=round(job["rss"]/1024**2,3),
            artifactSha256=detail["artifactSha256"],summarySha256=detail["summarySha256"],planSha256=detail["planSha256"]))
    arm = [r for r in rows if r["size"]==size]
    headroom=load(name+"-headroom.jsonl")
    report[name]=dict(sampleCount=20,nearestRankP95=19,targetMs=2000 if size==200 else 60000,
        passed=wave["passed"],withinTarget=sum(r["editToReadyMs"]<=(2000 if size==200 else 60000) for r in arm),
        ready=len(arm),editorsSawComputing=sum(r["computingPolls"]>0 for r in arm),
        totalComputingPolls=sum(r["computingPolls"] for r in arm),errors=wave["errors"],timeouts=wave["timeouts"],
        fullOracleMatches=len(oracle),workerStarts=sum(r["type"]=="start" for r in wk),claims=len(claims),
        releases=sum(r["type"]=="release" for r in wk),postgresStatementTimeouts=sum("canceling statement due to statement timeout" in l for l in (root/(name+"-pg.log")).read_text().splitlines()),
        apiPeakKiB=usage["maxRSS"],minimumFreeBytes=min(r["free"] for r in headroom),
        minimumMemoryFreePercent=min(r["memoryFreePercent"] for r in headroom),
        **{k:quantiles([r[k] for r in arm]) for k in ("editToReadyMs","putMs","editToClaimMs","putResponseToWorkerMs","claimToWorkerMs")},
        byWorkerCache={kind:{"count":len(group),"serviceMs":quantiles([r["serviceMs"] for r in group]),"loadMs":quantiles([r["loadMs"] for r in group])}
                       for kind in ("cold","warm") if (group:=[r for r in arm if r["coldWarm"]==kind])})
    assert round(wave["p95"],3)==report[name]["editToReadyMs"]["p95"]
    seed=[r for r in load(name+"-seed.jsonl") if "phase" in r]
    for source, records in [("seed",seed),("client",samples+[wave,usage]),("worker",wk),("oracle",list(oracle.values())),("headroom",headroom)]:
        raw.extend({"arm":size,"source":source,"data":r} for r in records)
    for source in ("details","oracle"):
        raw.extend({"scope":"probe","arm":size,"source":source,"data":r} for r in load(f"probe-{size}-{source}.jsonl"))
    with (out/(name+"-persisted.ndjson.gz")).open("wb") as f:
        f.write((root/(name+"-persisted.ndjson.gz")).read_bytes())
with (out/"samples.csv").open("w",newline="") as f:
    w=csv.DictWriter(f,fieldnames=list(rows[0]),lineterminator="\n")
    w.writeheader(); w.writerows(rows)
(out/"summary.json").write_text(json.dumps(report,indent=2)+"\n")
with (out/"observations.ndjson.gz").open("wb") as f:
    with gzip.GzipFile(fileobj=f,mode="wb",mtime=0,filename="") as z:
        for r in raw: z.write((json.dumps(r,separators=(",",":"))+"\n").encode())
ui=next(r for r in load("ui-client.log") if r.get("phase")=="chromium")
(out/"chromium.json").write_text(json.dumps(ui,indent=2)+"\n")
