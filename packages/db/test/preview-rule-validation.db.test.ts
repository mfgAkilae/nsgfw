import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  rulesAgainstCatalog,
  type Rule,
} from "@nsgfw/model";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import { checkRecovery, migrate, openDatabase } from "../src/index.js";
import {
  createPreviewLoader,
  loadPreview,
  materializePreview,
  type PreviewSource,
} from "../src/draft-previews.js";
import {
  parsePreviewRules,
  previewRuleBase,
} from "../src/rule-base-validation.js";

if (!process.env.DATABASE_URL) throw Error("Missing test database");
const schema = "rule_validation_" + randomUUID().replaceAll("-", "");
const scoped = new URL(process.env.DATABASE_URL);
scoped.searchParams.set("options", "-c search_path=" + schema);
const root = openDatabase(process.env.DATABASE_URL, "migrate");
const db = openDatabase(scoped.href, "migrate");
const claim = { set_id: randomUUID(), revision: 1 };
const read = createPreviewLoader(db);
const added: Rule = {
  id: "insert",
  name: "Insert",
  enabled: true,
  action: "allow",
  source: [anyAddress.id],
  destination: ["host"],
  service: [anyService.id],
  owner: { kind: "group", id: "net" },
  comment: "",
  ticketReference: "",
};
let retained: PreviewSource, uncached: PreviewSource;
beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await migrate(db);
  await checkRecovery(db, recoveryProbe);
  await sql`insert into rule_base_value(kind,id,first_version,value) values
    ('address','host',0,'{"kind":"ip","id":"host","name":"Host","address":"192.0.2.1"}')`.execute(
    db,
  );
  for (const id of ["a", "b"]) {
    await sql`insert into rule_base_value(kind,id,first_version,value) values
      ('rule',${id},0,${JSON.stringify({ ...added, id })}::jsonb)`.execute(db);
  }
  await sql`insert into user_preferences(tenant_id,object_id) values ('tenant','editor')`.execute(
    db,
  );
  await sql`insert into change_set(id,tenant_id,owner_id,base_version,revision) values
      (${claim.set_id},'tenant','editor',0,1)`.execute(db);
  await db
    .insertInto("rule_operation")
    .values({
      ...claim,
      verb: "create",
      rule_id: added.id,
      value: JSON.stringify(added),
      author_id: "editor",
      author_tenant: "tenant",
      previous_id: "a",
      next_id: "b",
    })
    .execute();
  const cached = await read(claim),
    fresh = await loadPreview(db, claim);
  if (!cached || !fresh) throw Error("Missing Preview source");
  retained = cached;
  uncached = fresh;
});
afterAll(async () => {
  await db.destroy();
  await root.schema.dropSchema(schema).ifExists().cascade().execute();
  await root.destroy();
});

it("shares only unchanged normalized Rules for a single ordinary create or edit", () => {
  const [op] = retained.rules;
  if (!op) throw Error("Missing operation");
  for (const operation of [
    op,
    {
      ...op,
      verb: "edit" as const,
      value: { ...added, id: "b", action: "deny" as const },
    },
  ]) {
    const draft = materializePreview({ ...retained, rules: [operation] });
    const full = materializePreview({ ...uncached, rules: [operation] });
    expect(draft).toStrictEqual(full);
    expect(draft.candidate.rules[0]).toBe(draft.baseline.rules[0]);
    expect(Object.isFrozen(draft.candidate.rules[0]?.owner)).toBe(true);
    const replacement = draft.candidate.rules.find(
      (r) => r.id === operation.value.id,
    );
    expect(replacement).toStrictEqual(operation.value);
    expect(replacement?.owner).not.toBe(operation.value.owner);
    expect(full.candidate.rules[0]).not.toBe(full.baseline.rules[0]);
  }
  for (const source of [
    { ...retained, rules: [op, { ...op, verb: "edit" as const }] },
    { ...retained, rules: [{ ...op, folder_layout: true }] },
    { ...retained, spaceEdits: [{ revision: 2, prefixes: ["192.0.2.0/24"] }] },
    { ...retained, adopt: { environment: "test", facts: [], zones: [] } },
    { ...retained, retranslationEngine: "previous" },
  ]) {
    const draft = materializePreview(source);
    expect(draft).toStrictEqual(
      materializePreview({ ...source, base: uncached.base }),
    );
    expect(draft.candidate.rules[0]).not.toBe(draft.baseline.rules[0]);
  }
});

function outcome(fn: () => unknown) {
  try {
    return { value: fn() };
  } catch (error) {
    if (!(error instanceof Error) || !("issues" in error)) throw error;
    return { issues: error.issues, message: error.message, name: error.name };
  }
}

it("replays the full schema's ordered issues and normalization for uncertain inputs", () => {
  const base = previewRuleBase(retained.base, retained.internalAddressSpace);
  const [a, b] = base.rules;
  if (!a || !b) throw Error("Missing published Rules");
  const validator = rulesAgainstCatalog(base);
  for (const edit of [
    added,
    { ...added, id: a.id },
    { ...added, owner: { ...added.owner, id: " " } },
    {
      ...added,
      source: [anyService.id, "missing"],
      destination: ["absent"],
      service: ["host"],
    },
    { ...added, expiryDate: "tomorrow", extra: true },
    { ...added, expiryDate: undefined },
  ]) {
    for (const rules of [
      [a, edit, b],
      [edit, b, a],
      [a, b, edit],
      [a, b, edit, edit],
      [a, a, edit],
      [edit, { ...b, service: ["unknown"] }],
      [structuredClone(a), edit, b],
    ]) {
      expect(
        outcome(() => parsePreviewRules(retained.base, base, rules, edit)),
      ).toStrictEqual(outcome(() => validator.parse(rules)));
    }
  }
  // Equal IDs from another parse cannot stand for published object identity.
  const foreign = structuredClone(a);
  expect(
    parsePreviewRules(retained.base, base, [foreign, added, b], added)[2],
  ).not.toBe(b);
  const otherSpace = previewRuleBase(retained.base, ["192.0.2.0/24"]);
  expect(otherSpace).not.toBe(base);
  expect(
    parsePreviewRules(retained.base, base, [a, added, b], added)[0],
  ).not.toBe(a);
  const mutable = previewRuleBase(uncached.base, undefined);
  const [mutableRule] = mutable.rules;
  if (!mutableRule) throw Error("Missing mutable Rule");
  mutableRule.source = ["absent"];
  const changed = [...mutable.rules, added];
  expect(
    outcome(() => parsePreviewRules(uncached.base, mutable, changed, added)),
  ).toStrictEqual(outcome(() => rulesAgainstCatalog(mutable).parse(changed)));
});

it("rejects a retained legacy catalog before reusing any Rule", async () => {
  await sql`update rule_base_value set value='{"kind":"ip","id":"host","address":"invalid"}'
    where kind='address' and id='host'`.execute(db);
  const invalid = await read(claim);
  if (!invalid) throw Error("Missing Preview source");
  const expected = outcome(() =>
    ruleBaseSchema.parse({
      ...invalid.base,
      internalAddressSpace: invalid.internalAddressSpace,
    }),
  );
  expect(expected.issues).toBeDefined();
  expect(outcome(() => materializePreview(invalid))).toStrictEqual(expected);
});
