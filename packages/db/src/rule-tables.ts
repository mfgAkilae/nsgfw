import type { ColumnType, Generated, JSONColumnType } from "kysely";
import type { Rule } from "@nsgfw/model";

export interface RuleTables {
  rule_base_value: {
    kind:
      | "rule"
      | "zone"
      | "address"
      | "managedAddress"
      | "service"
      | "serviceGroup"
      | "folder"
      | "placement";
    id: string;
    first_version: number;
    end_version: number | null;
    value: JSONColumnType<Record<string, unknown>>;
    managed_asg: JSONColumnType<
      Record<string, unknown> | null,
      string | null | undefined,
      string | null
    >;
  };
  rule_base_version: { number: number };
  version_fact: {
    kind: string;
    id: string;
    first_version: number;
    end_version: number | null;
    value: ColumnType<unknown, string, string>;
  };
  change_set: {
    id: Generated<string>;
    tenant_id: string;
    owner_id: string;
    base_version: number;
    revision: Generated<number>;
    discarded: Generated<boolean>;
    description: Generated<string>;
    ticket: Generated<string>;
    history_action: "restore" | "revert" | null;
    history_version: number | null;
    rebase_positions: JSONColumnType<
      import("./rebase-rules.js").PositionEvidence[],
      string | undefined
    >;
  };
  current_change_set: {
    tenant_id: string;
    owner_id: string;
    set_id: string | null;
    token: Generated<string>;
  };
  rule_operation: {
    set_id: string;
    revision: number;
    rule_id: string;
    author_tenant: string;
    author_id: string;
    verb: "create" | "edit" | "move" | "delete";
    folder_layout: Generated<boolean>;
    placement_folder_id: string | null;
    placement_folder_lost: boolean | null;
    value: JSONColumnType<Rule>;
    previous_id: string | null;
    next_id: string | null;
  };
}
