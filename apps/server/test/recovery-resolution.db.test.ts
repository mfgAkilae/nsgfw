import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { checkRecovery, openDatabase, withRecoveryWrite } from "@nsgfw/db";
import { recoveryProbe } from "../../../scripts/test-recovery-probe.ts";
import {
  address,
  app,
  db,
  envId,
  origin,
  restartServer,
  schema,
  session,
  tenantId,
  subscriptionId,
} from "./publication-fixture.js";

it.each(["move", "copy"] as const)(
  "resolves %s with a new sign-in under the restricted API role",
  async (choice) => {
    const suffix = randomUUID().replaceAll("-", "");
    const api = "api_" + suffix,
      runtime = "runtime_" + suffix;
    const grants = (
      await readFile(
        new URL("../../../scripts/test-image-roles.sql", import.meta.url),
        "utf8",
      )
    )
      .replaceAll("nsgfw_runtime", runtime)
      .replaceAll("nsgfw_api", api);
    await sql.raw(grants).execute(db);
    const url = new URL(address.href);
    url.searchParams.set(
      "options",
      "-c search_path=" + schema + " -c role=" + api,
    );
    const restricted = openDatabase(url.href);
    const actor = randomUUID(),
      observed = randomUUID(),
      client = randomUUID();
    const original = (
      await db
        .selectFrom("nsgfw_instance")
        .select("id")
        .executeTakeFirstOrThrow()
    ).id;
    const resourceId =
      "/subscriptions/" +
      subscriptionId +
      "/resourceGroups/demo/providers/Microsoft.Network/networkSecurityGroups/lost";
    const changedId = resourceId.replace(/lost$/, "changed");
    await sql`insert into deployed_state(environment_id,kind,resource_id,value,arm_state)
      values(${envId},'nsg',${changedId},'{}','{"kind":"nsg","location":"eastus","tags":{},"rules":[],"flushConnection":false}')`.execute(
      db,
    );
    const marker = { "nsgfw-managed-by": original };
    let writes = 0,
      authAge = 0;
    let cookies: Record<string, string> = await session(actor);
    try {
      await sql
        .raw("grant usage on schema " + schema + " to " + api)
        .execute(db);
      await sql
        .raw(
          "grant select on drift_check,resource_drift to " +
            api +
            "; grant select,insert on audit_entry to " +
            api +
            "; grant select,update(delivered) on audit_stdout to " +
            api,
        )
        .execute(db);
      await checkRecovery(db, {
        ...recoveryProbe,
        tenantId,
        clientId: client,
        observe: () => Promise.resolve({ objectId: observed, highest: 12 }),
      });
      cookies = await session(actor);
      await restartServer("app", {
        db: restricted,
        recoveryResources: () =>
          Promise.resolve([
            { id: resourceId, tags: marker },
            {
              id: changedId,
              location: "eastus",
              properties: {
                securityRules: [
                  {
                    name: "nsgfw-rlost-in-a1b2c3d4",
                    properties: { access: "Deny" },
                  },
                ],
              },
              tags: {},
            },
          ]),
        recoveryArm: {
          async handover(id, old, next, gate) {
            expect(id).toBe(resourceId.toLowerCase());
            if (marker["nsgfw-managed-by"] === next) return;
            expect(marker["nsgfw-managed-by"]).toBe(old);
            await gate(() => {
              marker["nsgfw-managed-by"] = next;
              writes++;
              return Promise.resolve();
            });
            throw Error("Mock ARM response lost after dispatch");
          },
        },
        identityProvider: {
          authorizationUrl: () => Promise.resolve("https://identity.invalid"),
          redeem: () =>
            Promise.resolve({
              objectId: actor,
              tenantId,
              roles: ["InstanceAdmin"],
              displayName: "Recovery admin",
              authTime: Math.floor(Date.now() / 1000) - authAge,
            }),
        },
      });
      const get = async (path: string) =>
        app.inject({ url: "/api/instance/recovery" + path, cookies });
      const post = async (path: string, payload: Record<string, unknown>) =>
        app.inject({
          method: "POST",
          url: "/api/instance/recovery" + path,
          cookies,
          headers: { origin, prefer: "interactive" },
          payload,
        });
      async function confirm(
        path: string,
        payload: Record<string, unknown>,
        ok: boolean | "claim" = true,
      ) {
        const start = await post(path, payload);
        expect(start.statusCode, start.body).toBe(428);
        const { state } = start.json<{ state: string }>();
        const callback = await app.inject({
          url: "/auth/callback?state=" + state + "&code=offline",
          cookies: {
            ...cookies,
            ...Object.fromEntries(start.cookies.map((c) => [c.name, c.value])),
          },
        });
        expect(callback.headers.location).toContain(
          ok === "claim" ? "/claim" : ok ? "/done" : "/failed",
        );
        const rotated = callback.cookies.find(
          (c) => c.name === "__Host-nsgfw-session",
        );
        if (rotated) cookies = { [rotated.name]: rotated.value };
      }
      const { since } = (await get("")).json<{ since: string }>();
      const workspace = await get("/workspace");
      expect(workspace.statusCode).toBe(200);
      expect(workspace.json()).toMatchObject({
        identity: { objectId: observed, clientId: client },
      });
      await confirm("/end", { reason: "premature", since }, false);
      const body = {
        action: choice,
        since,
        objectId: observed,
        clientId: client,
      };
      if (choice === "move")
        expect((await post("/identity", body)).statusCode).toBe(400);
      const differences = await get("/differences");
      expect(differences.statusCode, differences.body).toBe(200);
      expect(differences.json()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            group: "changed",
            resourceId: changedId.toLowerCase(),
            lostRules: true,
          }),
          expect.objectContaining({ group: "missing" }),
        ]),
      );
      const unknown = differences
        .json<{ group: string; revision: string }[]>()
        .find((row) => row.group === "unknown");
      if (!unknown) throw Error("Missing lost onboarding");
      const leave = {
        revision: unknown.revision,
        resourceId: resourceId.toLowerCase(),
        environmentId: envId,
        since,
      };
      expect((await post("/leave", leave)).statusCode).toBe(409);
      await confirm("/identity", { ...body, shutDown: true, noRestart: true });
      const next = (
        await db
          .selectFrom("nsgfw_instance")
          .select("id")
          .executeTakeFirstOrThrow()
      ).id;
      if (choice === "move") {
        expect(next).toBe(original);
        expect((await post("/leave", leave)).statusCode).toBe(204);
        expect((await post("/leave", leave)).statusCode).toBe(204);
        expect((await get("/differences")).json()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              revision: unknown.revision,
              resolved: true,
            }),
          ]),
        );
      } else expect(next).not.toBe(original);
      authAge = 60;
      await confirm("/end", { since, reason: "Cached sign-in" }, "claim");
      expect((await get("")).json()).toMatchObject({ mode: "recovery" });
      authAge = 0;
      await confirm("/end", { since, reason: "Checked each resource" });
      expect((await get("")).json()).toMatchObject({ mode: "normal" });
      if (choice === "copy") {
        await expect(
          withRecoveryWrite(
            db,
            "automatic",
            () => Promise.resolve(true),
            envId,
          ),
        ).rejects.toThrow("Handover");
        await confirm(
          "/handover",
          { instanceId: next, environmentId: envId, confirmed: true },
          false,
        );
        await expect(
          withRecoveryWrite(
            db,
            "automatic",
            () => Promise.resolve(true),
            envId,
          ),
        ).rejects.toThrow("Handover");
        await confirm("/handover", {
          instanceId: next,
          environmentId: envId,
          confirmed: true,
        });
        expect(writes).toBe(1);
        expect(marker["nsgfw-managed-by"]).toBe(next);
        await expect(
          withRecoveryWrite(
            db,
            "automatic",
            () => Promise.resolve(true),
            envId,
          ),
        ).resolves.toBe(true);
      }
      const events = await db
        .selectFrom("audit_entry")
        .select("action")
        .execute();
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          choice,
          "endRecovery",
          choice === "move" ? "leaveAsDrift" : "completeHandover",
        ]),
      );
    } finally {
      await restricted.destroy();
      for (const role of [api, runtime]) {
        await sql.raw("drop owned by " + role).execute(db);
        await sql.raw("drop role " + role).execute(db);
      }
    }
  },
);
