// Rule workspace rows are JSON values. A draft can mix published and mutable
// rows, so check the entire selection before retaining its UTF-8 encoding.
function frozenJson(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== "object" ||
    (Object.isFrozen(value) && Object.values(value).every(frozenJson))
  );
}

function encodedSelection() {
  type Selection = { rows: readonly unknown[]; bytes: Buffer };
  let previous = new WeakMap<object, Selection>();
  return (rows: unknown): Buffer | undefined => {
    if (!Array.isArray(rows)) return;
    const first: unknown = rows[0];
    if (!first || typeof first !== "object" || !Object.isFrozen(first)) return;
    const hit = previous.get(first);
    if (
      hit &&
      rows.length === hit.rows.length &&
      rows.every((row, i) => row === hit.rows[i])
    )
      return hit.bytes;
    if (!rows.every(frozenJson)) return;
    const bytes = Buffer.from(JSON.stringify(rows));
    // Keep only the most recent projection. Its first row bounds its lifetime.
    previous = new WeakMap([
      [first, { rows: [...(rows as readonly unknown[])], bytes }],
    ]);
    return bytes;
  };
}

export function ruleWorkspaceEncoder() {
  const zones = encodedSelection();
  const objects = encodedSelection();
  return (body: Record<string, unknown>): Buffer | undefined => {
    const zoneBytes = zones(body.zones);
    const objectBytes = objects(body.objects);
    if (!zoneBytes && !objectBytes) return;
    const parts: Buffer[] = [];
    for (const [key, value] of Object.entries(body)) {
      const prefix = (parts.length ? "," : "{") + JSON.stringify(key) + ":";
      const cached =
        key === "zones"
          ? zoneBytes
          : key === "objects"
            ? objectBytes
            : undefined;
      if (cached) parts.push(Buffer.from(prefix), cached);
      else {
        // JSON.stringify(undefined) omits an optional object property.
        const json = JSON.stringify(value) as string | undefined;
        if (json !== undefined) parts.push(Buffer.from(prefix + json));
      }
    }
    parts.push(Buffer.from("}"));
    return Buffer.concat(parts);
  };
}
