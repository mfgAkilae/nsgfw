"""Join real set IDs across REST observations, worker traces and reference digests."""
import hashlib
import json
import math
from pathlib import Path
import re
import sys
from datetime import datetime

root = Path(sys.argv[1])
out = Path(sys.argv[2])
evidence = {"source": json.loads((root/"provenance.json").read_text()), "arms": {}}

def records(file):
    result = []
    for line in file.read_text(encoding="utf8").splitlines():
        start = line.find("{")
        if start >= 0:
            try:
                result.append(json.loads(line[start:]))
            except ValueError:
                continue
    return result

def percentiles(values):
    values = sorted(values)
    return {k: values[math.ceil(q*len(values))-1] for k,q in [("p50", .5), ("p95", .95)]}

def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def utc(stamp):
    return datetime.fromisoformat(stamp[:19]+stamp[19:].rstrip("Z")[:7]+"+00:00")

def pg_bracket(file, window):
    blocks = re.split(r"(?m)^([0-9-]+T[0-9:]+Z)\n",file.read_text())[1:]
    rows = [(utc(t),dict(re.findall(r"^(usage_usec|nr_periods|nr_throttled|throttled_usec) (\d+)$",b,re.M)))
            for t,b in zip(blocks[::2], blocks[1::2])]
    start = max((s for s in rows if s[0]<=utc(window["starting samples"])), key=lambda s:s[0])
    end = min((s for s in rows if s[0]>=utc(window["database"])), key=lambda s:s[0])
    return {"fromUtc":start[0].isoformat(),"toUtc":end[0].isoformat(),
            **{k:int(end[1][k])-int(v) for k,v in start[1].items()}}

for arm in ("A", "B"):
    run, = (root/("arm-"+arm)).glob("full-*")
    client = records(run/"client.log")
    api = records(run/"api.log")
    refs = {r["set"]:r for r in records(run/"reference.log") if r.get("phase")=="reference"}
    traces = {r["set"]:r for r in api if r.get("phase")=="bench-worker" and r["wrote"]}
    samples = [r for r in client if "set" in r]
    assert len(samples)==len({r["set"] for r in samples})==20
    assert len(refs)==24 and traces.keys()<=refs.keys()
    for row in samples:
        assert row.get("error") is None
        row["putToReadyMs"]=row["ms"]-row["editMs"]
        assert row["id"]==refs[row["set"]]["id"]
    probes = [next(r for r in records(run/("follow"+str(i)+".log")) if "phase" in r and "set" in r)
              for i in range(4)]
    for row in [*samples, *probes]:
        ref=refs[row["set"]]
        trace=traces.get(row["set"])
        assert ref["persistedSha256"]==ref["referenceSha256"]
        assert ref["id"]==row["id"] and ref["revision"]==row["revision"]
        row.update({k:v for k,v in ref.items() if k.endswith("Sha256")})
        row["worker"]=None
        if trace:
            assert trace["revision"]==row["revision"]
            row["worker"]={k:v for k,v in trace.items() if k not in ("phase","set","revision")}
    assert all(not p["worker"] or p["worker"]["version"]==v for p,v in zip(probes,[1,2,2,2]))
    snapshots=records(run/"snapshots.ndjson")
    for snap in snapshots:
        lines=snap.pop("counters")
        assert lines[-5:-2]==["200000 100000","4294967296","0"]
        snap["apiRssKiB"]=int(lines[-1].split()[1])
        snap["apiPeakRssKiB"]=int(lines[-2].split()[1])
        snap["eventsAndCpu"]={key:int(v) for key,v in (s.split() for s in lines[:-5])}
        assert snap["eventsAndCpu"]["oom_kill"]==snap["eventsAndCpu"]["max"]==0
    statements=next(r["top"] for r in client if r.get("phase")=="database")
    deployed=[r for r in statements if r["query"].startswith(("with observed as","with tuples as","select d.environment_id,d.resource_id,d.arm_state"))]
    seed=[r for r in records(run/"seed.log") if "phase" in r]
    window={}
    for line in (run/"client.log").read_text().splitlines():
        stamp, _, payload=line.partition(" ")
        if payload.startswith("{"):
            phase=json.loads(payload).get("phase")
            if phase in ("starting samples","database"):
                window[phase]=stamp
    assert len(window)==2
    timeouts={}
    errors=[]
    db_log=(run/"db.log").read_text().splitlines()
    for index,line in enumerate(db_log):
        stamp=line.split(" ",1)[0]
        if not window["starting samples"]<=stamp<=window["database"]:
            continue
        if "ERROR: " in line:
            errors.append({"utc":stamp,"message":line.split("ERROR: ",1)[1].strip()})
        if "STATEMENT: " in line and errors:
            sql=line.split("STATEMENT: ",1)[1].strip()
            if sql=="with legacy as (" and "select * from legacy_version_translation" in db_log[index+1]:
                sql="pinned translation (with legacy as ... select * from legacy_version_translation)"
            errors[-1]["sqlStart"]=sql
            if "statement timeout" in errors[-1]["message"]:
                timeouts[sql]=timeouts.get(sql,0)+1
    lifecycle=[r for r in statements if r["query"].startswith(("with due as (",
                    "update preview_request set claim=", "update preview_request set claim_until",
                    "with current_set as materialized","with legacy as ( select * from legacy_version_translation"))]
    room=(run/"headroom.log").read_text()
    minimum={key:min(map(int,re.findall(regex,room,re.M)))
             for key,regex in {"windowsFreePhysicalKiB":r"^(\d+)\s*$",
                 "vmAvailableKiB":r"VM_available_KiB=(\d+)","cFreeBytes":r"C_free=(\d+)",
                 "eFreeBytes":r"E_free=(\d+)"}.items()}
    caps = {}
    for state in run.glob("state-*.log"):
        line=state.read_text().strip()
        info,end=json.JSONDecoder().raw_decode(line)
        caps[state.stem[6:]]={"oomKilled":info["OOMKilled"], "exit":info["ExitCode"],"config":line[end:].strip()}
    assert not any(x["oomKilled"] for x in caps.values())
    e={
        "run":run.name,"headroom":json.loads((root/("gates-"+arm+".json")).read_text(encoding="utf-8-sig")),
        "preflight":(run/"preflight.log").read_text().splitlines(),"dockerState":caps,
        "seed":seed,"clientSummary":next(r for r in client if "passed" in r),
        "samples":samples,"sequentialProbes":probes,"apiSnapshots":snapshots,
        "waveUtc":window,"wholeRunMinHeadroom":minimum,
        "postgresSampleBracket":pg_bracket(next(run.glob("metrics-*-db.log")),window),
        "wavePostgresErrors":errors,"waveTimeoutsBySqlStart":timeouts,
        "claimAndPinnedStatements":lifecycle,
        "processExit":next(r for r in api if r.get("phase")=="api process"),
        "deployedStatements":deployed,
        "postgresFinal":(run/"final-db.log").read_text().splitlines(),
        "waveQuantilesMs":{metric:percentiles(r[metric] for r in samples)
                           for metric in ("ms","editMs","putToReadyMs")},
        "waveWorkerRecords":sum(1 for r in samples if r["worker"]),
        "workerQuantilesMs":{metric:percentiles(r["worker"][metric] for r in samples if r["worker"])
                             for metric in ("dueToClaimMs","elapsedMs","cpuMs")},
        "rawDigests":{p.name:sha(p) for p in sorted(run.glob("*.log"))},
        "harnessDigests":{p.name:sha(p) for p in sorted((run.parent/"harness/apps/server/bench").glob("*.mjs"))},
    }
    evidence["arms"][arm]=e
assert evidence["arms"]["A"]["harnessDigests"]==evidence["arms"]["B"]["harnessDigests"]
out.write_text(json.dumps(evidence, indent=2)+"\n", encoding="utf8", newline="\n")
