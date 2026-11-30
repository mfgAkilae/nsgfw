import { expect, it } from "vitest";
import {
  sameTerraformRepository,
  terraformRepository,
  terraformSettings,
} from "../src/environments.js";

const github = {
  owner: "contoso",
  name: "network",
  baseBranch: "main",
  pathPattern: ".",
};
const devops = {
  ...github,
  provider: "AzureDevOps" as const,
  project: "Network Platform",
  name: "landing zones",
};

it("applies the naming rules of the repository's provider", () => {
  for (const valid of [
    github,
    devops,
    { ...devops, owner: "contoso-it", project: "Platform (EU) & Ops" },
    { ...devops, name: "infra.terraform" },
  ])
    expect(terraformSettings.safeParse(valid).success).toBe(true);
  for (const [invalid, field] of [
    [{ ...github, project: "Network" }, "project"],
    [{ ...github, name: "landing zones" }, "name"],
    [{ ...devops, project: undefined }, "project"],
    [{ ...devops, owner: "contoso-" }, "owner"],
    [{ ...devops, owner: "contöso" }, "owner"],
    [{ ...devops, project: "Net'work" }, "project"],
    [{ ...devops, project: ".hidden" }, "project"],
    [{ ...devops, project: "App_Data" }, "project"],
    [{ ...devops, name: "landing zones." }, "name"],
    [{ ...devops, name: "COM1" }, "name"],
    [{ ...devops, name: "a".repeat(65) }, "name"],
    [{ ...devops, name: " padded" }, "name"],
  ] as const) {
    const result = terraformSettings.safeParse(invalid);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(
      expect.arrayContaining([field]),
    );
  }
  expect(terraformSettings.safeParse({ ...devops, name: "it's" }).success).toBe(
    true,
  );
});

it("keeps the recorded GitHub repository shape and compares repositories by provider and project", () => {
  const settings = terraformSettings.parse(github);
  expect(JSON.stringify(terraformRepository(settings))).toBe(
    '{"owner":"contoso","name":"network","baseBranch":"main"}',
  );
  expect(
    terraformRepository(
      terraformSettings.parse({ ...github, provider: "GitHub" }),
    ),
  ).toEqual({ owner: "contoso", name: "network", baseBranch: "main" });
  expect(terraformRepository(terraformSettings.parse(devops))).toEqual({
    provider: "AzureDevOps",
    project: "Network Platform",
    owner: "contoso",
    name: "landing zones",
    baseBranch: "main",
  });
  expect(
    sameTerraformRepository(github, { ...github, provider: "GitHub" }),
  ).toBe(true);
  expect(
    sameTerraformRepository(devops, {
      ...devops,
      owner: "CONTOSO",
      project: "network platform",
      name: "Landing Zones",
    }),
  ).toBe(true);
  expect(sameTerraformRepository(devops, { ...devops, project: "Other" })).toBe(
    false,
  );
  expect(
    sameTerraformRepository(
      { ...github, name: "landing zones" },
      { ...devops, project: "" },
    ),
  ).toBe(false);
  expect(
    sameTerraformRepository(devops, { ...devops, baseBranch: "Main" }),
  ).toBe(false);
});
