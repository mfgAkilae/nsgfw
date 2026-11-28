import { describe, expect, it } from "vitest";
import { ruleSchema, type Rule } from "@nsgfw/model";
import { rebaseRules, positionConflicts } from "../src/rebase-rules.js";
import { replayRules, type Operation } from "../src/rule-operations.js";

const make = (id: string, action: "allow" | "deny" = "allow") =>
  ruleSchema.parse({
    id,
    name: id,
    enabled: true,
    action,
    source: ["any"],
    destination: ["any"],
    service: ["any"],
    owner: { kind: "user", id: "author" },
    comment: "",
    ticketReference: "",
  });
const op = (
  verb: Operation["verb"],
  value: Rule,
  previous_id: string | null = null,
  next_id: string | null = null,
) => ({
  verb,
  value,
  previous_id,
  next_id,
  author_id: "author",
  author_tenant: "tenant",
});

describe("rebasing Rule operations", () => {
  const a = make("a"),
    b = make("b", "deny"),
    c = make("c"),
    d = make("d", "deny");
  it("uses the nearest surviving predecessor and preserves a concurrently edited moved Rule", () => {
    const before = [a, b, c, d],
      head = [{ ...a, name: "A2" }, d, c];
    const planned = rebaseRules(before, head, [op("move", a, "b", "c")]);
    expect(planned.rules).toEqual([{ ...a, name: "A2" }, d, c]);
    expect(replayRules(head, planned.normalized)).toEqual(planned.rules);
  });
  it("retains a whole Rule edited locally after its deletion until the author resolves", () => {
    const planned = rebaseRules(
      [a, b, c],
      [a, c],
      [op("edit", { ...b, name: "B2" })],
    );
    expect(planned.rules).toEqual([a, { ...b, name: "B2" }, c]);
    expect(replayRules([a, c], planned.normalized)).toEqual(planned.rules);
  });
  it("replays multiple inserted or moved neighbours and only conflicts for a changed opposing order with intersecting traffic", () => {
    const before = [a, b, c, d],
      head = [d, a, b, c],
      newRule = make("new");
    const planned = rebaseRules(before, head, [
      op("move", b, "c", "d"),
      op("create", newRule, "b", "d"),
    ]);
    expect(planned.rules.map((r) => r.id)).toEqual(["d", "a", "c", "b", "new"]);
    expect(replayRules(head, planned.normalized)).toEqual(planned.rules);
    expect(
      positionConflicts(
        planned.ours,
        planned.rules,
        planned.placed,
        () => false,
      ),
    ).toEqual([]);
    expect(
      positionConflicts(
        planned.ours,
        planned.rules,
        planned.placed,
        () => true,
      ),
    ).toEqual([{ id: "new", peer: "d", above: true }]);
  });
});
