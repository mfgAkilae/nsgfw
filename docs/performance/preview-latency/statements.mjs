// Snapshot cumulative database execution time on the disposable server. The
// client subtracts snapshots around each wave, before reading any artifacts.
export async function statementTimes(db) {
  const rows = await db
    .selectFrom("public.pg_stat_statements")
    .select(["queryid", "query", "total_exec_time", "calls"])
    .execute();
  return new Map(rows.map((row) => [row.queryid, row]));
}
export function topStatements(before, after) {
  return Array.from(after.values(), (row) => ({
    query: row.query.replace(/\s+/g, " ").slice(0, 160),
    calls: Number(row.calls) - Number(before.get(row.queryid)?.calls ?? 0),
    ms: Math.round(
      row.total_exec_time - (before.get(row.queryid)?.total_exec_time ?? 0),
    ),
  }))
    .filter((row) => row.calls > 0)
    .sort((a, b) => b.ms - a.ms)
    .filter((row, rank) =>
      rank < 3 ||
      row.query.startsWith("with legacy as ( select * from legacy_version_translation") ||
      row.query.includes("pg_relation_filenode")
    );
}
