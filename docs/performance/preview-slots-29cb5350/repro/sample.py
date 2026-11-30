"""Sample the API process and the PostgreSQL cluster every 250 ms.

Usage: sample.py API_SCRIPT POSTMASTER_PID_FILE OUT. Records resident set size
in KiB and cumulative CPU seconds. Stops when the API process has exited."""
import json, subprocess, sys, time
script, pidfile, out = sys.argv[1:]

def seconds(text):
    total = 0.0
    for part in text.split(":"):
        total = total * 60 + float(part)
    return total

seen = False
started = time.time()
with open(out, "x") as f:
    while True:
        rows = subprocess.run(["ps", "-ax", "-o", "pid=,ppid=,rss=,time=,command="], capture_output=True, text=True).stdout.splitlines()
        try:
            postmaster = int(open(pidfile).read().split()[0])
        except (OSError, ValueError, IndexError):
            postmaster = None
        api = []
        pgCpu = pgRss = 0.0
        for row in rows:
            pid, ppid, rss, cpu, command = row.split(None, 4)
            pid, ppid = int(pid), int(ppid)
            if script in command and command.split()[0].endswith("node"):
                api.append(dict(pid=pid, rssKiB=int(rss), cpuSeconds=seconds(cpu)))
            if postmaster and (pid == postmaster or ppid == postmaster):
                pgCpu += seconds(cpu)
                pgRss += int(rss)
        if api:
            seen = True
        elif seen or time.time() - started > 300:
            break
        print(json.dumps(dict(wall=time.time() * 1000, api=api, pgCpuSeconds=round(pgCpu, 2), pgRssKiB=int(pgRss))), file=f, flush=True)
        time.sleep(0.25)
