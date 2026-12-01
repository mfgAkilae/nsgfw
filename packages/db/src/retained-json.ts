export function withinJsonBudget(
  value: unknown,
  budget: { remaining: number },
): boolean {
  budget.remaining -= 32 + (typeof value === "string" ? value.length * 2 : 0);
  if (budget.remaining < 0) return false;
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) {
    for (const child of value)
      if (!withinJsonBudget(child, budget)) return false;
    return true;
  }
  const object = value as Record<string, unknown>;
  // Charge every occurrence. The estimate does not depend on the engine
  // interning equal names across separately parsed objects.
  for (const name of Object.keys(object)) {
    budget.remaining -= name.length * 2;
    if (budget.remaining < 0 || !withinJsonBudget(object[name], budget))
      return false;
  }
  return true;
}

export function freezeJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

export function isFrozenJson(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  return Object.isFrozen(value) && Object.values(value).every(isFrozenJson);
}
