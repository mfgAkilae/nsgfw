// Instrument the isolated PostgreSQL server without changing the REST client.
export async function statementTimes(db) {
  const rows = await db
    .selectFrom("public.pg_stat_statements")
    .select([
      "queryid",
      "query",
      "total_exec_time",
      "calls",
      "rows",
      "temp_blks_read",
      "temp_blks_written",
    ])
    .execute();
  return new Map(rows.map((row) => [row.queryid, row]));
}

export function topStatements(before, after) {
  const counters = ["calls", "rows", "temp_blks_read", "temp_blks_written"];
  return Array.from(after.values(), (row) => {
    const prior = before.get(row.queryid);
    return {
      query: row.query.trim().replace(/\s+/g, " ").slice(0, 220),
      ...Object.fromEntries(
        counters.map((key) => [
          key,
          Number(row[key]) - Number(prior?.[key] ?? 0),
        ]),
      ),
      ms: Number(
        (row.total_exec_time - (prior?.total_exec_time ?? 0)).toFixed(3),
      ),
    };
  })
    .filter((row) => row.calls > 0)
    .sort((a, b) => b.ms - a.ms);
}
