import { z } from "zod";

const deploymentStatus = z.enum([
  "queued",
  "running",
  "failed",
  "deployed",
  "superseded",
]);
const writeStatus = z.enum([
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
});
const environment = z.object({
  environmentId: z.string(),
  environmentName: z.string(),
  deploymentMode: z.string(),
  latest: summary.nullable(),
});
const dependency = z.object({
  // A predecessor outside the viewer's Scope still carries its Settle time.
  id: z.string().nullable(),
  environmentId: z.string().nullable(),
  resourceId: z.string().nullable(),
  status: writeStatus.nullable(),
  seconds: z.int(),
});
const write = z.object({
  id: z.string(),
  position: z.int(),
  resourceId: z.string(),
  kind: z.enum(["createNsg", "updateNsg", "deleteNsg", "associateSubnet"]),
  status: writeStatus,
  error: z.string().nullable(),
  attempts: z.int(),
  confirmedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  canRetry: z.boolean(),
  dependencies: z.array(dependency),
});
export const deploymentDetailSchema = summary.extend({
  canRetry: z.boolean(),
  retryQueued: z.boolean(),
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
export type DeploymentWrite = z.infer<typeof write>;
export type DeploymentDetail = z.infer<typeof deploymentDetailSchema>;
