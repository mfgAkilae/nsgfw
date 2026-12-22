import { expect, it } from "vitest";
import type { Rule } from "@nsgfw/model";
import { HistoryConflict, historyRules } from "../src/history-operations.js";
import { placeInFolders } from "../src/history-drafts.js";
import {
  materializeFolders,
  type Folder,
  type FolderLayout,
} from "../src/folder-layout.js";
import { rebaseRules, type AuthoredOperation } from "../src/rebase-rules.js";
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

const moves = (operations: ReturnType<typeof historyRules>) =>
  operations.filter((op) => op.verb === "move").map((op) => op.value.id);

it("restores an order by moving the Rule that left it, not the Rules it passed", () => {
  const target = ["h1", "h2", "own", "last"].map(rule);
  const latest = ["own", "h1", "h2", "last"].map(rule);
  expect(moves(historyRules(latest, target))).toEqual(["own"]);
  expect(moves(historyRules(target, latest))).toEqual(["own"]);
});

it("keeps a Rule the person cannot read in place even when more Rules move", () => {
  const latest = ["hidden", "a", "b"].map(rule);
  const target = ["a", "b", "hidden"].map(rule);
  expect(moves(historyRules(latest, target))).toEqual(["hidden"]);
  expect(
    moves(
      historyRules(latest, target, undefined, (rule) => rule.id !== "hidden"),
    ),
  ).toEqual(["a", "b"]);
});

/** The longest sequence of Rules that both orders hold. */
function longestCommon(left: string[], right: string[]): number {
  let row = right.map(() => 0);
  for (const id of left) {
    const next: number[] = [];
    for (const [j, other] of right.entries())
      next.push(
        id === other
          ? (row[j - 1] ?? 0) + 1
          : Math.max(row[j] ?? 0, next[j - 1] ?? 0),
      );
    row = next;
  }
  return row.at(-1) ?? 0;
}

interface Version {
  rules: Rule[];
  layout: FolderLayout;
}

function randomVersions() {
  let state = 20261222;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  function version(): Version {
    const pool = [...ids];
    const rules: Rule[] = [];
    while (pool.length) {
      const [id] = pool.splice(random(pool.length), 1);
      if (id && random(5))
        rules.push({ ...rule(id), comment: random(6) ? "" : "edited" });
    }
    const free = ["1", "2", "3", "4"];
    const layout: FolderLayout = { folders: [], membership: {} };
    let row = 0;
    const header = () => {
      const [id] = free.splice(random(free.length), 1);
      if (!id) return;
      const folder: Folder = {
        id,
        name: id + (random(3) ? "" : "'"),
        position: row++,
      };
      layout.folders.push(folder);
      return id;
    };
    for (let i = 0; i < rules.length;) {
      if (!random(5)) header();
      const folder = random(3) ? undefined : header();
      const end = folder ? i + 1 + random(3) : i + 1;
      for (const { id } of rules.slice(i, end)) {
        if (folder) layout.membership[id] = folder;
        row++;
      }
      i = end;
    }
    if (!random(3)) header();
    return { rules, layout };
  }
  return { ids, random, version };
}

const sameFolder = (latest: Version, target: Version) => (rule: Rule) =>
  latest.layout.membership[rule.id] === target.layout.membership[rule.id];

it("restores exactly the target order and Folders for random Versions", () => {
  const { ids, random, version } = randomVersions();
  for (let run = 0; run < 4_000; run++) {
    const latest = version();
    const target = version();
    // Every fourth person reads everything.
    const hidden = new Set(ids.filter(() => run % 4 && !random(3)));
    const readable = (rule: Rule) => !hidden.has(rule.id);
    const keepsFolder = sameFolder(latest, target);
    const plan = () =>
      historyRules(
        latest.rules,
        target.rules,
        undefined,
        readable,
        keepsFolder,
      );
    const operations = plan();
    expect(operations).toEqual(plan());
    const edits = placeInFolders(latest, operations, target.layout);
    const restored = replayRules(latest.rules, operations);
    const layout =
      edits?.layout ??
      materializeFolders(
        latest,
        restored,
        operations.map((op, index) => ({ ...op, revision: index + 1 })),
      );
    const context = "run " + String(run);
    expect(restored, context).toEqual(target.rules);
    expect(layout, context).toEqual(target.layout);

    const order = (rules: Rule[], other: Rule[], only: Set<string>) =>
      rules
        .map((r) => r.id)
        .filter((id) => only.has(id) && other.some((r) => r.id === id));
    const kept = (only: Set<string>) => {
      const now = order(latest.rules, target.rules, only);
      const then = order(target.rules, latest.rules, only);
      return now.length - longestCommon(now, then);
    };
    expect(
      moves(operations).filter((id) => hidden.has(id)),
      context,
    ).toHaveLength(kept(hidden));
    if (!hidden.size) {
      const settled = new Set(
        latest.rules.filter(keepsFolder).map((rule) => rule.id),
      );
      expect(
        moves(operations).filter((id) => settled.has(id)),
        context,
      ).toHaveLength(kept(settled));
    }
    expect(moves(historyRules(latest.rules, target.rules))).toHaveLength(
      kept(new Set(ids)),
    );
  }
}, 30_000);

/** The Version after one Rule was dragged to a random row, in a Folder or not. */
function placeOne(
  { rules, layout }: Version,
  random: (limit: number) => number,
): Version {
  const rows: (Rule | Folder)[] = [...rules];
  for (const folder of layout.folders) rows.splice(folder.position, 0, folder);
  const dragged = rules[random(rules.length)];
  if (!dragged) return { rules, layout };
  rows.splice(rows.indexOf(dragged), 1);
  const membership = Object.fromEntries(
    Object.entries(layout.membership).filter(([id]) => id !== dragged.id),
  );
  const at = random(rows.length + 1);
  const folderAt = (row: Rule | Folder | undefined) =>
    row && ("position" in row ? row.id : membership[row.id]);
  const above = folderAt(rows[at - 1]);
  const below = rows[at];
  const inside = below && !("position" in below) && above === folderAt(below);
  if (above && (inside || random(2))) membership[dragged.id] = above;
  rows.splice(at, 0, dragged);
  return {
    rules: rows.filter((row) => !("position" in row)),
    layout: {
      folders: rows.flatMap((row, position) =>
        "position" in row ? [{ ...row, position }] : [],
      ),
      membership,
    },
  };
}

it("keeps a restored placement when an unrelated Commit rebases the draft", () => {
  const { random, version } = randomVersions();
  for (let run = 0; run < 4_000; run++) {
    const latest = version();
    const target = placeOne(latest, random);
    const operations = historyRules(
      latest.rules,
      target.rules,
      undefined,
      undefined,
      sameFolder(latest, target),
    );
    const edits = placeInFolders(latest, operations, target.layout)?.edits;
    const authored = (op: (typeof operations)[number]): AuthoredOperation => ({
      ...op,
      author_id: "author",
      author_tenant: "tenant",
    });
    const moved = new Set(moves(operations));
    const head = latest.rules.map((rule) => ({ ...rule, comment: "later" }));
    const rebased = rebaseRules(latest.rules, head, operations.map(authored), {
      base: latest.layout,
      head: latest.layout,
      ours: target.layout,
      localMoves: new Set(
        edits?.filter(({ verb }) => verb === "move").map(({ id }) => id),
      ),
      // A Rule that enters a Folder at its place needs no move.
      memberPlacements: new Map(
        latest.rules.flatMap((value) => {
          const folder = target.layout.membership[value.id];
          return folder &&
            !moved.has(value.id) &&
            latest.layout.membership[value.id] !== folder
            ? [
                [
                  value.id,
                  authored({
                    verb: "move",
                    value,
                    previous_id: null,
                    next_id: null,
                    placement_folder_id: folder,
                  }),
                ],
              ]
            : [];
        }),
      ),
    });
    const context = "run " + String(run);
    expect(
      rebased.rules.map(({ id }) => id),
      context,
    ).toEqual(target.rules.map(({ id }) => id));
    for (const { value, placement_folder_id } of rebased.normalized)
      expect(placement_folder_id, context).toBe(
        target.layout.membership[value.id] ?? "",
      );
  }
}, 30_000);
