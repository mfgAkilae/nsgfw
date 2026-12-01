export type * from "./flows.js";
export { transportProtocol } from "./flows.js";
import { z } from "zod";
import {
  ruleBaseFields,
  zoneSchema,
  type RuleBase,
  type Zone,
} from "./schemas.js";
import { checkReferences } from "./references.js";
import type { RelationCode } from "./references.js";

export {
  anyAddress,
  anyService,
  addressObjectSchema,
  addressGroupSchema,
  serviceObjectSchema,
  serviceGroupSchema,
  portRangeSchema,
  zoneSchema,
  zoneSettingsSchema,
  ruleSchema,
  defaultInternalAddressSpace,
} from "./schemas.js";
export type {
  Rule,
  Zone,
  ZoneSettings,
  RuleBase,
  AddressObject,
  Workload,
  AddressGroup,
  ServiceObject,
  ServiceGroup,
} from "./schemas.js";

function relations(base: RuleBase, ctx: z.RefinementCtx) {
  checkReferences(base, (code, path, value) => {
    ctx.addIssue({ code: "custom", path, params: { modelCode: code, value } });
  });
}
export const ruleBaseSchema = ruleBaseFields.superRefine(relations);
// Each Zone already parsed unchanged with zoneSchema, so it adds no issue.
const checkedZonesSchema = ruleBaseFields
  .extend({ zones: z.array(z.custom<Zone>()) })
  .superRefine(relations);

export type ModelErrorCode =
  | RelationCode
  | "invalidField"
  | "unknownField"
  | "emptySelection"
  | "invalidAddress"
  | "invalidPrefix"
  | "invalidDate"
  | "invalidPort"
  | "reversedPortRange"
  | "extraPrefixInSubnet";

export interface ModelError {
  code: ModelErrorCode;
  params: { path: (string | number)[]; value?: string };
}
export type ValidationResult<T> =
  { ok: true; data: T } | { ok: false; errors: ModelError[] };

function modelErrors(issue: z.core.$ZodIssue): ModelError[] {
  const path = issue.path.map((key) =>
    typeof key === "symbol" ? String(key) : key,
  );
  const field = path.at(-1);
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      code: "unknownField",
      params: { path: [...path, key] },
    }));
  }
  if (issue.code === "custom" && issue.params?.modelCode) {
    // Only refinements in these package-owned schemas set modelCode.
    const code = issue.params.modelCode as ModelErrorCode;
    const value: unknown = issue.params.value;
    return [
      { code, params: typeof value === "string" ? { path, value } : { path } },
    ];
  }
  let code: ModelErrorCode = "invalidField";
  if (field === "address") code = "invalidAddress";
  else if (
    field === "prefix" ||
    (typeof field === "number" &&
      ["prefixes", "extraPrefixes", "internalAddressSpace"].includes(
        String(path.at(-2)),
      ))
  )
    code = "invalidPrefix";
  else if (field === "expiryDate") code = "invalidDate";
  else if (field === "from" || field === "to") code = "invalidPort";
  else if (issue.code === "too_small" && issue.origin === "array")
    code = "emptySelection";
  return [{ code, params: { path } }];
}

export function validateRuleBase(input: unknown): ValidationResult<RuleBase> {
  const result = ruleBaseSchema.safeParse(input);
  return result.success
    ? { ok: true, data: result.data }
    : { ok: false, errors: result.error.issues.flatMap(modelErrors) };
}
function isFrozenJson(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  return Object.isFrozen(value) && Object.values(value).every(isFrozenJson);
}
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (
    Array.isArray(a) !== Array.isArray(b) ||
    Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)
  )
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        sameJson(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
    )
  );
}
// A deeply frozen Zone cannot change, so its zoneSchema result holds.
const checkedZones = new WeakSet<object>(),
  rejectedZones = new WeakSet<object>();
function checkedZone(zone: unknown) {
  if (zone === null || typeof zone !== "object") return false;
  if (checkedZones.has(zone)) return true;
  if (rejectedZones.has(zone) || !isFrozenJson(zone)) return false;
  const result = zoneSchema.safeParse(zone);
  const checked = result.success && sameJson(result.data, zone);
  (checked ? checkedZones : rejectedZones).add(zone);
  return checked;
}
/** As validateRuleBase. Skips the Zone parse when every Zone is deeply frozen
 * and already parsed unchanged with zoneSchema. */
export function validateRuleBaseReusingFrozenZones(
  input: unknown,
): ValidationResult<RuleBase> {
  const zones =
    input !== null && typeof input === "object" && "zones" in input
      ? input.zones
      : undefined;
  const result = (
    Array.isArray(zones) && zones.every(checkedZone)
      ? checkedZonesSchema
      : ruleBaseSchema
  ).safeParse(input);
  return result.success
    ? { ok: true, data: result.data }
    : { ok: false, errors: result.error.issues.flatMap(modelErrors) };
}
/** Parse Rules using an already normalized catalog and the full relationship checks. */
export function rulesAgainstCatalog(catalog: Omit<RuleBase, "rules">) {
  const schema = ruleBaseFields
    .pick({ rules: true })
    .superRefine(({ rules }, ctx) => {
      checkReferences({ ...catalog, rules }, (code, path, value) => {
        ctx.addIssue({
          code: "custom",
          path,
          params: { modelCode: code, value },
        });
      });
    });
  return {
    parse: (rules: unknown[]) => schema.parse({ rules }).rules,
    validate(rules: unknown[]): ValidationResult<RuleBase["rules"]> {
      const result = schema.safeParse({ rules });
      return result.success
        ? { ok: true, data: result.data.rules }
        : { ok: false, errors: result.error.issues.flatMap(modelErrors) };
    },
  };
}

export type { TableAction } from "./rule-action.js";
export type {
  AdminLayerRule,
  AvnmApplicability,
  LayerAddress,
  LayerRead,
  LayerRule,
  NicLayerFacts,
  ZoneSecurityLayers,
} from "./security-layers.js";

export type { AuditEvent, AuditEntry, AuditChainHealth } from "./audit.js";
export {
  versionSettingsSchema,
  instanceSettingsInput,
  type InstanceSettings,
} from "./version-settings.js";
export {
  toolPathsSchema,
  adminToolPathsSchema,
  type ToolPath,
} from "./tool-paths.js";
export {
  parseAddress,
  parseCidr,
  networkAddress,
  sameIpFamily,
} from "./ip-literal.js";
export type {
  WriterSource,
  WriterTarget,
  WriterFinding,
  WriterObservation,
  ReadWriterEvidence,
  ReadRepositoryWriters,
  HandoverEvidence,
  HandoverConfirmation,
  HandoverReview,
} from "./handover.js";
