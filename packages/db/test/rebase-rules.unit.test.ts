import { anyService, ruleBaseSchema } from "@nsgfw/model";
import { placementOverlap, resolveCoverage } from "@nsgfw/engine";
import { describe, expect, it } from "vitest";
import { ruleSchema, type Rule } from "@nsgfw/model";
import {
  rebaseRules,
  disputedPositions,
  interactingPositions,
} from "../src/rebase-rules.js";
import { replayRules, type Operation } from "../src/rule-operations.js";

function positionConflicts(
  ours: Rule[],
  merged: Rule[],
  placed: Set<string>,
  overlaps: (a: string, b: string) => unknown,
  concurrent?: Parameters<typeof disputedPositions>[3],
) {
  return interactingPositions(
    disputedPositions(ours, merged, placed, concurrent),
    merged,
    placed,
    overlaps,
  ).map(({ position: { id, peer, ours: above } }) => ({ id, peer, above }));
}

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

it("checks a competing move of the same Rule even when our anchor masks the head order", () => {
  const a = make("a"),
    b = make("b"),
    c = make("c", "deny"),
    base = [a, b, c],
    head = [b, c, a];
  const plan = rebaseRules(base, head, [op("move", a, b.id, c.id)]);
  expect(plan.rules).toEqual([b, a, c]);
  expect(
    positionConflicts(plan.ours, plan.rules, plan.placed, () => true, {
      base,
      head,
      moved: new Set(["a"]),
    }),
  ).toEqual([{ id: "a", peer: "c", above: true }]);
});

it("checks opposite-action intersections on the same NSG and direction with VNet bindings", () => {
  const zone = (id: string) => ({
    id,
    name: id,
    environmentId: "env",
    vnetId: "vnet-" + id,
    subnetId: "subnet-" + id,
    managedNsgId: "nsg-" + id,
    prefixes: ["10.0.0.0/24"],
    settings: {
      egressPosture: "strict",
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  });
  const left = {
    ...make("r"),
    source: ["left"],
    destination: ["outside"],
    service: [anyService.id],
  };
  const right = {
    ...left,
    id: "s",
    source: ["right"],
    action: "deny" as const,
  };
  const makeBase = (binding: string) =>
    ruleBaseSchema.parse({
      zones: [zone("a"), zone("b")],
      addresses: [
        {
          id: "left",
          kind: "ip",
          name: "L",
          address: "10.0.0.10",
          vnetBinding: ["vnet-a"],
        },
        {
          id: "right",
          kind: "ip",
          name: "R",
          address: "10.0.0.10",
          vnetBinding: [binding],
        },
        { id: "outside", kind: "ip", name: "External", address: "192.0.2.2" },
      ],
      services: [],
      serviceGroups: [],
      rules: [left, right],
    });
  const inventory = {
    applicationGatewayV2SubnetIds: [],
    outsideZonePrefixes: [],
  };
  for (const binding of ["vnet-a", "vnet-b"]) {
    const base = makeBase(binding);
    const overlaps = placementOverlap(
      base,
      inventory,
      resolveCoverage(base, inventory).zonePrefixes,
    );
    expect(
      positionConflicts([left, right], [right, left], new Set(["r"]), overlaps),
    ).toHaveLength(binding === "vnet-a" ? 1 : 0);
  }
});

it("uses the published Folder run to anchor placed Rules", () => {
  const a = make("a");
  const b = make("b");
  const after = make("after");
  const inside = make("inside");
  const outside = make("outside");
  const folder = { id: "1", name: "Network", position: 0 };
  const operations = [
    op("create", inside, "a", "b"),
    op("create", outside, "inside", "b"),
  ];
  const ours = {
    folders: [folder],
    membership: { a: "1", b: "1", inside: "1" },
  };
  const head = {
    folders: [{ ...folder, position: 1 }],
    membership: { a: "1", b: "1" },
  };
  const result = rebaseRules([a, b, after], [after, a, b], operations, {
    ours,
    head,
  });
  expect(result.rules).toEqual([after, a, inside, b, outside]);
  expect(replayRules([after, a, b], result.normalized)).toEqual(result.rules);
  expect(result.normalized.map((row) => row.placement_folder_id)).toEqual([
    "1",
    "",
  ]);

  const removed = rebaseRules([a, b, after], [a, b, after], operations, {
    ours,
    head: { folders: [], membership: {} },
  });
  expect(removed.rules).toEqual([a, inside, outside, b, after]);
  expect(removed.normalized.map((row) => row.placement_folder_id)).toEqual([
    "",
    "",
  ]);
});

it("carries an independently added member when rebasing a Folder move", () => {
  const a = make("a");
  const b = make("b");
  const extra = make("extra");
  const other = make("other");
  const folder = { id: "1", name: "Network", position: 0 };
  const head = [a, b, extra, other];
  const result = rebaseRules(
    [a, b, other],
    head,
    [op("move", a, "other"), op("move", b, "a")],
    {
      head: { folders: [folder], membership: { a: "1", b: "1", extra: "1" } },
      ours: {
        folders: [{ ...folder, position: 1 }],
        membership: { a: "1", b: "1" },
      },
      localMoves: new Set(["1"]),
    },
  );
  expect(result.rules).toEqual([other, a, b, extra]);
  expect(replayRules(head, result.normalized)).toEqual(result.rules);
  expect(result.normalized.at(-1)).toMatchObject({
    value: { id: "extra" },
    placement_folder_id: "1",
  });
});

it("leaves a member behind that the draft took out of the Folder it moves", () => {
  const other = make("other");
  const a = make("a");
  const taken = make("taken");
  const extra = make("extra");
  const folder = { id: "1", name: "Network", position: 1 };
  const membership = { a: "1", taken: "1" };
  const head = [other, a, taken, extra];
  const result = rebaseRules(
    [other, a, taken],
    head,
    [op("move", a, null, "other")],
    {
      base: { folders: [folder], membership },
      head: { folders: [folder], membership: { ...membership, extra: "1" } },
      ours: {
        folders: [{ ...folder, position: 0 }],
        membership: { a: "1" },
      },
      localMoves: new Set(["1"]),
    },
  );
  expect(result.rules).toEqual([a, extra, other, taken]);
  expect(replayRules(head, result.normalized)).toEqual(result.rules);
  expect(result.normalized.map((row) => row.value.id)).toEqual(["a", "extra"]);
});

it.each(["moved", "moved away", "deleted"] as const)(
  "anchors a membership-only placement when the nearest Folder neighbor is %s",
  (change) => {
    const a = make("a");
    const neighbor = make("neighbor");
    const member = make("member");
    const other = make("other");
    const folder = { id: "1", name: "Network", position: 0 };
    const base = [a, neighbor, member, other];
    const head =
      change === "moved"
        ? [member, other, a, neighbor]
        : change === "moved away"
          ? [neighbor, member, other, a]
          : [member, other, a];
    const result = rebaseRules(base, head, [], {
      ours: {
        folders: [folder],
        membership: { a: "1", neighbor: "1", member: "1" },
      },
      head: {
        folders: [{ ...folder, position: change === "moved away" ? 3 : 2 }],
        membership: change === "moved" ? { a: "1", neighbor: "1" } : { a: "1" },
      },
      memberPlacements: new Map([["member", op("move", member, null)]]),
    });
    expect(result.ours).toEqual(base);
    expect(result.rules).toEqual(
      change === "moved"
        ? [other, a, neighbor, member]
        : change === "moved away"
          ? [neighbor, other, a, member]
          : [other, a, member],
    );
    expect(replayRules(head, result.normalized)).toEqual(result.rules);
  },
);

it.each([
  {
    name: "the end of its Folder",
    order: ["p", "a", "IN", "OUT", "x"],
    position: 1,
    members: ["a"],
  },
  {
    name: "a Folder that was empty",
    order: ["p", "IN", "OUT", "x"],
    position: 1,
    members: [],
  },
  {
    name: "the start of the next Folder",
    order: ["p", "OUT", "IN", "a", "x"],
    position: 1,
    members: ["a"],
  },
])(
  "keeps the order of an outside placement at $name",
  ({ order, position, members }) => {
    const placed = ["IN", "OUT"];
    const base = order
      .filter((id) => !placed.includes(id))
      .map((id) => make(id));
    const operations = order.flatMap((id, index) =>
      placed.includes(id)
        ? [op("create", make(id), order[index - 1], order[index + 1])]
        : [],
    );
    const folder = { id: "1", name: "Network", position };
    const membership = Object.fromEntries(members.map((id) => [id, "1"]));
    const result = rebaseRules(base, base, operations, {
      head: { folders: [folder], membership },
      ours: {
        folders: [
          {
            ...folder,
            position: order.findIndex(
              (id) => id === "IN" || members.includes(id),
            ),
          },
        ],
        membership: { ...membership, IN: "1" },
      },
    });
    expect(result.rules.map((rule) => rule.id)).toEqual(order);
    expect(replayRules(base, result.normalized)).toEqual(result.rules);
  },
);

it("keeps an outside placement between the former members of a removed Folder", () => {
  const base = [make("a"), make("b"), make("x")];
  const result = rebaseRules(
    base,
    base,
    [op("create", make("OUT"), "a", "b")],
    {
      head: { folders: [], membership: { a: "1", b: "1" } },
      ours: { folders: [], membership: {} },
    },
  );
  expect(result.rules.map((rule) => rule.id)).toEqual(["a", "OUT", "b", "x"]);
});

it.each(["removed", "created"])(
  "keeps a new Rule at the top of a Folder below one that the draft %s",
  (change) => {
    const [r0, r1, r2, x] = ["r0", "r1", "r2", "x"].map((id) => make(id));
    const top = make("n1");
    if (!r0 || !r1 || !r2 || !x) throw new Error("Missing Rule");
    const other = { id: "0", name: "Other", position: 0 };
    const kept = { id: "1", name: "Kept" };
    const removed = change === "removed";
    const base = [r0, r1, r2, x];
    const headFolders = [
      ...(removed ? [other] : []),
      { ...kept, position: removed ? 3 : 2 },
    ];
    const result = rebaseRules(base, base, [op("create", top, "r1", "r2")], {
      head: {
        // The caller drops Folders the draft removed and adds those it created.
        folders: removed ? headFolders.slice(1) : [other, ...headFolders],
        membership: { r2: "1", ...(removed && { r0: "0" }) },
      },
      headFolders,
      ours: {
        folders: [
          ...(removed ? [] : [other]),
          { ...kept, position: removed ? 2 : 3 },
        ],
        membership: { n1: "1", r2: "1" },
      },
      localMoves: new Set(removed ? [] : ["0"]),
    });
    expect(result.rules.map((rule) => rule.id)).toEqual([
      "r0",
      "r1",
      "n1",
      "r2",
      "x",
    ]);
  },
);
