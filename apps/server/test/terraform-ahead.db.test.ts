import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openDatabase } from "@nsgfw/db";
import { terraformAhead } from "../src/terraform-stages.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required for the Terraform test");
const root = openDatabase(url, "migrate"),
  schema = "terraform_ahead_" + randomUUID().replaceAll("-", "");
const address = new URL(url);
address.searchParams.set("options", "-c search_path=" + schema);
const db = openDatabase(address.href, "migrate");

const P = "nsgfw.contract.json",
  Q = "moved/nsgfw.contract.json";

interface Stage {
  status: "observed" | "applyTimeout" | "closed" | "open" | "merged";
  pull?: "merged" | "closed";
  files: Record<string, { held: string[]; imports?: string[] } | string>;
}

const contract = ({ held, imports }: { held: string[]; imports?: string[] }) =>
  JSON.stringify({
    revision: "r",
    asgs: Object.fromEntries(
      held.filter((k) => !k.includes("|")).map((k) => [k, {}]),
    ),
    asgMemberships: Object.fromEntries(
      held.filter((k) => k.includes("|")).map((k) => [k, {}]),
    ),
    // The renderer always writes imports, empty on a stage that imports
    // nothing, so a clean stage carries the empty object too.
    imports: {
      asgMemberships: Object.fromEntries((imports ?? []).map((k) => [k, {}])),
    },
  });

async function seed(env: string, stages: readonly Stage[]) {
  await sql`delete from terraform_stage where environment_id=${env}`.execute(
    db,
  );
  for (const [index, stage] of stages.entries()) {
    const files = Object.fromEntries(
      Object.entries(stage.files).map(([path, file]) => [
        path,
        typeof file === "string" ? file : contract(file),
      ]),
    );
    await sql`insert into terraform_stage(environment_id,version,position,write_ids,files,pull,status)
      values(${env},${Math.floor(index / 2) + 1},${index % 2},'{}',${JSON.stringify(files)}::jsonb,
        ${JSON.stringify({ state: stage.pull ?? (["observed", "applyTimeout", "merged"].includes(stage.status) ? "merged" : "open") })}::jsonb,
        ${stage.status})`.execute(db);
  }
}

/** The walk before #236: it starts at the observed stage just ahead of the
 * root's first timed-out or importing stage. */
function previousWalk(stages: readonly Stage[], paths: readonly string[]) {
  const ahead = new Map<string, boolean>();
  for (const path of paths) {
    const merged = stages.flatMap((stage) => {
      const file = stage.files[path];
      if (
        typeof file !== "object" ||
        !["observed", "applyTimeout"].includes(stage.status) ||
        (stage.pull ?? "merged") !== "merged"
      )
        return [];
      return [
        {
          timedOut: stage.status === "applyTimeout",
          imports: !!file.imports?.length,
          file,
        },
      ];
    });
    const first = merged.findIndex((s) => s.timedOut || s.imports);
    if (first < 0) continue;
    const keys = new Map<string, { held: boolean; timedOut: boolean }>();
    for (const stage of merged.slice(Math.max(first - 1, 0))) {
      const held = new Set(stage.file.held);
      const imported = new Set(stage.file.imports ?? []);
      for (const key of new Set([...keys.keys(), ...held]))
        if ((keys.get(key)?.held ?? false) !== held.has(key))
          keys.set(key, {
            held: held.has(key),
            timedOut: stage.timedOut || imported.has(key),
          });
    }
    for (const [key, { held, timedOut }] of keys)
      if (timedOut) ahead.set(key, held);
  }
  return ahead;
}

/** The last observed stage without imports of the root, as the new walk
 * starts there. */
function bound(stages: readonly Stage[], path: string) {
  return stages.findLast((stage) => {
    const file = stage.files[path];
    return (
      typeof file === "object" &&
      stage.status === "observed" &&
      (stage.pull ?? "merged") === "merged" &&
      !file.imports?.length
    );
  })?.files[path] as { held: string[] } | undefined;
}

beforeAll(async () => {
  await root.schema.createSchema(schema).execute();
  await sql`create table terraform_stage (
    environment_id uuid not null,
    version integer not null,
    position integer not null,
    write_ids text[] not null,
    files jsonb not null,
    pull jsonb,
    status text not null,
    merged_at timestamptz,
    member_imports jsonb not null default '[]'::jsonb,
    primary key(environment_id,version,position)
  )`.execute(db);
});

afterAll(async () => {
  await root.schema.dropSchema(schema).cascade().execute();
  await db.destroy();
  await root.destroy();
});

const nic = (n: string, asg: string) => n + "|" + asg;
const [a, b, c, d, e, f, g] = ["a", "b", "c", "d", "e", "f", "g"].map((n) =>
  nic("/nic/" + n, "/asg/1"),
) as [string, string, string, string, string, string, string];
const mixed: Stage[] = [
  { status: "observed", files: { [P]: { held: ["/asg/1", a] } } },
  // A timed-out stage adds b, and the observed stage after it keeps b.
  { status: "applyTimeout", files: { [P]: { held: ["/asg/1", a, b] } } },
  { status: "observed", files: { [P]: { held: ["/asg/1", a, b, c] } } },
  // A membership write imports d, observed at once at its merge.
  {
    status: "observed",
    files: { [P]: { held: ["/asg/1", a, b, c, d], imports: [d] } },
  },
  // Merged in Recovery mode: the step failed and its apply shows as Drift.
  {
    status: "closed",
    pull: "merged",
    files: { [P]: { held: ["/asg/1", a, b, c, d, e] } },
  },
  // A root Overwrite imports a hand-attached e and removes it next.
  {
    status: "observed",
    files: { [P]: { held: ["/asg/1", a, b, c, d, e], imports: [e] } },
  },
  { status: "applyTimeout", files: { [P]: { held: ["/asg/1", a, c, d] } } },
  { status: "observed", files: { [P]: { held: ["/asg/1", a, c, d] } } },
  // The root moves to Q and starts with its own state.
  { status: "applyTimeout", files: { [Q]: { held: ["/asg/1", a, f] } } },
  {
    status: "observed",
    files: { [Q]: { held: ["/asg/1", a, f, g], imports: [g] } },
  },
  { status: "closed", pull: "closed", files: { [Q]: { held: [] } } },
  { status: "observed", files: { [Q]: { held: ["/asg/1", a, f] } } },
  { status: "applyTimeout", files: { [Q]: { held: ["/asg/1", a] } } },
  {
    status: "observed",
    files: { [P]: { held: ["/asg/1", a, c, d, e], imports: [e] } },
  },
  { status: "merged", files: { [P]: { held: [] } } },
];

it("returns what the previous walk returned, apart from keys the bound's file holds as the state does", async () => {
  const env = randomUUID();
  let dropped = 0;
  for (let length = 1; length <= mixed.length; length++) {
    const stages = mixed.slice(0, length);
    await seed(env, stages);
    const each = new Map<string, boolean>();
    for (const path of [P, Q]) {
      const current = await terraformAhead(db, env, [path]);
      const previous = previousWalk(stages, [path]);
      for (const [key, held] of current) {
        expect([length, path, key, previous.get(key)]).toEqual([
          length,
          path,
          key,
          held,
        ]);
        each.set(key, held);
      }
      // A key the walk no longer returns kept its value from the bound on,
      // the stage whose file the state holds after its apply.
      const start = bound(stages, path);
      const kept = start
        ? stages.slice(stages.findIndex((stage) => stage.files[path] === start))
        : stages;
      for (const [key, held] of previous) {
        if (current.has(key)) continue;
        dropped++;
        for (const stage of kept) {
          const file = stage.files[path];
          if (
            typeof file === "object" &&
            ["observed", "applyTimeout"].includes(stage.status) &&
            (stage.pull ?? "merged") === "merged"
          )
            expect([length, path, key, file.held.includes(key)]).toEqual([
              length,
              path,
              key,
              held,
            ]);
        }
      }
    }
    expect(await terraformAhead(db, env, [P, Q])).toEqual(each);
  }
  expect(dropped).toBeGreaterThan(0);
  await seed(env, mixed);
  expect(Object.fromEntries(await terraformAhead(db, env, [P]))).toEqual({
    [e]: true,
  });
  expect(Object.fromEntries(previousWalk(mixed, [P]))).toEqual({
    [b]: false,
    [d]: true,
    [e]: true,
  });
  expect(Object.fromEntries(await terraformAhead(db, env, [Q]))).toEqual({
    [f]: false,
  });
});

it("reads no stage of the root before its last observed stage without imports", async () => {
  const env = randomUUID();
  const first = nic("/nic/first", "/asg/1");
  const nics = Array.from({ length: 49 }, (_, i) =>
    nic("/nic/" + String(i), "/asg/1"),
  );
  // Each stage before the bound holds bytes that no JSON parse accepts, so a
  // walk that read one would fail.
  const history: Stage[] = Array.from({ length: 200 }, (_, i) =>
    i === 0
      ? {
          status: "observed",
          files: {
            [P]: { held: ["/asg/1", first, ...nics], imports: [first] },
          },
        }
      : { status: i % 7 ? "observed" : "applyTimeout", files: { [P]: "{" } },
  );
  await seed(env, [
    ...history,
    {
      status: "observed",
      files: { [P]: { held: ["/asg/1", first, ...nics] } },
    },
    {
      status: "applyTimeout",
      files: { [P]: { held: ["/asg/1", ...nics] } },
    },
    {
      status: "observed",
      files: {
        [P]: { held: ["/asg/1", ...nics, g], imports: [g] },
      },
    },
  ]);
  expect(Object.fromEntries(await terraformAhead(db, env, [P]))).toEqual({
    [first]: false,
    [g]: true,
  });
  await seed(env, [
    ...history,
    {
      status: "observed",
      files: { [P]: { held: ["/asg/1", first, ...nics] } },
    },
  ]);
  expect(await terraformAhead(db, env, [P])).toEqual(new Map());
});
