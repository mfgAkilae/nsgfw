"""Emit a Markdown report from the disposable database created by run.sh."""
import json
import subprocess
import sys


def sql(query):
    return subprocess.run(sys.argv[1:], input=query, text=True, check=True,
                          stdout=subprocess.PIPE).stdout.strip()


models = ('snapshot', 'delta', 'validity')
base = "('rule','position','object','folder','zone','settings')"


def reads(model):
    at = 'at_' + model
    diff = f"""
        SELECT kind,id,a.body AS old,b.body AS new FROM {at}(4) a
        FULL JOIN {at}(16) b USING(kind,id) WHERE a.body IS DISTINCT FROM b.body"""
    return {
        'Compare V4 and V16': diff,
        'Restore V4 onto V16 (inverse edits)': f"""
            SELECT kind,id,new AS current,old AS desired FROM ({diff}) d WHERE kind IN {base}""",
        'Revert V15 on V16 (before, after, current)': f"""
            WITH edited AS (
               SELECT kind,id,a.body AS old,b.body AS committed FROM {at}(14) a
               FULL JOIN {at}(15) b USING(kind,id)
               WHERE kind IN {base} AND a.body IS DISTINCT FROM b.body)
            SELECT e.*,c.body AS current FROM edited e LEFT JOIN {at}(16) c USING(kind,id)""",
        'Revert V15 using retained operations': f"""
            SELECT o.kind,o.id,o.author,a.body AS old,b.body AS committed,c.body AS current
            FROM commit_source s JOIN operation o ON o.cs=s.cs AND o.rev<=s.rev
            LEFT JOIN LATERAL (SELECT body FROM {at}(14) WHERE (kind,id)=(o.kind,o.id) LIMIT 1) a ON true
            LEFT JOIN LATERAL (SELECT body FROM {at}(15) WHERE (kind,id)=(o.kind,o.id) LIMIT 1) b ON true
            LEFT JOIN LATERAL (SELECT body FROM {at}(16) WHERE (kind,id)=(o.kind,o.id) LIMIT 1) c ON true
            WHERE s.v=15""",
        'Export V14 (serialize JSON)': f"""
            SELECT octet_length(json_build_object('format',1,'version',14,'engine',
                (SELECT engine FROM version WHERE v=14),'entities',
                json_agg(json_build_array(kind,id,body) ORDER BY kind,id))::text)
            FROM {at}(14) WHERE kind IN {base} OR kind='nsg'""",
        'Re-translation V16 (inputs and previous generated state)': f"""
            SELECT engine,kind,id,body FROM {at}(16) CROSS JOIN version WHERE v=16""",
        'NSG for Zone 81 at V9': f"""
            SELECT id,body FROM {at}(9) WHERE kind='nsg' AND id BETWEEN 321 AND 324""",
        'Rebase (touched keys at base and head)': f"""
            SELECT o.seq,o.kind,o.id,a.body AS base,b.body AS head FROM operation o
            LEFT JOIN LATERAL (SELECT body FROM {at}(14) WHERE (kind,id)=(o.kind,o.id) LIMIT 1) a ON true
            LEFT JOIN LATERAL (SELECT body FROM {at}(16) WHERE (kind,id)=(o.kind,o.id) LIMIT 1) b ON true
            WHERE cs=1 AND rev<=2""",
    }


def measure(query):
    explain = 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + query
    runs = [json.loads(sql(explain))[0] for _ in range(4)][1:]
    middle = sorted(runs, key=lambda r: r['Execution Time'])[1]
    plan = middle['Plan']
    return (middle['Execution Time'], plan['Actual Rows'],
            plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
            plan['Temp Read Blocks'] + plan['Temp Written Blocks'])


print('# Measured results\n')
print('PostgreSQL', sql('SHOW server_version').split()[0], 'with',
      sql('SHOW block_size'), 'byte blocks. Sizes include heap, TOAST and indexes.\n')
print('| Relation | Rows | Bytes |\n|---|---:|---:|')
for rel in (*models, 'version', 'observed', 'change_set', 'revision', 'operation', 'commit_source', 'preview', 'approval', 'pin'):
    size = (f"pg_total_relation_size('{rel}')" if rel != 'observed' else
            "(SELECT sum(pg_total_relation_size(relid)) FROM pg_partition_tree('observed') WHERE isleaf)")
    print('|', rel, '|', sql(f'SELECT count(*) FROM {rel}'), '|', sql('SELECT '+size), '|')

print('\n| History component | Snapshot rows | Delta rows | Validity rows |')
print('|---|---:|---:|---:|')
for title, predicate in [('Rule base and settings', f'kind IN {base}'),
                         ('Version inventory', "kind='inventory'"),
                         ('Generated and ASG state', "kind IN ('nsg','managed_asg','member')")]:
    counts = [sql(f'SELECT count(*) FROM {m} WHERE {predicate}') for m in models]
    print('|', title, '|', ' | '.join(counts), '|')

# Check complete logical states, including keys, multiplicities, tombstones and retained outputs.
# Sort fixed-width per-row digests so heap and planner order have no bearing.
for v in (1, 4, 6, 9, 10, 12, 14, 15, 16):
    signatures = [sql(f"""SELECT md5(string_agg(h,'' ORDER BY h)) FROM
        (SELECT md5(jsonb_build_array(kind,id,body)::text) AS h FROM at_{m}({v})) x""") for m in models]
    assert len(set(signatures)) == 1, (v, signatures)
for m in models:
    assert sql(f"SELECT count(*) FROM at_{m}(9) WHERE kind='member' AND id=9999") == '0'
    assert sql(f"SELECT count(*) FROM at_{m}(10) WHERE kind='member' AND id=9999") == '1'
    assert sql(f"SELECT count(*) FROM at_{m}(16) WHERE kind='rule'") == '10000'
assert sql("SELECT string_agg(reset::text,',' ORDER BY zone) FROM approval_check") == 'true,false'
assert sql("""SELECT count(*) FROM pin a JOIN pin b USING(cs,env,resource)
    WHERE a.rev=1 AND b.rev=2 AND a.facts<>b.facts""") == '1'
print('\nLogical state fingerprints agree at V1, V4, V6, V9, V10, V12, V14, V15 and V16.')
print('The pin changed. The Approval comparison reset Zone 1 and retained Zone 2.\n')
print('| Read | Layout | Median ms | Result rows | Shared blocks accessed | Temp blocks read + written |')
print('|---|---|---:|---:|---:|---:|')
for label in reads(models[0]):
    for m in models:
        query = reads(m)[label]
        print('|',label,'|',m,'|',' | '.join(map(str,measure(query))),'|',flush=True)
print('| Approval comparison | shared |',' | '.join(map(str,measure('SELECT * FROM approval_check'))),'|')
print('\nThe serialized V14 export occupied', sql(reads('validity')['Export V14 (serialize JSON)']), 'bytes.')
