import { setTimeout as delay } from "node:timers/promises";
import type { PullRequest, Repository, RepositoryWriter } from "./index.js";
import { blobId, ForeignBranch, UnverifiableRevision } from "./index.js";

/** Azure DevOps Services REST API 7.1, authenticated as the Tool identity. */
const apiVersion = "7.1";
const scope = "499b84ac-1321-427f-aa17-267ca6975798/.default";
const mergeTypePolicy = "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab";
const noIdentity = "00000000-0000-0000-0000-000000000000";
// A longer throttle holds the caller's transaction too long. Its next cycle retries.
const throttleWaitMs = 5_000;

interface AzureDevOpsOptions {
  credential: {
    getToken(scope: string): Promise<{ token: string } | null>;
  };
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}

export class AzureDevOpsError extends Error {
  constructor(readonly status: number) {
    super("Azure DevOps request failed (" + String(status) + ")");
  }
}

interface AzureDevOpsPull {
  pullRequestId: number;
  status: string;
  mergeStatus?: string;
  isDraft?: boolean;
  closedDate?: string;
  sourceRefName?: string;
  lastMergeSourceCommit?: { commitId?: string };
  lastMergeCommit?: { commitId?: string };
  autoCompleteSetBy?: { id?: string } | null;
}

interface TreeEntry {
  type: string;
  mode: string;
  objectId: string;
}

interface Policy {
  isEnabled?: boolean;
  isBlocking?: boolean;
  isDeleted?: boolean;
  type?: { id?: string };
  settings?: Partial<
    Record<
      | "allowSquash"
      | "allowNoFastForward"
      | "allowRebase"
      | "allowRebaseMerge"
      | "useSquashMerge",
      boolean
    >
  >;
}

// GitHub's preference order: squash, merge commit, rebase.
const strategies = [
  ["squash", "allowSquash"],
  ["noFastForward", "allowNoFastForward"],
  ["rebase", "allowRebase"],
  ["rebaseMerge", "allowRebaseMerge"],
] as const;

function allowedStrategies(policy: Policy) {
  const settings = policy.settings ?? {};
  if (strategies.some(([, flag]) => settings[flag] !== undefined))
    return strategies.filter(([, flag]) => settings[flag] === true);
  // Policies saved before the merge type flags existed.
  return strategies.filter(([strategy]) =>
    settings.useSquashMerge
      ? strategy === "squash"
      : strategy === "noFastForward",
  );
}

const encode = encodeURIComponent;
const isSha = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

function projectPath(repository: Repository) {
  if (!repository.project)
    throw new Error("An Azure DevOps repository requires a project");
  return (
    "https://dev.azure.com/" +
    encode(repository.owner) +
    "/" +
    encode(repository.project)
  );
}

function head(pull: AzureDevOpsPull) {
  const sha = pull.lastMergeSourceCommit?.commitId;
  return isSha(sha) ? sha : undefined;
}

function retryDelay(value: string | null) {
  if (value === null) return undefined;
  const ms = /^\d+$/.test(value.trim())
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

function autoCompleting(pull: AzureDevOpsPull) {
  const id = pull.autoCompleteSetBy?.id;
  return Boolean(id && id !== noIdentity);
}

function view(repository: Repository, pull: AzureDevOpsPull): PullRequest {
  const headSha = head(pull);
  if (!headSha) throw new Error("Azure DevOps pull request has no head");
  const state =
    pull.status === "completed"
      ? "merged"
      : pull.status === "active"
        ? "open"
        : pull.status === "abandoned"
          ? "closed"
          : undefined;
  if (!state) throw new Error("Unknown Azure DevOps pull request status");
  const mergeSha = pull.lastMergeCommit?.commitId;
  return {
    number: pull.pullRequestId,
    url:
      projectPath(repository) +
      "/_git/" +
      encode(repository.name) +
      "/pullrequest/" +
      String(pull.pullRequestId),
    headSha,
    ...(state === "merged" && isSha(mergeSha) && { mergeSha }),
    ...(state === "merged" && pull.closedDate && { mergedAt: pull.closedDate }),
    state,
    ...(state === "open" &&
      pull.mergeStatus === "rejectedByPolicy" && {
        rejectedByPolicy: true as const,
      }),
  };
}

export function azureDevOps(options: AzureDevOpsOptions): RepositoryWriter {
  const http = options.fetch ?? fetch;
  const sleep = options.sleep ?? delay;
  const identities = new Map<string, Promise<string>>();

  async function send(
    target: URL,
    method = "GET",
    body?: unknown,
    accept = "application/json",
  ) {
    const access = await options.credential.getToken(scope);
    if (!access) throw new Error("Azure DevOps credential unavailable");
    const request = () =>
      http(target, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer " + access.token,
          accept,
          "content-type": "application/json",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    let response = await request();
    if (response.status === 429) {
      const wait = retryDelay(response.headers.get("retry-after"));
      if (wait !== undefined && wait <= throttleWaitMs) {
        await response.body?.cancel();
        await sleep(wait);
        response = await request();
      }
    }
    // Azure DevOps answers an unauthenticated request with 203 and a sign-in page.
    if (!response.ok || response.status === 203)
      throw new AzureDevOpsError(response.status);
    return response;
  }

  async function json<T>(target: URL, method?: string, body?: unknown) {
    return (await (await send(target, method, body)).json()) as T;
  }

  function api(
    repository: Repository,
    path: string,
    query: Record<string, string> = {},
  ) {
    const target = new URL(
      projectPath(repository) +
        "/_apis/git/repositories/" +
        encode(repository.name) +
        (path ? "/" + path : ""),
    );
    for (const [key, value] of Object.entries(query))
      target.searchParams.set(key, value);
    target.searchParams.set("api-version", apiVersion);
    return target;
  }

  async function branchHead(repository: Repository, branch: string) {
    const target = api(repository, "refs", {
      filter: "heads/" + branch,
      $top: "1000",
    });
    for (let page = 0; page < 20; page++) {
      const response = await send(target);
      const refs = (await response.json()) as {
        value?: { name: string; objectId: string }[];
      };
      // The filter matches by prefix.
      const ref = refs.value?.find(
        (entry) => entry.name === "refs/heads/" + branch,
      );
      if (ref) {
        if (!isSha(ref.objectId))
          throw new Error("Invalid Azure DevOps branch revision");
        return ref.objectId;
      }
      const next = response.headers.get("x-ms-continuationtoken");
      if (!next) return undefined;
      target.searchParams.set("continuationToken", next);
    }
    throw new Error("Too many Azure DevOps branches");
  }

  async function baseSha(repository: Repository) {
    const sha = await branchHead(repository, repository.baseBranch);
    if (!sha) throw new Error("Invalid base branch revision");
    return sha;
  }

  function commit(repository: Repository, sha: string) {
    return json<{ treeId: string; parents: string[]; comment: string }>(
      api(repository, "commits/" + sha),
    );
  }

  async function tree(repository: Repository, sha: string, strict = true) {
    const { treeId } = await commit(repository, sha);
    if (!isSha(treeId)) throw new Error("Invalid repository tree");
    const listing = await json<{
      treeEntries?: {
        relativePath?: unknown;
        mode?: unknown;
        gitObjectType?: unknown;
        objectId?: unknown;
      }[];
    }>(api(repository, "trees/" + treeId, { recursive: "true" }));
    if (!Array.isArray(listing.treeEntries))
      throw new Error("Repository file listing is incomplete");
    const entries = new Map<string, TreeEntry>();
    for (const entry of listing.treeEntries) {
      const { relativePath: path, mode, gitObjectType: type } = entry;
      if (
        typeof path !== "string" ||
        typeof mode !== "string" ||
        typeof type !== "string" ||
        !isSha(entry.objectId) ||
        !path
          .split("/")
          .every((part) => part && part !== "." && part !== "..") ||
        entries.has(path) ||
        (strict &&
          ((type !== "blob" && type !== "tree") ||
            (type === "blob" &&
              !["100644", "100755", "120000"].includes(mode)) ||
            (mode === "120000" && /\.tf(?:\.json)?$/.test(path))))
      )
        throw new Error("Repository file listing is incomplete");
      entries.set(path, { type, mode, objectId: entry.objectId });
    }
    return entries;
  }

  function files(entries: Map<string, TreeEntry>) {
    return new Map([...entries].filter(([, entry]) => entry.type !== "tree"));
  }

  async function pull(repository: Repository, number: number) {
    return json<AzureDevOpsPull>(
      api(repository, "pullrequests/" + String(number)),
    );
  }

  async function find(repository: Repository, branch: string) {
    const matches = await json<{ value: AzureDevOpsPull[] }>(
      api(repository, "pullrequests", {
        "searchCriteria.sourceRefName": "refs/heads/" + branch,
        "searchCriteria.targetRefName": "refs/heads/" + repository.baseBranch,
        "searchCriteria.status": "all",
      }),
    );
    const latest = Math.max(
      ...matches.value.map((match) => match.pullRequestId),
    );
    return Number.isInteger(latest) ? pull(repository, latest) : null;
  }

  async function repositoryId(repository: Repository) {
    const info = await json<{ id?: unknown; isDisabled?: boolean }>(
      api(repository, ""),
    );
    if (typeof info.id !== "string" || info.isDisabled)
      throw new Error("Azure DevOps repository is unavailable");
    return info.id;
  }

  async function branchPolicies(repository: Repository) {
    const target = new URL(
      projectPath(repository) + "/_apis/git/policy/configurations",
    );
    target.searchParams.set("repositoryId", await repositoryId(repository));
    target.searchParams.set("refName", "refs/heads/" + repository.baseBranch);
    target.searchParams.set("api-version", apiVersion);
    const policies: Policy[] = [];
    for (let page = 0; page < 20; page++) {
      const response = await send(target);
      const body = (await response.json()) as { value?: Policy[] } | Policy[];
      policies.push(...(Array.isArray(body) ? body : (body.value ?? [])));
      const next = response.headers.get("x-ms-continuationtoken");
      if (!next)
        return policies.filter(
          (policy) => policy.isEnabled && !policy.isDeleted,
        );
      target.searchParams.set("continuationToken", next);
    }
    throw new Error("Too many Azure DevOps branch policies");
  }

  function identity(repository: Repository) {
    const key = repository.owner.toLowerCase();
    const cached = identities.get(key);
    if (cached) return cached;
    const pending = json<{ authenticatedUser?: { id?: unknown } }>(
      new URL(
        "https://dev.azure.com/" +
          encode(repository.owner) +
          "/_apis/connectionData",
      ),
    ).then(({ authenticatedUser }) => {
      const id = authenticatedUser?.id;
      if (typeof id !== "string" || !id || id === noIdentity)
        throw new Error("Azure DevOps did not identify the Tool identity");
      return id;
    });
    identities.set(key, pending);
    pending.catch(() => {
      if (identities.get(key) === pending) identities.delete(key);
    });
    return pending;
  }

  async function update(
    repository: Repository,
    number: number,
    body: object,
    refused: (status: number) => boolean = (status) =>
      status === 409 || status === 412,
  ) {
    try {
      await json(
        api(repository, "pullrequests/" + String(number)),
        "PATCH",
        body,
      );
      return true;
    } catch (error) {
      if (error instanceof AzureDevOpsError && refused(error.status))
        return false;
      throw error;
    }
  }

  // lastMergeSourceCommit trails a push to the source branch.
  async function sourceMoved(
    repository: Repository,
    pull: AzureDevOpsPull,
    expectedHead: string,
  ) {
    const source = pull.sourceRefName;
    return (
      !source?.startsWith("refs/heads/") ||
      (await branchHead(repository, source.slice("refs/heads/".length))) !==
        expectedHead
    );
  }

  function waiting(pull: AzureDevOpsPull, expectedHead: string) {
    return (
      pull.status === "active" &&
      !pull.isDraft &&
      !autoCompleting(pull) &&
      head(pull) === expectedHead &&
      !["conflicts", "failure", "rejectedByPolicy"].includes(
        pull.mergeStatus ?? "",
      )
    );
  }

  return {
    async baseRevision(repository) {
      return baseSha(repository);
    },
    async listFiles(repository, revision) {
      if (revision !== undefined && !isSha(revision))
        throw new Error("Invalid repository revision");
      const entries = await tree(
        repository,
        revision ?? (await baseSha(repository)),
        revision !== undefined,
      );
      return [...entries]
        .filter(([, entry]) => entry.type === "blob" && entry.mode !== "120000")
        .map(([path]) => path)
        .sort();
    },
    async readFile(repository, path, revision) {
      if (revision !== undefined && !isSha(revision))
        throw new Error("Invalid repository revision");
      try {
        const response = await send(
          api(repository, "items", {
            path: "/" + path,
            "versionDescriptor.version": revision ?? repository.baseBranch,
            "versionDescriptor.versionType": revision ? "commit" : "branch",
          }),
          "GET",
          undefined,
          "application/octet-stream",
        );
        const bytes = new Uint8Array(await response.arrayBuffer());
        return revision
          ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
          : Buffer.from(bytes).toString("utf8");
      } catch (error) {
        if (error instanceof AzureDevOpsError && error.status === 404)
          return null;
        throw error;
      }
    },
    async lastCommit(repository, path, revision) {
      if (revision !== undefined && !isSha(revision))
        throw new Error("Invalid repository revision");
      const listing = await json<{
        value?: {
          commitId?: unknown;
          author?: { name?: string; date?: string } | null;
          committer?: { date?: string } | null;
        }[];
      }>(
        api(repository, "commits", {
          "searchCriteria.itemPath": "/" + path,
          "searchCriteria.itemVersion.version":
            revision ?? repository.baseBranch,
          "searchCriteria.itemVersion.versionType": revision
            ? "commit"
            : "branch",
          "searchCriteria.$top": "1",
        }),
      );
      if (!Array.isArray(listing.value))
        throw new Error("Invalid Azure DevOps commit listing");
      const [latest] = listing.value;
      if (!latest) return null;
      if (!isSha(latest.commitId)) throw new Error("Invalid repository commit");
      return {
        sha: latest.commitId,
        author: latest.author?.name ?? null,
        committedAt: latest.committer?.date ?? latest.author?.date ?? null,
      };
    },
    async allowsAutoMerge(repository) {
      // Azure DevOps offers auto-complete on every repository.
      await repositoryId(repository);
      await baseSha(repository);
      return true;
    },
    async publish(repository, change) {
      const branchRef = "refs/heads/" + change.branch;

      function kept(path: string, prior: TreeEntry | undefined) {
        if (!prior || !change.addOnly) return false;
        const replaced = change.replaces?.get(path);
        return (
          replaced === undefined ||
          prior.mode !== "100644" ||
          prior.objectId !== blobId(replaced)
        );
      }

      function expected(before: Map<string, TreeEntry>) {
        const after = files(before);
        for (const [path, content] of change.files) {
          if (kept(path, before.get(path))) continue;
          after.set(path, {
            type: "blob",
            mode: "100644",
            objectId: blobId(content),
          });
        }
        return after;
      }

      async function verifyHead(sha: string, existing?: AzureDevOpsPull) {
        const foreign = () =>
          new ForeignBranch(existing && view(repository, existing));
        const revision = await commit(repository, sha);
        const parent = revision.parents[0];
        if (
          revision.comment !== change.title ||
          revision.parents.length !== 1 ||
          !isSha(parent)
        )
          throw foreign();
        const target = expected(await tree(repository, parent, false));
        const actual = files(await tree(repository, sha, false));
        if (
          actual.size !== target.size ||
          [...target].some(([path, entry]) => {
            const found = actual.get(path);
            return (
              found?.objectId !== entry.objectId ||
              found.mode !== entry.mode ||
              found.type !== entry.type
            );
          })
        )
          throw foreign();
      }

      const existing = await find(repository, change.branch);
      if (existing) {
        const sha = head(existing);
        if (!sha) throw new Error("Azure DevOps pull request has no head");
        await verifyHead(sha, existing);
        return view(repository, existing);
      }
      if (change.recoverOnly) return null;
      let sha = await branchHead(repository, change.branch);
      if (sha) {
        await verifyHead(sha);
      } else {
        const parent = await baseSha(repository);
        const before = await tree(repository, parent, false);
        const changes = [...change.files].flatMap(([path, content]) => {
          const prior = before.get(path);
          if (kept(path, prior)) return [];
          if (
            prior?.type === "blob" &&
            prior.mode === "100644" &&
            prior.objectId === blobId(content)
          )
            return [];
          return [
            {
              changeType: prior ? "edit" : "add",
              item: { path: "/" + path },
              newContent: {
                content: Buffer.from(content, "utf8").toString("base64"),
                contentType: "base64encoded",
              },
            },
          ];
        });
        if (!changes.length) return null;
        await change.beforeCreate?.();
        try {
          // A new branch names its base commit as the old object ID.
          const push = await json<{
            refUpdates?: { name?: string; newObjectId?: string }[];
          }>(api(repository, "pushes"), "POST", {
            refUpdates: [{ name: branchRef, oldObjectId: parent }],
            commits: [{ comment: change.title, changes }],
          });
          sha = push.refUpdates?.find(
            (ref) => ref.name === branchRef,
          )?.newObjectId;
          if (!isSha(sha))
            throw new Error(
              "Azure DevOps did not report the deployment branch",
            );
        } catch (error) {
          if (!(error instanceof AzureDevOpsError && error.status === 409))
            throw error;
          sha = await branchHead(repository, change.branch);
          if (!sha) throw error;
          await verifyHead(sha);
        }
      }
      await change.beforeCreate?.();
      let candidate: AzureDevOpsPull;
      try {
        candidate = await json<AzureDevOpsPull>(
          api(repository, "pullrequests"),
          "POST",
          {
            sourceRefName: branchRef,
            targetRefName: "refs/heads/" + repository.baseBranch,
            title: change.title,
          },
        );
        if (!head(candidate))
          candidate = await pull(repository, candidate.pullRequestId);
      } catch (error) {
        if (!(error instanceof AzureDevOpsError && error.status === 409))
          throw error;
        const concurrent = await find(repository, change.branch);
        if (!concurrent) throw error;
        candidate = concurrent;
      }
      if (head(candidate) !== sha)
        throw new Error("The deployment branch head changed");
      return view(repository, candidate);
    },
    async pullRequest(repository, number) {
      return view(repository, await pull(repository, number));
    },
    async changedFiles(repository, revision) {
      if (!isSha(revision))
        throw new UnverifiableRevision("Invalid repository revision");
      const parent = (await commit(repository, revision)).parents[0];
      if (!isSha(parent))
        throw new UnverifiableRevision("Repository revision has no parent");
      const before = files(await tree(repository, parent, false));
      const after = files(await tree(repository, revision, false));
      return [...new Set([...before.keys(), ...after.keys()])]
        .filter((path) => {
          const old = before.get(path);
          const found = after.get(path);
          return (
            old?.objectId !== found?.objectId ||
            old?.mode !== found?.mode ||
            old?.type !== found?.type
          );
        })
        .sort();
    },
    async close(repository, number) {
      if ((await pull(repository, number)).status === "active")
        await json(api(repository, "pullrequests/" + String(number)), "PATCH", {
          status: "abandoned",
        });
    },
    async cancelAutoMerge(repository, number) {
      const current = await pull(repository, number);
      if (current.status !== "active" || !autoCompleting(current)) return;
      await json(api(repository, "pullrequests/" + String(number)), "PATCH", {
        autoCompleteSetBy: { id: noIdentity },
      });
    },
    async mergeWhenAllowed(repository, number, expectedHead, beforeSend) {
      const current = await pull(repository, number);
      if (!waiting(current, expectedHead)) return;
      const policies = await branchPolicies(repository);
      const limits = policies.filter(
        (policy) => policy.type?.id === mergeTypePolicy,
      );
      const strategy = strategies.find(([candidate]) =>
        limits.every((policy) =>
          allowedStrategies(policy).some(([allowed]) => allowed === candidate),
        ),
      )?.[0];
      if (!strategy) return;
      const completionOptions = {
        mergeStrategy: strategy,
        deleteSourceBranch: false,
        transitionWorkItems: false,
      };
      if (
        current.mergeStatus === "succeeded" &&
        !policies.some(
          (policy) => policy.isBlocking && policy.type?.id !== mergeTypePolicy,
        )
      ) {
        // Azure DevOps enforces branch policies and rejects a changed head.
        await beforeSend?.();
        if (await sourceMoved(repository, current, expectedHead)) return;
        if (
          (await update(
            repository,
            number,
            {
              status: "completed",
              lastMergeSourceCommit: { commitId: expectedHead },
              completionOptions,
            },
            (status) => status >= 400 && status < 500 && status !== 429,
          )) ||
          !waiting(await pull(repository, number), expectedHead)
        )
          return;
      }
      const self = await identity(repository);
      await beforeSend?.();
      if (await sourceMoved(repository, current, expectedHead)) return;
      await update(repository, number, {
        autoCompleteSetBy: { id: self },
        completionOptions,
      });
    },
  };
}
