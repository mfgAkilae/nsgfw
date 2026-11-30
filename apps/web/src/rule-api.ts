import type { Rule, RuleBase, RuleHit, TableAction } from "@nsgfw/model";
import { afterDraftWrite } from "./draft-events.js";

const rulesSearch = "#/rules?";
export function rulesLink(query: string) {
  return rulesSearch + new URLSearchParams({ q: query }).toString();
}
export function rulesQuery(hash: string) {
  return hash.startsWith(rulesSearch)
    ? (new URLSearchParams(hash.slice(rulesSearch.length)).get("q") ?? "")
    : "";
}

export type LibraryObject = RuleBase[
  "addresses" | "services" | "serviceGroups"][number];
export interface Option {
  id: string;
  name: string;
}
export interface Folder extends Option {
  position: number;
}
export type FolderTarget = { kind: "folder" | "rule"; id: string };
export type FolderAction =
  | { action: "create"; name: string; before?: FolderTarget }
  | { action: "rename"; id: string; name: string }
  | { action: "remove"; id: string }
  | { action: "move"; id: string; before?: FolderTarget }
  | {
      action: "place";
      ids: string[];
      folderId: string | null;
      before?: FolderTarget;
    }
  | { action: "view"; id: string; closed: boolean };
export interface RuleWorkspace {
  folders?: Folder[];
  ruleFolders?: Record<string, string>;
  closedFolders?: string[];
  folderPlacementNotices?: string[];
  rules: Rule[];
  ruleHits?: Record<string, RuleHit | null>;
  ruleNumbers: Record<string, number>;
  totalRules: number;
  scoped: boolean;
  throughChangeSet: string[];
  zoneNames: Option[];
  objects: LibraryObject[];
  zones: RuleBase["zones"];
  serviceTags: string[];
  externalAsgWarnings?: string[];
  /** The operator switch for automatic adoption and adoption in place. */
  asgAutoAdopt?: boolean;
  addresses: Option[];
  services: Option[];
  token: string;
  authorId: string;
  changeSet: {
    id: string;
    revision: number;
    baseVersion: number;
    changedObjectIds: string[];
    changedRuleIds: string[];
  } | null;
}
export interface FieldError {
  code: string;
  params: { path: (string | number)[] };
}
export async function readWorkspace(
  signal?: AbortSignal,
): Promise<RuleWorkspace> {
  const response = await fetch("/api/rule-base", {
    cache: "no-store",
    ...(signal && { signal }),
  });
  if (!response.ok) throw new Error("Workspace unavailable");
  return response.json() as Promise<RuleWorkspace>;
}
export function writeRule(
  rule: Rule,
  token: string,
  verb: "create" | "edit",
  after: string | undefined,
) {
  return fetch("/api/rules/" + encodeURIComponent(rule.id), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, verb, rule, after }),
  }).then(afterDraftWrite);
}
export function discardChangeSet(token: string) {
  return fetch("/api/change-sets/current", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  }).then(afterDraftWrite);
}

export function writeTableAction(action: TableAction, token: string) {
  return fetch("/api/rules/actions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...action, token }),
  }).then(afterDraftWrite);
}

export function writeFolderAction(action: FolderAction, token: string) {
  const view = action.action === "view";
  const response = fetch(view ? "/api/folders/view" : "/api/folders/actions", {
    method: view ? "PUT" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      view ? { id: action.id, closed: action.closed } : { ...action, token },
    ),
  });
  return view ? response : response.then(afterDraftWrite);
}
