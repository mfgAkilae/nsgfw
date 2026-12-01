export type * from "./flows.js";
export { transportProtocol } from "./flows.js";
import { z } from "zod";
import { ruleBaseFields, type RuleBase, type Zone } from "./schemas.js";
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
/** As validateRuleBase, for input whose Zones each parse unchanged with zoneSchema. */
export function validateRuleBaseWithCheckedZones(
  input: unknown,
): ValidationResult<RuleBase> {
  const result = checkedZonesSchema.safeParse(input);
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
