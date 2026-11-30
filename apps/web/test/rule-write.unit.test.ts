import { afterEach, expect, it, vi } from "vitest";
import { anyAddress, anyService, type Rule, type RuleHit } from "@nsgfw/model";
import {
  mergeWrittenRules,
  writtenWorkspace,
  type RuleWorkspace,
  type WrittenRules,
} from "../src/rule-api.js";

function rule(id: string): Rule {
  return {
    id,
    name: id,
    action: "allow",
    enabled: true,
    source: [anyAddress.id],
    destination: [anyAddress.id],
    service: [anyService.id],
    owner: { kind: "user", id: "editor" },
    comment: "",
    ticketReference: "",
  };
}
const hit: RuleHit = {
  count: 3,
  oldest: "2026-11-01T00:00:00Z",
  newest: "2026-11-29T00:00:00Z",
  checkedAt: "2026-11-30T00:00:00Z",
};
const base: RuleWorkspace = {
  folders: [],
  ruleFolders: {},
  closedFolders: [],
  folderPlacementNotices: ["a"],
  rules: [rule("a"), rule("c")],
  ruleHits: { a: hit, c: null },
  ruleNumbers: { a: 1, c: 2 },
  totalRules: 2,
  scoped: false,
  throughChangeSet: [],
  zoneNames: [],
  objects: [],
  zones: [],
  serviceTags: [],
  addresses: [],
  services: [],
  token: "before",
  authorId: "editor",
  changeSet: null,
};
const written: WrittenRules = {
  rules: [rule("b")],
  ruleNumbers: { b: 2 },
  ruleFolders: {},
  folders: [],
  totalRules: 3,
  token: "after",
  authorId: "editor",
  changeSet: {
    id: "set",
    revision: 1,
    baseVersion: 0,
    changedRuleIds: ["b"],
    changedObjectIds: [],
  },
};
afterEach(() => {
  vi.unstubAllGlobals();
});

it("inserts a created Rule at its number and shifts the rows after it", () => {
  const merged = mergeWrittenRules(base, written);
  expect(merged?.rules.map((r) => r.id)).toEqual(["a", "b", "c"]);
  expect(merged?.ruleNumbers).toEqual({ a: 1, b: 2, c: 3 });
  expect(merged?.ruleHits).toEqual({ a: hit, b: null, c: null });
  expect(merged).not.toHaveProperty("folderPlacementNotices");
  expect(merged).toMatchObject({ token: "after", totalRules: 3 });
});

it("does not merge rows that do not fit the workspace", () => {
  expect(mergeWrittenRules({ ...base, scoped: true }, written)).toBeUndefined();
  expect(mergeWrittenRules(base, { ...written, totalRules: 4 })).toBe(
    undefined,
  );
  expect(
    mergeWrittenRules(base, { ...written, ruleNumbers: { b: 5 } }),
  ).toBeUndefined();
});

it("reads the workspace again when written rows do not fit, and uses a full answer as is", async () => {
  const fresh = { ...base, token: "fresh" };
  const read = vi.fn(() => Promise.resolve(Response.json(fresh)));
  vi.stubGlobal("fetch", read);
  const minimal = (body: object) =>
    Response.json(body, {
      headers: { "Preference-Applied": "return=minimal" },
    });
  await expect(
    writtenWorkspace(minimal({ ...written, totalRules: 9 }), base),
  ).resolves.toEqual(fresh);
  expect(read).toHaveBeenCalledWith("/api/rule-base", { cache: "no-store" });
  await expect(
    writtenWorkspace(Response.json({ ...base, token: "full" }), base),
  ).resolves.toMatchObject({ token: "full" });
  await expect(writtenWorkspace(minimal(written), base)).resolves.toMatchObject(
    { token: "after", totalRules: 3 },
  );
  expect(read).toHaveBeenCalledOnce();
});
