"""Read-only PostgreSQL session samples over a single observer connection."""
import subprocess

query = """
select json_build_object(
 'at', extract(epoch from clock_timestamp())*1000,
 'maxConnections', current_setting('max_connections')::int,
 'reserved', current_setting('superuser_reserved_connections')::int,
 'sessions', count(*),
 'active', count(*) filter (where state='active'),
 'lock', count(*) filter (where wait_event_type='Lock'),
 'io', count(*) filter (where wait_event_type='IO'),
 'idleInTransaction', count(*) filter (where state like 'idle in transaction%'))
from pg_stat_activity where backend_type='client backend' and pid<>pg_backend_pid();
""".replace("\n"," ")

def monitor(name,stop,output):
    with output.open("wb") as log:
        with subprocess.Popen(["docker","--context","desktop-linux","exec","-i",name,"psql",
              "-XqAt","-v","ON_ERROR_STOP=1","-U","postgres","-d","previewload"],stdin=subprocess.PIPE,stdout=log,stderr=log,text=True) as pg:
            while not stop.is_set():
                pg.stdin.write(query+"\n")
                pg.stdin.flush()
                stop.wait(.5)
            pg.stdin.close()
            if pg.wait(timeout=5):
                raise RuntimeError("PostgreSQL connection sampler failed")
