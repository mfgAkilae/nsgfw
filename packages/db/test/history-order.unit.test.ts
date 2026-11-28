import { expect, it } from "vitest";
import type { Rule } from "@nsgfw/model";
import { HistoryConflict, historyRules } from "../src/history-operations.js";
import { replayRules } from "../src/rule-operations.js";

const rule = (id: string): Rule => ({
  id,
  name: id,
  source: ["zone"],
  destination: ["zone"],
  service: ["https"],
  action: "allow",
  enabled: true,
  owner: { kind: "group", id: "net" },
  ticketReference: "",
  comment: "",
});

// Enumerate the possible outcomes independently of the placement algorithm.
// Include a later-created Rule so crossings that would move it are conflicts.
function orders(ids: string[]): string[][] {
  return ids.length === 0
    ? [[]]
    : ids.flatMap((id) =>
        orders(ids.filter((other) => other !== id)).map((rest) => [
          id,
          ...rest,
        ]),
      );
}
it("inverts just the pairs crossed by a move, or reports incompatible placements", () => {
  const parent = ["a", "b", "c"];
  const candidates = orders([...parent, "later"]);
  for (const moved of parent) {
    for (const at of [0, 1, 2]) {
      const published = parent.filter((id) => id !== moved);
      published.splice(at, 0, moved);
      for (const head of candidates) {
        const valid = candidates.find((order) =>
          order.every((id, i) =>
            order.slice(i + 1).every((other) => {
              const inParent = parent.includes(id) && parent.includes(other);
              const before = parent.indexOf(id) < parent.indexOf(other);
              const after = published.indexOf(id) < published.indexOf(other);
              return inParent && before !== after
                ? before
                : head.indexOf(id) < head.indexOf(other);
            }),
          ),
        );
        const inverse = () =>
          historyRules(head.map(rule), parent.map(rule), {
            values: published.map(rule),
            touched: new Set([moved]),
            placements: new Set([moved]),
          });
        if (valid)
          expect(
            replayRules(head.map(rule), inverse()).map((r) => r.id),
          ).toEqual(valid);
        else expect(inverse).toThrow(HistoryConflict);
      }
    }
  }
});
