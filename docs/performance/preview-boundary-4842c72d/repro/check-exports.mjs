import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
const dir=process.argv[2];
const text=file=>readFileSync(join(dir,file),"utf8");
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const [header,...lines]=text("samples.csv").trimEnd().split("\n");
const names=header.split(",");
const samples=new Map(lines.map(line=>{
  const r=Object.fromEntries(line.split(",").map((v,i)=>[names[i],v]));
  return [r.setId,r];
}));
assert.equal(samples.size,40);
const checked=new Set();
for (const size of [200,201]) {
  const ids=Array.from({length:size},(_,i)=>"n"+i).sort();
  const nd=gunzipSync(readFileSync(join(dir,size+"-persisted.ndjson.gz"))).toString().trimEnd().split("\n");
  assert.equal(nd.length,20);
  for (const line of nd) {
    const {setId,revision,result,summary}=JSON.parse(line);
    const r=samples.get(setId);
    assert(!checked.has(setId));checked.add(setId);
    assert.equal(Number(r.size),size);assert.equal(revision,Number(r.revision));
    assert.equal(result.edits.at(-1).name,r.editor);assert.equal(summary.status,"ready");assert.equal(summary.nsgs,size);
    assert.deepEqual(result.preview.nsgs.map(x=>x.managedNsgId).sort(),ids);
    assert.deepEqual(result.plan.writes.filter(x=>x.kind==="updateNsg").map(x=>x.resourceId).sort(),ids);
    assert.equal(hash(result),r.artifactSha256);assert.equal(hash(summary),r.summarySha256);assert.equal(hash(result.plan),r.planSha256);
  }
}
assert.equal(checked.size,40);
console.log("40 archived complete artifacts, summaries and write plans match the verified database digests.");
