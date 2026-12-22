import type { Rule, RuleBase, RuleHit, TableAction } from "@nsgfw/model";
import { afterDraftWrite } from "./draft-events.js";
import { SessionRequestError } from "./session.js";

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
  if (!response.ok) throw new SessionRequestError(response.status);
  return response.json() as Promise<RuleWorkspace>;
}
/** What a 409 to a draft write says about its cause. Without one the token is
 * stale, and only then does reading the workspace again help. */
export async function writeConflict(
  response: Response,
): Promise<{ code?: string; reason?: string }> {
  return (
    ((await response.json().catch(() => null)) as {
      code?: string;
      reason?: string;
    } | null) ?? {}
  );
}
export function writeRule(
  rule: Rule,
  token: string,
  verb: "create" | "edit",
  after: string | undefined,
) {
  return fetch("/api/rules/" + encodeURIComponent(rule.id), {
    method: "PUT",
    headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ token, verb, rule, after }),
  }).then(afterDraftWrite);
}
/** The rows a Rule PUT wrote, sent instead of the workspace on request. */
export type WrittenRules = Pick<
  RuleWorkspace,
  "rules" | "ruleNumbers" | "totalRules" | "token" | "authorId" | "changeSet"
> &
  Required<Pick<RuleWorkspace, "folders" | "ruleFolders">> &
  Pick<RuleWorkspace, "folderPlacementNotices">;
/** Merges written rows into the workspace the write was based on. Undefined
 * when they do not fit it, for example in a scoped workspace. */
export function mergeWrittenRules(
  base: RuleWorkspace,
  written: WrittenRules,
): RuleWorkspace | undefined {
  if (base.scoped) return;
  const ids = new Set(written.rules.map((r) => r.id));
  const rules = base.rules.filter((r) => !ids.has(r.id));
  const placed = written.rules
    .map((rule) => ({ rule, number: written.ruleNumbers[rule.id] ?? 0 }))
    .sort((a, b) => a.number - b.number);
  for (const { rule, number } of placed) {
    if (number < 1 || number > rules.length + 1) return;
    rules.splice(number - 1, 0, rule);
  }
  if (rules.length !== written.totalRules) return;
  const ruleFolders = Object.fromEntries([
    ...Object.entries(base.ruleFolders ?? {}).filter(([id]) => !ids.has(id)),
    ...Object.entries(written.ruleFolders),
  ]);
  const next: RuleWorkspace = {
    ...base,
    rules,
    ruleNumbers: Object.fromEntries(rules.map((r, i) => [r.id, i + 1])),
    ruleFolders,
    folders: written.folders,
    ...(base.ruleHits && {
      ruleHits: {
        ...Object.fromEntries([...ids].map((id) => [id, null])),
        ...base.ruleHits,
      },
    }),
    totalRules: written.totalRules,
    token: written.token,
    authorId: written.authorId,
    changeSet: written.changeSet,
  };
  if (written.folderPlacementNotices)
    next.folderPlacementNotices = written.folderPlacementNotices;
  else delete next.folderPlacementNotices;
  return next;
}
/** The token and workspace after a successful Rule write sent with
 * `sentToken`. A minimal answer is merged into `base` when the write was based
 * on it; otherwise the workspace is read again. The workspace is undefined
 * when that read fails, and the token is still the written one. */
export async function writtenWorkspace(
  response: Response,
  base: RuleWorkspace,
  sentToken: string,
): Promise<{ token: string; workspace: RuleWorkspace | undefined }> {
  const body = (await response.json()) as RuleWorkspace | Partial<WrittenRules>;
  if ("zoneNames" in body) return { token: body.token, workspace: body };
  const written =
    response.headers.get("Preference-Applied") === "return=minimal" &&
    Array.isArray(body.rules) &&
    typeof body.token === "string"
      ? (body as WrittenRules)
      : undefined;
  const merged =
    written && base.token === sentToken
      ? mergeWrittenRules(base, written)
      : undefined;
  if (merged) return { token: merged.token, workspace: merged };
  try {
    const workspace = await readWorkspace();
    return { token: workspace.token, workspace };
  } catch (error) {
    if (typeof body.token !== "string") throw error;
    return { token: body.token, workspace: undefined };
  }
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
