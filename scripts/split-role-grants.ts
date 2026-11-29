// Database fixtures use unique PostgreSQL logins. The grant list and the
// privilege assertions are the same SQL files executed by the image driver.
import { readFile } from "node:fs/promises";

export async function splitRoleGrants(api: string, worker: string) {
  if (
    ![api, worker].every((role) => /^[a-z][a-z0-9_]{0,62}$/.test(role)) ||
    api === worker
  )
    throw new Error("Expected two distinct fixture role names");
  const [grants, assertions] = await Promise.all([
    readFile(new URL("./grant-serving-roles.sql", import.meta.url), "utf8"),
    readFile(new URL("./verify-split-roles.sql", import.meta.url), "utf8"),
  ]);
  return [
    `create role "${api}" login; create role "${worker}" login;`,
    grants
      .replaceAll(':"api_role"', `"${api}"`)
      .replaceAll(':"worker_role"', `"${worker}"`),
    assertions
      .replaceAll("'nsgfw_api'", `'${api}'`)
      .replaceAll("'nsgfw_runtime'", `'${worker}'`),
  ].join("\n");
}
