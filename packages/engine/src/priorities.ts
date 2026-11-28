import type { PackedRule, PreviousRule } from "./types.js";

// Sentinel priorities just outside the Rules band.
const lower = 119;
const upper = 4080;
const windowFill = 0.5;

// Patience sorting retains a longest ascending subsequence of stored priorities.
// For equal-length alternatives prefer the lowest ending priority.
function keepPriorities(
  rules: readonly PackedRule[],
  previous: readonly PreviousRule[],
) {
  const stored = new Map(previous.map((r) => [r.name, r.priority]));
  const kept = new Array<number>(rules.length + 2).fill(0);
  const tails: { priority: number; index: number }[] = [];
  const predecessor: number[] = [];
  const candidates: number[] = [];
  for (const [i, rule] of rules.entries()) {
    const priority = stored.get(rule.name);
    if (
      priority === undefined ||
      !Number.isInteger(priority) ||
      priority <= lower ||
      priority >= upper
    )
      continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((tails[mid]?.priority ?? upper) < priority) lo = mid + 1;
      else hi = mid;
    }
    predecessor[i] = tails[lo - 1]?.index ?? -1;
    candidates[i] = priority;
    tails[lo] = { priority, index: i };
  }
  for (let i = tails.at(-1)?.index ?? -1; i >= 0; i = predecessor[i] ?? -1)
    kept[i + 1] = candidates[i] ?? 0;
  kept[0] = lower;
  kept[kept.length - 1] = upper;
  return kept;
}

function fillGap(
  slots: number[],
  ids: readonly string[],
  left: number,
  right: number,
) {
  let lo = slots[left] ?? lower;
  let hi = slots[right] ?? upper;
  let first = left + 1;
  let last = right - 1;
  while (first <= last && ids[first] === ids[left]) slots[first++] = ++lo;
  while (first <= last && ids[last] === ids[right]) slots[last--] = --hi;

  spreadBlocks(slots, ids, first, last, lo, hi);
}

function spreadBlocks(
  slots: number[],
  ids: readonly string[],
  first: number,
  last: number,
  lo: number,
  hi: number,
) {
  const blocks: { start: number; size: number }[] = [];
  for (let i = first; i <= last;) {
    const start = i++;
    while (i <= last && ids[i] === ids[start]) i++;
    blocks.push({ start, size: i - start });
  }
  let available = lo + 1;
  for (const [j, { start, size }] of blocks.entries()) {
    const center = lo + ((j + 1) * (hi - lo)) / (blocks.length + 1);
    // Leave room for larger blocks on either side of their nominal centres.
    const begin = Math.min(
      hi - (last - start + 1),
      Math.max(available, Math.round(center - (size - 1) / 2)),
    );
    for (let k = 0; k < size; k++) slots[start + k] = begin + k;
    available = begin + size;
  }
}

// Examine the smallest doubled radius first, including pending rows between
// anchors inside the window. At the band edges the sentinels stay fixed.
function rebalance(
  slots: number[],
  ids: readonly string[],
  left: number,
  right: number,
) {
  const end = slots.length - 1;
  const lo = slots[left] ?? lower;
  const hi = slots[right] ?? upper;
  let first = Math.max(1, left);
  let last = Math.min(end - 1, right);
  const center = (lo + hi) / 2;
  for (let radius = Math.ceil((hi - lo) / 2); ; radius *= 2) {
    const low = Math.max(lower + 1, Math.floor(center - radius));
    const high = Math.min(upper - 1, Math.ceil(center + radius));
    while (first > 1 && (slots[first - 1] ?? 0) >= low) first--;
    for (let i = last + 1; i < end; i++) {
      const priority = slots[i] ?? 0;
      if (priority > high) break;
      if (priority || high === upper - 1) last = i;
    }
    const count = last - first + 1;
    if (
      count <= (high - low + 1) * windowFill ||
      (low === lower + 1 && high === upper - 1)
    ) {
      spreadBlocks(slots, ids, first, last, low - 1, high + 1);
      return last;
    }
  }
}

export function rankRules(
  rules: readonly PackedRule[],
  previous: readonly PreviousRule[],
) {
  if (rules.length > upper - lower - 1)
    throw new RangeError("Rules exceed the priority band");
  const slots = keepPriorities(rules, previous);
  const ids = ["", ...rules.map((r) => r.origin.ruleId), ""];
  for (let left = 0; left < slots.length - 1;) {
    let right = left + 1;
    while (slots[right] === 0) right++;
    if (right - left > (slots[right] ?? upper) - (slots[left] ?? lower)) {
      left = rebalance(slots, ids, left, right);
    } else {
      if (right > left + 1) fillGap(slots, ids, left, right);
      left = right;
    }
  }
  return rules.map((rule, i) => ({ ...rule, priority: slots[i + 1] ?? 0 }));
}
