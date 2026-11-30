import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openDatabase } from "@nsgfw/db";
import { tenantId, environmentId } from "./estate.mjs";
const [size, count] = process.argv.slice(2).map(Number);
const db = openDatabase(process.env.DATABASE_URL);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
try {
  const rows = await db.selectFrom("change_set_preview as p")
    .innerJoin("change_set as s", "s.id", "p.set_id")
    .select(["p.set_id","p.revision","p.result","p.summary","s.owner_id","s.tenant_id","s.revision as currentRevision"])
    .where("s.discarded","=",false).execute();
  const jobs = rows.filter(row => row.result.edits.at(-1)?.name.startsWith("e-"+size+"-"));
  assert.equal(jobs.length,count);
  assert.equal(new Set(jobs.map(r=>r.owner_id)).size,count);
  assert.equal(new Set(jobs.map(r=>r.set_id)).size,count);
  const names = Array.from({length:count},(_,i)=>"e-"+size+"-0-"+i).sort();
  assert.deepEqual(jobs.map(r=>r.result.edits.at(-1).name).sort(), names);
  const ids = Array.from({length:size},(_,i)=>"n"+i).sort();
  for (const row of jobs) {
    const {result,summary} = row;
    assert.equal(row.tenant_id,tenantId);
    assert.equal(row.revision,1); assert.equal(row.currentRevision,1);
    assert.equal(result.status,"ready"); assert.equal(summary.status,"ready");
    assert.equal(summary.nsgs,size);
    assert.deepEqual(result.preview.nsgs.map(n=>n.managedNsgId).sort(),ids);
    const updates = result.plan.writes.filter(w=>w.kind==="updateNsg");
    assert.deepEqual(updates.map(w=>w.resourceId).sort(),ids);
    const grant=await db.selectFrom("scope_assignment").select(["scope","role"]).where("tenant_id","=",tenantId).where("principal_id","=",row.owner_id).execute();
    assert.deepEqual(grant,[{scope:"instance",role:"editor"}]);
    console.log(JSON.stringify({id:result.edits.at(-1).name,setId:row.set_id,revision:row.revision,nsGs:ids.length,updateNsg:updates.length,writes:result.plan.writes.length,steps:result.plan.steps.length,artifactSha256:hash(result),summarySha256:hash(summary),planSha256:hash(result.plan)}));
  }
  const env = await db.selectFrom("environment").select(["id","tenant_id","deployment_mode","scope"]).executeTakeFirstOrThrow();
  assert.equal(env.id,environmentId); assert.equal(env.tenant_id,tenantId); assert.equal(env.deployment_mode,"ARM");
  assert.deepEqual(env.scope,{kind:"subscriptions",subscriptionIds:[]});
} finally { await db.destroy(); }
