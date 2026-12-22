import { z } from "zod";

const deploymentStatus = z.enum([
  "queued",
  "waiting",
  "running",
  "failed",
  "deployed",
  "superseded",
]);
const writeStatus = z.enum([
  "skipped",
  "pending",
  "inflight",
  "uncertain",
  "confirmed",
  "failed",
  "superseded",
]);
const badge = z.object({
  environmentId: z.string(),
  environmentName: z.string(),
  status: deploymentStatus,
});
const summary = badge.extend({
  version: z.int(),
  error: z.string().nullable(),
  description: z.string(),
  actor: z.string(),
  committedAt: z.string(),
  totalWrites: z.int(),
  confirmedWrites: z.int(),
  overwriteId: z.string().nullable().optional(),
});
const environment = z.object({
  environmentId: z.string(),
  environmentName: z.string(),
  deploymentMode: z.string(),
  latest: summary.nullable(),
});
const dependency = z.object({
  version: z.int().optional(),
  // A predecessor outside the viewer's Scope still carries its Settle time.
  id: z.string().nullable(),
  environmentId: z.string().nullable(),
  resourceId: z.string().nullable(),
  status: writeStatus.nullable(),
  seconds: z.int(),
});
const wait = z.object({
  environmentId: z.string().nullish(),
  resourceId: z.string().nullable(),
  version: z.int().nullable(),
  kind: z.enum(["succeeded", "settle", "privateEndpointSettle"]),
  seconds: z.int(),
  readyAt: z.string().nullable(),
  error: z.string().nullable(),
  // Issue 245: the other Environment confirmed this network interface with
  // another target. API replicas before it omit it.
  reason: z.enum(["target"]).optional(),
  crossings: z.array(
    z.object({
      sourceZone: z.string(),
      destinationZone: z.string(),
      source: z.string(),
      destination: z.string(),
      protocol: z.string(),
      destinationPort: z.int(),
    }),
  ),
});
const writeKind = z.enum([
  "createNsg",
  "updateNsg",
  "deleteNsg",
  "associateSubnet",
  "createAsg",
  "deleteAsg",
  "updateNic",
  // Issue 221: a member-step barrier, written by no ARM request.
  "memberBarrier",
]);
const write = z.object({
  id: z.string(),
  position: z.int(),
  resourceId: z.string(),
  kind: writeKind,
  status: writeStatus,
  error: z.string().nullable(),
  attempts: z.int(),
  confirmedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  canRetry: z.boolean(),
  dependencies: z.array(dependency),
  // API replicas before migration 020 omit waits.
  waits: z.array(wait).optional(),
  waitingWrites: z
    .array(
      z.object({
        environmentId: z.string(),
        version: z.int(),
        resourceId: z.string(),
        // API replicas before issue 221 omit it.
        kind: writeKind.optional(),
        // Issue 235: why this write holds a confirmed member-step barrier
        // again. API replicas before it omit it.
        reason: z.enum(["handover", "write", "drift", "target"]).optional(),
      }),
    )
    .optional(),
});
const memberStepFlow = z.object({
  step: z.int(),
  nics: z.array(
    z.object({ id: z.string(), environmentId: z.string(), vnetId: z.string() }),
  ),
  atoms: z.array(
    z.object({ nicId: z.string(), asg: z.string(), join: z.boolean() }),
  ),
  witness: z
    .object({
      source: z.string(),
      destination: z.string(),
      protocol: z.string(),
      sourcePort: z.int(),
      destinationPort: z.int(),
      tags: z.array(
        z.object({
          nsgId: z.string(),
          endpoint: z.string(),
          tag: z.string(),
          inside: z.boolean(),
        }),
      ),
    })
    .nullable(),
});
export const deploymentDetailSchema = summary.extend({
  terraformPullRequests: z
    .array(
      z.object({
        position: z.int(),
        number: z.int(),
        url: z.url(),
        status: z.enum([
          "open",
          "merged",
          "closed",
          "observed",
          "applyTimeout",
        ]),
        autoMerge: z.boolean(),
        // API replicas before migration 045 omit the provider: GitHub.
        provider: z.enum(["GitHub", "AzureDevOps"]).optional(),
        rejectedByPolicy: z.boolean().optional(),
        // Merged with a head or files the step did not publish.
        foreignMerge: z.boolean().optional(),
        // Merged during Recovery mode; the apply shows as Drift.
        recoveryMerge: z.boolean().optional(),
      }),
    )
    .optional(),
  canRetry: z.boolean(),
  retryQueued: z.boolean(),
  planVersion: z.int().nullish(),
  // The flows of a member step the Deployment could not order, in Scope.
  memberSteps: z
    .object({ limit: z.boolean(), flows: z.array(memberStepFlow) })
    .nullish(),
  writes: z.array(write),
});
export const deploymentHistorySchema = z.array(summary);
export const deploymentOverviewSchema = z.array(environment);

export type DeploymentStatus = z.infer<typeof deploymentStatus>;
export type WriteStatus = z.infer<typeof writeStatus>;
export type DeploymentBadge = z.infer<typeof badge>;
export type DeploymentSummary = z.infer<typeof summary>;
export type DeploymentEnvironment = z.infer<typeof environment>;
export type DeploymentDependency = z.infer<typeof dependency>;
export type DeploymentWait = z.infer<typeof wait>;
export type DeploymentWrite = z.infer<typeof write>;
export type DeploymentDetail = z.infer<typeof deploymentDetailSchema>;

const driftDifference = z.object({
  field: z.string(),
  deployed: z.string(),
  azure: z.string(),
});
export const driftReportSchema = z.object({
  overwriteMode: z.enum(["held", "normal", "recovery"]).optional(),
  recoverySince: z.string().optional(),
  unavailable: z.array(
    z.object({ environmentId: z.string(), environmentName: z.string() }),
  ),
  resources: z.array(
    z.object({
      environmentId: z.string(),
      environmentName: z.string(),
      resourceId: z.string(),
      kind: z.enum(["nsg", "subnet", "asg", "nic"]),
      deploymentMode: z.enum(["ARM", "Terraform"]),
      canResolve: z.boolean().optional(),
      /** The network interfaces whose membership the Overwrite restores. */
      overwrites: z.array(z.string()).optional(),
      /** A deleted network interface that the newest Version still pins. */
      deleted: z.boolean().optional(),
      /** An interface of a uniform scale set or AKS node pool. Only the
       * owner of the scale set can take it out of the Managed ASG. */
      scaleSet: z.boolean().optional(),
      /** A Managed ASG adopted in place that someone else marked before the
       * tool did: only a Handover takes it over. */
      handover: z.boolean().optional(),
      /** The Overwrite writes a Managed ASG that an External ASG object also
       * references: it pauses until one of the Objects changes. */
      asgPair: z.boolean().optional(),
      flowPreview: z
        .array(z.object({ opens: z.boolean(), flow: z.string() }))
        .optional(),
      zones: z.array(z.string()),
      detectedAt: z.string(),
      checkedAt: z.string(),
      source: z.enum(["poll", "reconcile"]),
      differences: z.array(driftDifference),
    }),
  ),
  // Terraform root modules: Drift is resolved through the repository.
  terraform: z
    .array(
      z.object({
        environmentId: z.string(),
        environmentName: z.string(),
        root: z.string(),
        path: z.string(),
        revision: z.string().nullable(),
        writtenAt: z.string().nullable(),
        observedAt: z.string().nullable(),
        checkedAt: z.string().nullable(),
        unavailable: z.boolean(),
        handEdit: z
          .object({
            commit: z.string().nullable(),
            author: z.string().nullable(),
            committedAt: z.string().nullable(),
            detectedAt: z.string(),
            missing: z.boolean(),
            resources: z.array(z.string()),
          })
          .nullable(),
        resources: z.array(z.string()),
        zones: z.array(z.string()),
        canOverwrite: z.boolean(),
        reviewed: z.string(),
        overwrite: z
          .object({
            status: z.enum([
              "queued",
              "publishing",
              "open",
              "merged",
              "observed",
              "applyTimeout",
              "closed",
              "failed",
            ]),
            requestedAt: z.string(),
            actor: z.string().nullable(),
            number: z.int().nullable(),
            url: z.string().nullable(),
            error: z.string().nullable(),
          })
          .nullable(),
      }),
    )
    .optional(),
});
export const terraformContractFileSchema = z.object({
  path: z.string(),
  root: z.string(),
  revision: z.string().nullable(),
  writtenAt: z.string().nullable(),
  observedAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
  handEdit: z
    .object({
      commit: z.string().nullable(),
      author: z.string().nullable(),
      committedAt: z.string().nullable(),
      detectedAt: z.string(),
      missing: z.boolean(),
    })
    .nullable(),
});
export const terraformCommitRootSchema = z.object({
  environmentId: z.string(),
  environmentName: z.string(),
  root: z.string(),
  path: z.string().nullable(),
  reviewed: z.string().nullable(),
  handEdit: z.boolean(),
  drift: z.int(),
  open: z.boolean(),
  outsideZones: z.boolean().optional(),
  confirmationForbidden: z.boolean().optional(),
});
export type TerraformContractFile = z.infer<typeof terraformContractFileSchema>;
export type TerraformCommitRootView = z.infer<typeof terraformCommitRootSchema>;
export type DriftDifference = z.infer<typeof driftDifference>;
export type DriftReport = z.infer<typeof driftReportSchema>;
export type TerraformDriftRoot = NonNullable<DriftReport["terraform"]>[number];
