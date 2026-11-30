import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";
import { openDatabase } from "@nsgfw/db";
import { rule, session } from "./estate.mjs";
const root = process.env.BOUNDARY_OUT;
const db = openDatabase(process.env.DATABASE_URL);
const child = fork(new URL("./ui-api.mjs",import.meta.url),[],{env:process.env});
let browser, page;
try {
  const [origin] = await Promise.race([once(child,"message"),once(child,"exit").then(()=>{throw new Error("API startup");})]);
  writeFileSync(root+"/ui-origin.txt",origin+"\n");
  const { cookie } = await session(db,"ui-progress-"+Date.now());
  browser = await chromium.launch();
  const ctx = await browser.newContext({locale:"en-US",viewport:{width:1440,height:1000}});
  await ctx.addCookies([{name:"__Host-nsgfw-session",value:cookie.split("=")[1],url:origin.replace("http:","https:")+"/",secure:true,httpOnly:true}]);
  page = await ctx.newPage();
  const seen = [];
  page.on("response", async res => {
    if (new URL(res.url()).pathname!=="/api/change-sets/current/preview" || res.status()!==200) return;
    try {
      const p = await res.json();
      if(p?.setId) seen.push({setId:p.setId,revision:p.revision,status:p.summary?.status??"computing",nsgs:p.summary?.nsgs,steps:p.summary?.steps});
    } catch {}
  });
  const workspace=await fetch(origin+"/api/rule-base",{headers:{cookie}});
  assert.equal(workspace.status,200);
  const {token}=await workspace.json();
  const id="browser-rule-"+Date.now();
  const edit=rule(id,Array.from({length:201},(_,i)=>"z"+i),["a9999"]);
  const first=await fetch(origin+"/api/rules/"+id,{method:"PUT",headers:{cookie,origin,"content-type":"application/json"},body:JSON.stringify({verb:"create",token,rule:edit})});
  assert.equal(first.status,200);
  const {changeSet}=await first.json(); assert.equal(changeSet.revision,1);
  await page.goto(origin,{waitUntil:"domcontentloaded"});
  await expect(page.getByRole("searchbox",{name:"Search Rules"})).toBeVisible({timeout:30000});
  const pre=page.getByRole("complementary",{name:"Current Change set"});
  await expect(pre.locator('[aria-live="polite"]')).toContainText("201 NSGs",{timeout:60000});
  await page.getByRole("searchbox",{name:"Search Rules"}).fill(id);
  const row=page.locator('.ag-row[row-id="'+id+'"]');
  await row.locator('[col-id="name"]').dblclick();
  const editor=row.getByRole("textbox");
  await editor.fill(id+" revised");
  const response=page.waitForResponse(res=>["PUT","POST","PATCH"].includes(res.request().method()) && new URL(res.url()).pathname.startsWith("/api/"),{timeout:20000});
  const started=Date.now();
  await editor.press("Enter");
  const saved=await response;
  assert(saved.ok(),"Rule grid save returned "+saved.status());
  const savedPath=new URL(saved.url()).pathname;
  const bar=page.getByRole("complementary",{name:"Current Change set"});
  const live=bar.locator('[aria-live="polite"]');
  const pending=live.getByText("Computing Preview…",{exact:true});
  await expect(pending).toBeVisible({timeout:5000});
  const computingMs=Date.now()-started;
  const pendingText=await pending.innerText();
  await live.screenshot({path:root+"/ui-computing.png",timeout:4000});
  await expect(live.getByText(/201 NSGs/)).toBeVisible({timeout:60000});
  const readyMs=Date.now()-started;
  const readyText=await live.innerText();
  await live.screenshot({path:root+"/ui-ready.png"});
  const persisted=await db.selectFrom("change_set_preview").select(["result","summary"]).where("set_id","=",changeSet.id).where("revision","=",2).executeTakeFirstOrThrow();
  assert.equal(persisted.result.edits.at(-1).name,id+" revised");
  const targets=Array.from({length:201},(_,i)=>"n"+i).sort();
  assert.deepEqual(persisted.result.plan.writes.filter(w=>w.kind==="updateNsg").map(w=>w.resourceId).sort(),targets);
  assert.equal(persisted.summary.status,"ready"); assert.equal(persisted.summary.nsgs,201);
  const matched=seen.filter(x=>x.setId===changeSet.id && x.revision===2);
  assert(matched.some(x=>x.status==="computing"));assert(matched.some(x=>x.status==="ready"&&x.nsgs===201));
  console.log(JSON.stringify({phase:"chromium",chromium:browser.version(),method:saved.request().method(),path:savedPath,revision:2,setId:changeSet.id,pendingText,readyText,computingMs,readyMs,matched}));
} catch(e) {
  if (page) {
    console.error("visible status", (await page.locator("body").innerText().catch(()=>"")).slice(0,1600));
    await page.screenshot({path:root+"/ui-diagnostic.png",timeout:2500}).catch(()=>{});
  }
  throw e;
} finally {
  if (browser) await browser.close();
  if (child.connected) {const stopped=once(child,"exit");child.disconnect();await stopped;}
  await db.destroy();
}
