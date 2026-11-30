import type { Rule, RuleBase, ZoneSettings } from "@nsgfw/model";
import type { Direction, ServiceMatch } from "../types.js";

/** Normalized custom rule from the pinned snapshot. Azure defaults are implicit. */
export interface LegacyRule extends ServiceMatch {
  id: string;
  name: string;
  priority: number;
  direction: Direction;
  access: Rule["action"];
  source: readonly string[];
  destination: readonly string[];
  ipv6OnlyAsgMembership?: true;
  sourcePorts: ServiceMatch["destinationPorts"];
}

export interface ZoneImport {
  zoneId: string;
  nsg: { id: string; rules: readonly LegacyRule[] } | null;
  /** Effective custom matches when the snapshot pins ASG membership. */
  effectiveRules?: readonly LegacyRule[];
  preserveDefaults?: boolean;
  /** Deliberately omitted custom rows still participate in the legacy first-match baseline. */
  omitRuleIds?: readonly string[];
}

export interface ImportProvenance {
  zoneId: string;
  nsgId: string;
  nsgRuleId: string;
  name: string;
  priority: number;
  direction: Direction;
}

export interface TagMembership {
  address: string;
  tag: string;
}
export interface ImportFlowWitness {
  source: string;
  destination: string;
  protocol: Exclude<ServiceMatch["protocol"], "*"> | "Other";
  sourcePort: number;
  destinationPort: number;
  insideTags: TagMembership[];
  outsideTags: TagMembership[];
}

export type LegacyWinner =
  | (Pick<LegacyRule, "name" | "priority" | "access"> & {
      kind: "custom" | "azureDefault";
      id: string;
    })
  | { kind: "noNsg"; access: "allow" };

interface ExistingRuleChange {
  zoneId: string;
  nsgId: string | null;
  managedNsgId: string;
  direction: Direction;
  existingRuleId: string;
  previous: LegacyWinner;
  witness: ImportFlowWitness;
}

export type ImportNote =
  | (ExistingRuleChange & { code: "existingRuleOpens"; severity: "warning" })
  | (ExistingRuleChange & { code: "existingRuleCloses"; severity: "info" })
  | {
      severity: "blocking";
      code: "unsupportedMatch";
      origin: ImportProvenance;
      value: string;
    }
  | {
      severity: "info";
      code: "disjointOwnSide" | "platformAllow" | "redundantDenyAll";
      origin: ImportProvenance;
    }
  | {
      severity: "info";
      code: "vnetBinding";
      origin: ImportProvenance;
      objectId: string;
      vnetIds: string[];
    }
  | {
      severity: "warning";
      code:
        | "oneSidedVirtualNetwork"
        | "platformDeny"
        | "anyProtocolWithPorts"
        | "externalAsgIpv6Only";
      origin: ImportProvenance;
    }
  | {
      severity: "warning";
      code: "cycleClosure";
      denyRuleId: string;
      allowRuleId: string;
      zoneId: string;
      nsgId: string;
      direction: Direction;
      /** Geometric overlap that led to the reversal. Earlier matches can
       * exclude parts of this overlap. The witness proves the actual change. */
      intersection: MatchIntersection;
      witness: ImportFlowWitness;
    }
  | {
      severity: "info";
      code: "insideFolder";
      ruleId: string;
      folderId: string;
    };

/** The flow space common to both Rules. Tags remain symbolic. */
export interface MatchIntersection {
  source: string[][];
  destination: string[][];
  services: ServiceMatch[];
}

export interface ImportOptions {
  owner: Rule["owner"];
  /** IDs reserved by the caller for this proposal, in allocation order. */
  ruleIds: readonly string[] | (() => string);
  objectIds: readonly string[] | (() => string);
  /** Existing, contiguous Folder membership keyed by Rule ID. */
  folders?: ReadonlyMap<string, string>;
}

export interface ImportResult {
  /** A blocking note prevents applying a partial mapping. */
  ruleBase: RuleBase | null;
  provenance: { ruleId: string; origin: ImportProvenance }[];
  notes: ImportNote[];
  proposedDefaults: {
    zoneId: string;
    flags: ZoneSettings["inheritedDefaults"];
  }[];
}
