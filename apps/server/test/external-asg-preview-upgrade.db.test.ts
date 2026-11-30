import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { sql } from "kysely";
import { expect, it } from "vitest";
import {
  claimPreview,
  migrate,
  openDatabase,
  type PreviewClaim,
} from "@nsgfw/db";
import { anyService } from "@nsgfw/model";
import { previousSplitRoleGrants } from "../../../scripts/split-role-grants.ts";
import { previewJob, Publication } from "../src/preview-publication.js";
import {
  address,
  app,
  db,
  envId,
  options,
  previous039aModule,
  replica,
  schema,
  session,
  tenantId,
  zone,
} from "./publication-fixture.js";

const owner = "preview-editor";
const asgId = zone.managedNsgId.replace(
  /networksecuritygroups\/[^/]+$/i,
  "applicationsecuritygroups/external",
);
const external = {
  kind: "externalAsg",
  id: "external",
  name: "External",
  asgId,
};
const pin = {
  id: asgId,
  ipv6OnlyMemberIds: [],
  members: [
    {
      id: "nic",
      addresses: [
        {
          subnetId: zone.subnetId + "-other",
          vnetId: zone.vnetId,
          address: "10.0.7.5",
        },
      ],
    },
  ],
};
const blocked = {
  status: "blocked",
  reason: "invalidInputs",
  edits: [],
} as const;

async function draft(base = 0) {
  const { id } = await db
    .insertInto("change_set")
    .values({
      owner_id: owner,
      tenant_id: tenantId,
      base_version: base,
      revision: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

// Insert the last pre-039b capability marker. The historical integration below
// exercises the actual DELETE + INSERT and the worker's error handling.
function legacyInsert(id: string, revision = 1) {
  return sql`insert into change_set_preview(set_id, revision, read_inventory_adopt, result, summary)
    values(${id}, ${revision}, true, ${JSON.stringify(blocked)}::jsonb, '{}')`.execute(
    db,
  );
}
const fence = "External ASG Preview requires an ASG-capable worker";

it("fences only effective External ASG Preview inputs across Version and draft revisions", async () => {
  await Promise.all([app.close(), replica.close()]);
  await session(owner);
  const beforeAsg = await draft();
  const policy = await draft();
  await sql`insert into rule_base_version(number) values(1)`.execute(db);
  const withAsg = await draft(1);
  await db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(1314080582,69)`.execute(trx);
    await sql`insert into rule_base_version(number) values(2)`.execute(trx);
    await sql`insert into rule_base_value(kind,id,value,first_version,end_version)
      values('address',${external.id},${JSON.stringify(external)}::jsonb,1,2)`.execute(
      trx,
    );
  });
  await legacyInsert(beforeAsg);
  await expect(legacyInsert(withAsg)).rejects.toThrow(fence);
  // Membership in a catalog is not a Rule Base or plan reference.
  await sql`insert into version_fact(kind,id,value,first_version) values('inventory',${asgId},
    ${JSON.stringify({ field: "externalAsgs", entry: pin })}::jsonb,2)`.execute(
    db,
  );
  await legacyInsert(await draft(2));

  const candidate = await draft(2);
  await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb,value)
    values(${candidate},1,${external.id},${tenantId},${owner},'addresses','create',${JSON.stringify(external)}::jsonb)`.execute(
    db,
  );
  await expect(legacyInsert(candidate)).rejects.toThrow(fence);
  await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb)
    values(${candidate},2,${external.id},${tenantId},${owner},'addresses','delete')`.execute(
    db,
  );
  await sql`update change_set set revision=2 where id=${candidate}`.execute(db);
  await legacyInsert(candidate, 2);

  const adopt = await draft(2);
  const proposal = {
    environment: envId,
    zones: [],
    facts: [{ kind: "externalAsg", id: asgId, value: null }],
  };
  await sql`update change_set set inventory_adopt=${JSON.stringify(proposal)}::jsonb where id=${adopt}`.execute(
    db,
  );
  await expect(legacyInsert(adopt)).rejects.toThrow(fence);

  await sql`insert into version_fact(kind,id,value,first_version,end_version) values('nsgRule','retained',
    '{"rule":{"destinationPartition":["asg",0]}}',0,1)`.execute(db);
  await expect(legacyInsert(policy)).rejects.toThrow(fence);
  await sql`update deployed_state set value=jsonb_set(value,'{outbound,0,sourcePartition}','["asg",0]')
    where environment_id=${envId} and resource_id=${zone.managedNsgId}`.execute(
    db,
  );
  await expect(legacyInsert(await draft(2))).rejects.toThrow(fence);
});

async function runWorker(script: URL, url: string, claim: PreviewClaim) {
  const worker = new Worker(script, {
    execArgv: [],
    workerData: { url, paths: options.paths },
  });
  try {
    const done = once(worker, "message");
    worker.postMessage(claim);
    expect(await done).toEqual([claim.claim]);
  } finally {
    await worker.terminate();
  }
}

it.runIf(!!process.env.NSGFW_039A_ROOT)(
  "keeps a compiled 039a worker's ASG revision queued for the current worker under serving grants",
  { meta: { from039a: true }, timeout: 60000 },
  async () => {
    await Promise.all([app.close(), replica.close()]);
    await session(owner);
    const old = (await import(
      previous039aModule("packages/db/dist/index.js")
    )) as typeof import("@nsgfw/db");
    const oldScript = new URL(
      previous039aModule("apps/server/dist/preview-worker.js"),
    );
    const currentScript = new URL("../dist/preview-worker.js", import.meta.url);
    const apiRole = "api_" + schema,
      workerRole = "worker_" + schema;
    const roles = sql.join([sql.id(apiRole), sql.id(workerRole)]);
    const grants = await previousSplitRoleGrants(
      previous039aModule,
      apiRole,
      workerRole,
    );
    await db.transaction().execute(async (trx) => {
      await sql.raw(grants).execute(trx);
      await sql`grant usage on schema ${sql.id(schema)} to ${roles}`.execute(
        trx,
      );
      // The API retains the historical table grant. The other writer has only
      // the columns its released finishPreview actually inserted.
      await sql`revoke insert on change_set_preview from ${sql.id(workerRole)};
        grant insert(set_id,revision,read_zone_operations,read_history_operations,read_import_operations,read_folder_operations,read_inventory_adopt,result,summary)
        on change_set_preview to ${sql.id(workerRole)}`.execute(trx);
    });
    function urlFor(role: string) {
      const url = new URL(address);
      url.searchParams.set(
        "options",
        "-c search_path=" + schema + " -c role=" + role,
      );
      return url.href;
    }
    const api = old.openDatabase(urlFor(apiRole));
    const runtime = openDatabase(urlFor(workerRole));
    async function next(
      id: string,
      conn: typeof db,
      take: typeof claimPreview,
    ) {
      const job = await take(conn);
      expect(job?.set_id, "Expected a due Preview request for " + id).toBe(id);
      if (!job) throw Error("Missing Preview claim");
      return job;
    }
    const due = (id: string) =>
      sql`update preview_request set due_at=now() where set_id=${id}`.execute(
        db,
      );
    const artifact = async (id: string) =>
      (
        await sql`select result, read_external_asgs
      from change_set_preview where set_id=${id}`.execute(db)
      ).rows;
    const queued = async (id: string) =>
      (
        await sql`select revision, claim from preview_request where set_id=${id}`.execute(
          db,
        )
      ).rows;
    try {
      const ordinary = await draft();
      await due(ordinary);
      const pending = await next(ordinary, api, old.claimPreview);
      await migrate(db);
      await runWorker(oldScript, urlFor(apiRole), pending);
      expect(await artifact(ordinary)).toMatchObject([
        { read_external_asgs: false, result: { status: "ready" } },
      ]);
      expect(await queued(ordinary)).toEqual([]);

      const id = await draft();
      await sql`insert into object_operation(set_id,revision,object_id,author_tenant,author_id,kind,verb,value,asg_pin)
        values(${id},1,${external.id},${tenantId},${owner},'addresses','create',${JSON.stringify(external)}::jsonb,${JSON.stringify(pin)}::jsonb)`.execute(
        db,
      );
      await due(id);
      const stale = await next(id, api, old.claimPreview);
      const rule = {
        id: "allow-asg",
        name: "Allow external members",
        action: "allow",
        enabled: true,
        source: [external.id],
        destination: [zone.id],
        service: [anyService.id],
        owner: { kind: "user", id: owner },
        ticketReference: "",
        comment: "",
      };
      await db.transaction().execute(async (trx) => {
        await sql`insert into rule_operation(set_id,revision,rule_id,author_tenant,author_id,verb,value)
          values(${id},2,${rule.id},${tenantId},${owner},'create',${JSON.stringify(rule)}::jsonb)`.execute(
          trx,
        );
        await sql`update change_set set revision=2 where id=${id}`.execute(trx);
      });
      expect(
        await old.finishPreview(api, stale, { ...blocked, edits: [] }),
      ).toBe(false);
      expect(await queued(id)).toEqual([{ revision: 2, claim: null }]);
      await due(id);
      const incompatible = await next(id, api, old.claimPreview);
      // The thread swallows SQL exceptions. Exercise its exact failing inputs
      // and completion first so a grant or loader error cannot satisfy the test.
      const input = await old.loadPreview(api, incompatible);
      if (!input) throw Error("039a could not load its claimed revision");
      expect(() => old.materializePreview(input)).toThrow();
      await expect(
        old.finishPreview(api, incompatible, { ...blocked, edits: [] }),
      ).rejects.toThrow(fence);
      expect(await queued(id)).toEqual([
        { revision: 2, claim: incompatible.claim },
      ]);
      await runWorker(oldScript, urlFor(apiRole), incompatible);
      expect(await artifact(id)).toEqual([]);
      expect(await queued(id)).toEqual([{ revision: 2, claim: null }]);

      // Wait for the released claim's normal retry rather than expiring its lease.
      await expect
        .poll(
          async () =>
            (
              await sql`select from preview_request where set_id=${id}
        and due_at<=clock_timestamp()`.execute(db)
            ).rows.length,
          { timeout: 5000 },
        )
        .toBe(1);
      const current = await next(id, runtime, claimPreview);
      const job = previewJob(current);
      await runWorker(currentScript, urlFor(workerRole), job);
      expect(Atomics.load(job.publication, 0)).toBe(Publication.Committed);
      expect(await artifact(id)).toMatchObject([
        {
          read_external_asgs: true,
          result: {
            status: "ready",
            edits: [{ id: external.id }, { id: rule.id }],
            plan: {
              writes: [{ kind: "updateNsg", resourceId: zone.managedNsgId }],
            },
          },
        },
      ]);
      expect(await queued(id)).toEqual([]);
    } finally {
      await Promise.all([api.destroy(), runtime.destroy()]);
      await sql`drop owned by ${roles}; drop role ${roles}`.execute(db);
    }
  },
);
