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
  sourcePorts: ServiceMatch["destinationPorts"];
}

export interface ZoneImport {
  zoneId: string;
  nsg: { id: string; rules: readonly LegacyRule[] } | null;
  preserveDefaults?: boolean;
}

export interface ImportProvenance {
  zoneId: string;
  nsgId: string;
  nsgRuleId: string;
  name: string;
  priority: number;
  direction: Direction;
}

export type ImportNote =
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
      code: "oneSidedVirtualNetwork" | "platformDeny" | "anyProtocolWithPorts";
      origin: ImportProvenance;
    }
  | {
      severity: "warning";
      code: "cycleClosure";
      denyRuleId: string;
      allowRuleId: string;
      intersection: MatchIntersection;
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
  ruleIds: readonly string[];
  objectIds: readonly string[];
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
