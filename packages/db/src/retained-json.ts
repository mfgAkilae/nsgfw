export function withinJsonBudget(
  value: unknown,
  budget: { remaining: number },
): boolean {
  budget.remaining -= 32 + (typeof value === "string" ? value.length * 2 : 0);
  if (budget.remaining < 0) return false;
  if (value === null || typeof value !== "object") return true;
  for (const child of Object.values(value))
    if (!withinJsonBudget(child, budget)) return false;
  return true;
}

export function freezeJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}
