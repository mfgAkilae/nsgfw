import { z } from "zod";

// The OpenAPI document publishes these patterns, and JSON Schema patterns carry
// no regex flags. Spell out both cases instead of using /i.
export const subscriptionId = z
  .string()
  .regex(/^[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}$/)
  .toLowerCase();
export const groupId = z
  .string()
  .min(1)
  .max(90)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_().-]*$/)
  .refine((id) => !id.endsWith("."))
  .toLowerCase();
export const environmentScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("managementGroup"), groupId }),
  z.strictObject({
    kind: z.literal("subscriptions"),
    subscriptionIds: z
      .array(subscriptionId)
      .nonempty()
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
export const patternDefaults = {
  asgPattern: "asg-{object}-{vnet}",
  nsgPattern: "nsg-{vnet}-{subnet}",
  resourceGroupPattern: "{vnetResourceGroup}",
};

// A placeholder represents at least one character. Zone onboarding must validate the final expanded names.
const environmentFields = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((s) => !/\p{Cc}/u.test(s)),
  scope: environmentScope,
  flushConnection: z.boolean().optional(),
  asgPattern: z
    .string()
    .refine((pattern) => {
      const name = pattern.replace(
        /\{(?:object|vnet|vnetResourceGroup|region)\}/g,
        "x",
      );
      return (
        name.length <= 80 && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_])?$/i.test(name)
      );
    })
    .optional(),
  nsgPattern: z.string().refine((pattern) => {
    const name = pattern.replace(
      /\{(?:vnet|subnet|vnetResourceGroup|region)\}/g,
      "x",
    );
    return (
      name.length <= 80 &&
      /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_])?$/i.test(name) &&
      !/\s/.test(name)
    );
  }),
  resourceGroupPattern: z.string().refine((pattern) => {
    const name = pattern.replace(
      /\{(?:vnetResourceGroup|region|subscriptionName)\}/g,
      "x",
    );
    return (
      name.length <= 90 &&
      /^[\p{L}\p{Nd}_.()-]+$/u.test(name) &&
      !name.endsWith(".") &&
      !/\s/.test(name)
    );
  }),
});
export const repositoryProviders = ["GitHub", "AzureDevOps"] as const;
const githubOwner = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const githubName = /^(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;
// Azure DevOps naming restrictions for organizations, projects and repositories.
const azureDevOpsOrganization = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/i;
const azureDevOpsReserved =
  /^(?:aux|com(?:[1-9]|10)|con|defaultcollection|lpt[1-9]|nul|prn|server|signalr|web|app_(?:browsers|code|data|globalresources|localresources|themes|webresources)|bin|web\.config)$/i;
function azureDevOpsName(name: string, forbidden: RegExp) {
  return (
    name.length <= 64 &&
    !forbidden.test(name) &&
    !/\p{Cc}/u.test(name) &&
    name.trim() === name &&
    !name.startsWith("_") &&
    !name.startsWith(".") &&
    !name.endsWith(".") &&
    !azureDevOpsReserved.test(name)
  );
}
const terraformSettingsFields = z.strictObject({
  // Absent on settings recorded before Azure DevOps support: GitHub.
  provider: z.enum(repositoryProviders).optional(),
  // The GitHub owner or the Azure DevOps organization.
  owner: z.string().min(1).max(50),
  project: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(100),
  baseBranch: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[a-zA-Z0-9_/-][a-zA-Z0-9_/.-]*$/)
    .refine(
      (branch) =>
        !branch.includes("..") &&
        branch
          .split("/")
          .every(
            (part) =>
              part.length > 0 &&
              !part.startsWith(".") &&
              !part.endsWith(".lock"),
          ) &&
        !branch.endsWith("."),
    ),
  pathPattern: z
    .string()
    .max(240)
    .refine((pattern) => {
      const path = pattern.replaceAll("{subscriptionId}", "subscription");
      return (
        path === "." ||
        path.split("/").every((part) => /^[a-z0-9_-][a-z0-9_.-]*$/i.test(part))
      );
    }),
  contractVersion: z.literal(1).default(1),
  autoMerge: z.boolean().default(false),
  applyTimeoutMinutes: z.int().min(1).max(1440).default(120),
});
export const terraformSettings = terraformSettingsFields.superRefine(
  (settings, ctx) => {
    const azureDevOps = settings.provider === "AzureDevOps";
    const invalid = (field: string) => {
      ctx.addIssue({ code: "custom", path: [field], message: "Invalid" });
    };
    if (
      !(azureDevOps ? azureDevOpsOrganization : githubOwner).test(
        settings.owner,
      )
    )
      invalid("owner");
    if (azureDevOps) {
      if (
        settings.project === undefined ||
        !azureDevOpsName(settings.project, /[\\/:*?"'<>;#${},+=[\]|]/)
      )
        invalid("project");
      if (!azureDevOpsName(settings.name, /[\\/:*?"<>;#${},+=[\]|]/))
        invalid("name");
    } else {
      if (settings.project !== undefined) invalid("project");
      if (!githubName.test(settings.name)) invalid("name");
    }
  },
);
export type TerraformSettings = z.infer<typeof terraformSettings>;
export type RepositoryProvider = (typeof repositoryProviders)[number];

export function terraformRoot(pattern: string, subscription: string) {
  return pattern.replaceAll("{subscriptionId}", subscription);
}

type RepositoryIdentity = Pick<
  TerraformSettings,
  "provider" | "owner" | "project" | "name" | "baseBranch"
>;

/** Stored settings. A previous replica parses only the 040 shape of GitHub. */
export function storedTerraformSettings(settings: TerraformSettings) {
  if (settings.provider !== "GitHub") return settings;
  const stored = { ...settings };
  delete stored.provider;
  return stored;
}

/** The repository a pull request goes to. A GitHub repository keeps its 040 shape. */
export function terraformRepository(settings: RepositoryIdentity) {
  return {
    ...(settings.provider === "AzureDevOps" && {
      provider: settings.provider,
      ...(settings.project !== undefined && { project: settings.project }),
    }),
    owner: settings.owner,
    name: settings.name,
    baseBranch: settings.baseBranch,
  };
}

export function sameTerraformRepository(
  a: RepositoryIdentity,
  b: RepositoryIdentity,
) {
  return (
    (a.provider ?? "GitHub") === (b.provider ?? "GitHub") &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    (a.project ?? "").toLowerCase() === (b.project ?? "").toLowerCase() &&
    a.name.toLowerCase() === b.name.toLowerCase() &&
    a.baseBranch === b.baseBranch
  );
}

export const environmentInput = environmentFields
  .extend({
    deploymentMode: z.enum(["ARM", "Terraform"]),
    terraform: terraformSettings.optional(),
  })
  .refine(
    (input) =>
      (input.deploymentMode === "Terraform") === Boolean(input.terraform),
    {
      path: ["terraform"],
      error: "Terraform settings are required in Terraform mode only.",
    },
  );

export const flushConnectionInput = environmentFields
  .pick({ flushConnection: true })
  .required();

export const operationalDefaults = {
  driftPollMinutes: 5,
  automaticOverwrite: false,
  hitsWindowDays: 30,
  flushConnection: false,
};
export const environmentSettingsInput = environmentFields
  .pick({ asgPattern: true, nsgPattern: true, resourceGroupPattern: true })
  .extend({
    driftPollMinutes: z.int().min(1).max(1440),
    flushConnection: z.boolean(),
    automaticOverwrite: z.boolean(),
    hitsWindowDays: z.int().min(1).max(730),
    terraform: terraformSettingsFields
      .extend({
        autoMerge: z.boolean(),
        contractVersion: z.literal(1),
        applyTimeoutMinutes: z.int().min(1).max(1440),
      })
      .partial()
      .optional(),
  });
// History accepts previously recorded (including empty) inventories and selects only public fields.
export const recordedEnvironment = z.object({
  id: z.string(),
  name: z.string(),
  deploymentMode: z.enum(["ARM", "Terraform"]),
  terraform: terraformSettings.optional(),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("managementGroup"), groupId: z.string() }),
    z.object({
      kind: z.literal("subscriptions"),
      subscriptionIds: z.array(z.string()),
    }),
  ]),
  ...environmentSettingsInput.omit({ terraform: true }).shape,
});
export type EnvironmentSettings = z.infer<typeof environmentSettingsInput>;
export type EnvironmentScope = z.infer<typeof environmentScope>;
export type EnvironmentInput = z.infer<typeof environmentInput>;
export const roleCheck = z.object({
  scope: z.string(),
  role: z.enum(["Reader", "Writer", "ASG Writer"]),
  missing: z.array(z.string()),
  unverified: z.array(z.string()),
});
export const permissionCheck = z.object({
  checkedAt: z.iso.datetime(),
  inventory: z.enum(["verified", "unreadable", "overlap"]),
  roles: z.array(roleCheck),
});
export type RoleCheck = z.infer<typeof roleCheck>;
export type PermissionCheck = z.infer<typeof permissionCheck>;
export const environmentView = environmentFields.extend({
  deploymentMode: z.enum(["ARM", "Terraform"]),
  terraform: terraformSettings.optional(),
  terraformBootstrap: z
    .object({
      number: z.int(),
      url: z.url(),
      headSha: z.string(),
      state: z.string(),
      /** An earlier bootstrap merged without these files. */
      rejected: z
        .object({
          number: z.int(),
          url: z.url(),
          files: z.array(z.string()),
        })
        .optional(),
    })
    .optional(),
  repositoryAllowsAutoMerge: z.boolean().optional(),
  ...environmentSettingsInput.partial().pick({
    driftPollMinutes: true,
    automaticOverwrite: true,
    hitsWindowDays: true,
  }).shape,
  id: z.string(),
  subscriptionIds: z.array(subscriptionId),
  check: permissionCheck,
});
export type Environment = z.infer<typeof environmentView>;

export const armWriteTimeoutMs = 15_000;

export type ArmTarget =
  | { kind: "subnet"; nsgId: string | null }
  | {
      kind: "nsg";
      rules: unknown[];
      tags: Record<string, unknown>;
      flushConnection: boolean;
      location: string | null;
    }
  | { kind: "asg"; tags: Record<string, unknown>; location: string | null }
  | {
      /** Every IPv4 IP configuration holds exactly `asgs` out of `managed`.
       * IPv6 IP configurations hold none of `managed` (ADR 0006) and keep
       * their other ASGs (ADR 0024). Only the baseline of an Overwrite that
       * takes a Managed ASG off them again lists the ones they hold. */
      kind: "nic";
      asgs: string[];
      managed: string[];
      ipv6?: string[];
      /** Only in an Overwrite's baseline: Managed ASGs that only some IPv4
       * IP configurations hold. */
      partial?: string[];
    };

export type ArmBaseline =
  | ArmTarget
  | {
      kind: "adoptedNsg";
      recoveryMarkers?: Record<string, string>;
      rules: unknown[];
      subnetIds?: string[];
      nicIds?: string[];
    };

export interface PolicyFinding {
  assignmentId: string;
  displayName: string;
  effect: string;
  reason: string;
  ruleName: string | null;
}
