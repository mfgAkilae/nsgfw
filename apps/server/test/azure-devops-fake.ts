import { createHash, randomUUID } from "node:crypto";

const zero = "0".repeat(40);
const noIdentity = "00000000-0000-0000-0000-000000000000";
export const mergeTypePolicy = "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab";
export const reviewerPolicy = "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd";

interface Commit {
  treeId: string;
  parents: string[];
  comment: string;
  author: string;
  date: string;
  files: Map<string, { mode: string; objectId: string }>;
}

export interface FakePull {
  pullRequestId: number;
  status: "active" | "abandoned" | "completed";
  mergeStatus: string;
  isDraft: boolean;
  title: string;
  sourceRefName: string;
  targetRefName: string;
  lastMergeSourceCommit: { commitId: string };
  lastMergeCommit?: { commitId: string };
  closedDate?: string;
  autoCompleteSetBy?: { id: string };
  completionOptions?: { mergeStrategy?: string };
  createdBy: { id: string };
}

export interface FakeRequest {
  method: string;
  url: URL;
  path: string[];
  accept: string | null;
  body?: unknown;
}

export interface FakePolicy {
  isEnabled: boolean;
  isBlocking: boolean;
  type: { id: string };
  settings: Record<string, unknown>;
}

const sha1 = (...parts: (string | Buffer)[]) => {
  const hash = createHash("sha1");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

/**
 * Azure DevOps Services REST 7.1 for one repository, in memory, behind fetch.
 * It answers only the calls the Terraform adapter makes and fails any other.
 */
export function azureDevOpsFake(
  options: {
    organization?: string;
    project?: string;
    repository?: string;
    baseBranch?: string;
    files?: Record<string, string>;
  } = {},
) {
  const organization = options.organization ?? "contoso";
  const project = options.project ?? "Network Platform";
  const repository = options.repository ?? "landing zones";
  const baseBranch = options.baseBranch ?? "main";
  const token = "fake-azure-devops-token";
  const identity = randomUUID();
  const repositoryId = randomUUID();
  const blobs = new Map<string, Buffer>();
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const pulls = new Map<number, FakePull>();
  const policies: FakePolicy[] = [];
  const requests: FakeRequest[] = [];
  const control = {
    policiesSatisfied: true,
    mergeStatus: "succeeded",
    fail: (() => undefined) as (request: FakeRequest) => number | undefined,
    /** Sent with an injected 429. */
    retryAfter: undefined as string | undefined,
    /** Azure DevOps may return fewer refs than $top asks for. */
    refsPage: Infinity,
  };
  let sequence = 0;

  function blob(content: string | Buffer) {
    const bytes = Buffer.from(content);
    const id = sha1("blob " + String(bytes.length) + "\0", bytes);
    blobs.set(id, bytes);
    return id;
  }

  function commit(
    files: Commit["files"],
    parents: string[],
    comment: string,
    author = "nsgfw",
  ) {
    const entries = [...files].sort(([a], [b]) => a.localeCompare(b));
    const treeId = sha1("tree", JSON.stringify(entries));
    const date = new Date(Date.UTC(2026, 0, 1) + sequence * 60_000);
    const id = sha1(treeId, parents.join(","), comment, String(sequence++));
    commits.set(id, {
      treeId,
      parents,
      comment,
      author,
      date: date.toISOString(),
      files: new Map(files),
    });
    return id;
  }

  /** The newest first-parent commits from a version that changed a path. */
  function history(url: URL) {
    const path = url.searchParams.get("searchCriteria.itemPath") ?? "";
    const version =
      url.searchParams.get("searchCriteria.itemVersion.version") ?? "";
    const type = url.searchParams.get("searchCriteria.itemVersion.versionType");
    const top = Number(url.searchParams.get("searchCriteria.$top") ?? 100);
    let sha =
      type === "commit"
        ? version
        : type === "branch"
          ? refs.get("refs/heads/" + version)
          : undefined;
    if (!path.startsWith("/") || !sha || !commits.has(sha)) return status(404);
    const value = [];
    while (sha && value.length < top) {
      const current = commits.get(sha);
      if (!current) break;
      const parent = current.parents[0];
      const before = parent
        ? commits.get(parent)?.files.get(path.slice(1))
        : undefined;
      const after = current.files.get(path.slice(1));
      if (before?.objectId !== after?.objectId || before?.mode !== after?.mode)
        value.push({
          commitId: sha,
          author: { name: current.author, date: current.date },
          committer: { name: current.author, date: current.date },
          comment: current.comment,
        });
      sha = parent;
    }
    return json({ count: value.length, value });
  }

  refs.set(
    "refs/heads/" + baseBranch,
    commit(
      new Map(
        Object.entries(options.files ?? { "README.md": "network\n" }).map(
          ([path, content]) => [
            path,
            { mode: "100644", objectId: blob(content) },
          ],
        ),
      ),
      [],
      "Initial commit",
    ),
  );

  /** Every commit of a source branch since it left the target, squashed. */
  function changedFiles(source: string, target: string) {
    const reachable = new Set<string>();
    for (let id: string | undefined = target; id;) {
      reachable.add(id);
      id = commits.get(id)?.parents[0];
    }
    let base = source;
    while (!reachable.has(base)) {
      const parent = commits.get(base)?.parents[0];
      if (!parent) throw new Error("Fake source branch has no merge base");
      base = parent;
    }
    const head = commits.get(source);
    const before = commits.get(base);
    if (!head || !before) throw new Error("Missing fake commit");
    return [...new Set([...before.files.keys(), ...head.files.keys()])]
      .filter(
        (path) =>
          before.files.get(path)?.objectId !== head.files.get(path)?.objectId,
      )
      .map((path) => [path, head.files.get(path)] as const);
  }

  /** Complete a pull request as Azure DevOps does once nothing blocks it. */
  function complete(number: number) {
    const pull = pulls.get(number);
    const target = pull && refs.get(pull.targetRefName);
    if (!pull || pull.status !== "active" || !target)
      throw new Error("Fake pull request cannot complete");
    const targetCommit = commits.get(target);
    if (!targetCommit) throw new Error("Missing fake target commit");
    // Azure DevOps completes with the source branch, not the last seen head.
    const source = refs.get(pull.sourceRefName);
    if (!source) throw new Error("Missing fake source branch");
    pull.lastMergeSourceCommit = { commitId: source };
    const files = new Map(targetCommit.files);
    for (const [path, entry] of changedFiles(source, target))
      if (entry) files.set(path, entry);
      else files.delete(path);
    const merged = commit(files, [target], "Merged PR " + String(number));
    refs.set(pull.targetRefName, merged);
    pull.status = "completed";
    pull.lastMergeCommit = { commitId: merged };
    pull.closedDate = new Date().toISOString();
    return merged;
  }

  function blocking() {
    return policies.some(
      (policy) =>
        policy.isEnabled &&
        policy.isBlocking &&
        policy.type.id !== mergeTypePolicy,
    );
  }

  function strategyAllowed(strategy = "noFastForward") {
    const flags: Record<string, string> = {
      squash: "allowSquash",
      noFastForward: "allowNoFastForward",
      rebase: "allowRebase",
      rebaseMerge: "allowRebaseMerge",
    };
    return policies
      .filter(
        (policy) => policy.isEnabled && policy.type.id === mergeTypePolicy,
      )
      .every(({ settings }) =>
        Object.values(flags).some((flag) => settings[flag] !== undefined)
          ? settings[flags[strategy] ?? ""] === true
          : strategy === (settings.useSquashMerge ? "squash" : "noFastForward"),
      );
  }

  /** Release every pull request whose auto-complete waits for policies. */
  function satisfyPolicies() {
    control.policiesSatisfied = true;
    for (const pull of pulls.values())
      if (pull.status === "active" && pull.autoCompleteSetBy)
        complete(pull.pullRequestId);
  }

  const json = (value: unknown, status = 200) =>
    Response.json(value, { status });
  const status = (code: number) =>
    new Response(JSON.stringify({ message: "fake " + String(code) }), {
      status: code,
    });
  const tree = (treeId: string) =>
    [...commits.values()].find((entry) => entry.treeId === treeId);
  const pullView = (pull: FakePull) => structuredClone(pull);

  function readItem(url: URL, accept: string | null) {
    const path = url.searchParams.get("path") ?? "";
    const version = url.searchParams.get("versionDescriptor.version") ?? "";
    const type = url.searchParams.get("versionDescriptor.versionType");
    const sha =
      type === "commit"
        ? version
        : type === "branch"
          ? refs.get("refs/heads/" + version)
          : undefined;
    const entry = sha && commits.get(sha)?.files.get(path.slice(1));
    if (accept !== "application/octet-stream") return status(400);
    if (!path.startsWith("/") || !entry) return status(404);
    const bytes = blobs.get(entry.objectId);
    if (!bytes) return status(404);
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": "application/octet-stream" },
    });
  }

  function push(body: {
    refUpdates: { name: string; oldObjectId: string }[];
    commits: {
      comment: string;
      changes: {
        changeType: string;
        item: { path: string };
        newContent: { content: string; contentType: string };
      }[];
    }[];
  }) {
    const [update] = body.refUpdates;
    const [change] = body.commits;
    if (!update || !change || body.refUpdates.length !== 1) return status(400);
    const current = refs.get(update.name);
    if (current !== undefined && current !== update.oldObjectId)
      return status(409);
    const parent = commits.get(update.oldObjectId);
    if (!parent) return status(400);
    const files = new Map(parent.files);
    for (const { changeType, item, newContent } of change.changes) {
      const path = item.path.slice(1);
      if (
        !item.path.startsWith("/") ||
        (changeType === "add") === files.has(path) ||
        !["add", "edit"].includes(changeType) ||
        newContent.contentType !== "base64encoded"
      )
        return status(400);
      files.set(path, {
        mode: "100644",
        objectId: blob(Buffer.from(newContent.content, "base64")),
      });
    }
    const id = commit(files, [update.oldObjectId], change.comment);
    refs.set(update.name, id);
    return json(
      {
        refUpdates: [{ name: update.name, oldObjectId: zero, newObjectId: id }],
        commits: [{ commitId: id, parents: [update.oldObjectId] }],
      },
      201,
    );
  }

  function updatePull(pull: FakePull, body: Record<string, unknown>) {
    const allowed = [
      "status",
      "title",
      "description",
      "completionOptions",
      "autoCompleteSetBy",
      "lastMergeSourceCommit",
    ];
    if (Object.keys(body).some((key) => !allowed.includes(key)))
      return status(400);
    if (pull.status !== "active") return status(409);
    const options = body.completionOptions as FakePull["completionOptions"];
    if (body.status === "abandoned") {
      pull.status = "abandoned";
      pull.closedDate = new Date().toISOString();
    } else if (body.status === "completed") {
      const expected = (
        body.lastMergeSourceCommit as { commitId?: string } | undefined
      )?.commitId;
      if (expected !== pull.lastMergeSourceCommit.commitId) return status(409);
      if ((blocking() && !control.policiesSatisfied) || pull.isDraft)
        return status(409);
      if (!strategyAllowed(options?.mergeStrategy)) return status(409);
      if (options) pull.completionOptions = options;
      complete(pull.pullRequestId);
    } else if (body.autoCompleteSetBy !== undefined) {
      const id = (body.autoCompleteSetBy as { id?: string }).id;
      if (id === noIdentity) delete pull.autoCompleteSetBy;
      else if (id === identity) {
        pull.autoCompleteSetBy = { id };
        if (options) pull.completionOptions = options;
        if (
          (!blocking() || control.policiesSatisfied) &&
          strategyAllowed(options?.mergeStrategy)
        )
          complete(pull.pullRequestId);
      } else return status(400);
    } else return status(400);
    return json(pullView(pull));
  }

  function createPull(body: {
    sourceRefName: string;
    targetRefName: string;
    title: string;
  }) {
    const head = refs.get(body.sourceRefName);
    if (!head || !refs.has(body.targetRefName)) return status(400);
    if (
      [...pulls.values()].some(
        (pull) =>
          pull.status === "active" &&
          pull.sourceRefName === body.sourceRefName &&
          pull.targetRefName === body.targetRefName,
      )
    )
      return status(409);
    const pull: FakePull = {
      pullRequestId: pulls.size + 1,
      status: "active",
      mergeStatus: control.mergeStatus,
      isDraft: false,
      title: body.title,
      sourceRefName: body.sourceRefName,
      targetRefName: body.targetRefName,
      lastMergeSourceCommit: { commitId: head },
      createdBy: { id: identity },
    };
    pulls.set(pull.pullRequestId, pull);
    return json(pullView(pull), 201);
  }

  function route(request: FakeRequest) {
    const { method, url, path } = request;
    const [org, second, third, fourth, ...rest] = path;
    if (org?.toLowerCase() !== organization.toLowerCase()) return status(404);
    if (second === "_apis" && third === "connectionData" && method === "GET")
      return json({ authenticatedUser: { id: identity } });
    if (second?.toLowerCase() !== project.toLowerCase() || third !== "_apis")
      return status(404);
    if (url.searchParams.get("api-version") !== "7.1") return status(400);
    if (fourth !== "git") return status(404);
    const [kind, name, resource, id, ...extra] = rest;
    if (kind === "policy" && name === "configurations" && method === "GET") {
      if (
        url.searchParams.get("repositoryId") !== repositoryId ||
        url.searchParams.get("refName") !== "refs/heads/" + baseBranch
      )
        return status(400);
      return json({ count: policies.length, value: policies });
    }
    if (
      kind !== "repositories" ||
      name?.toLowerCase() !== repository.toLowerCase() ||
      extra.length
    )
      return status(404);
    if (resource === undefined && method === "GET")
      return json({ id: repositoryId, name: repository, isDisabled: false });
    if (resource === "refs" && method === "GET") {
      const filter = "refs/" + (url.searchParams.get("filter") ?? "");
      const matches = [...refs]
        .filter(([ref]) => ref.startsWith(filter))
        .map(([ref, objectId]) => ({ name: ref, objectId }));
      const top = Math.min(
        Number(url.searchParams.get("$top") ?? Infinity),
        control.refsPage,
      );
      const start = Number(url.searchParams.get("continuationToken") ?? 0);
      const end = start + top;
      return Response.json(
        { value: matches.slice(start, end) },
        end < matches.length
          ? { headers: { "x-ms-continuationtoken": String(end) } }
          : {},
      );
    }
    if (resource === "commits" && id === undefined && method === "GET")
      return history(url);
    if (resource === "commits" && id && method === "GET") {
      const found = commits.get(id);
      return found
        ? json({
            commitId: id,
            treeId: found.treeId,
            parents: found.parents,
            comment: found.comment,
          })
        : status(404);
    }
    if (resource === "trees" && id && method === "GET") {
      const found = tree(id);
      if (!found || url.searchParams.get("recursive") !== "true")
        return status(404);
      const folders = new Set(
        [...found.files.keys()].flatMap((file) =>
          file
            .split("/")
            .slice(0, -1)
            .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
        ),
      );
      return json({
        objectId: id,
        treeEntries: [
          ...[...folders].map((folder) => ({
            relativePath: folder,
            mode: "40000",
            gitObjectType: "tree",
            objectId: sha1("folder", id, folder),
          })),
          ...[...found.files].map(([file, entry]) => ({
            relativePath: file,
            mode: entry.mode,
            gitObjectType: entry.mode === "160000" ? "commit" : "blob",
            objectId: entry.objectId,
          })),
        ],
      });
    }
    if (resource === "items" && method === "GET")
      return readItem(url, request.accept);
    if (resource === "pushes" && method === "POST")
      return push(request.body as Parameters<typeof push>[0]);
    if (resource === "pullrequests" && id === undefined) {
      if (method === "POST")
        return createPull(request.body as Parameters<typeof createPull>[0]);
      const source = url.searchParams.get("searchCriteria.sourceRefName");
      const target = url.searchParams.get("searchCriteria.targetRefName");
      const state = url.searchParams.get("searchCriteria.status") ?? "active";
      return json({
        value: [...pulls.values()]
          .filter(
            (pull) =>
              (!source || pull.sourceRefName === source) &&
              (!target || pull.targetRefName === target) &&
              (state === "all" || pull.status === state),
          )
          .reverse()
          .map(pullView),
      });
    }
    if (resource === "pullrequests" && id) {
      const pull = pulls.get(Number(id));
      if (!pull) return status(404);
      if (method === "GET") return json(pullView(pull));
      if (method === "PATCH")
        return updatePull(pull, request.body as Record<string, unknown>);
    }
    return status(405);
  }

  const fetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.origin !== "https://dev.azure.com")
      throw new Error("Unexpected host " + url.origin);
    const headers = new Headers(init?.headers);
    const request: FakeRequest = {
      method: init?.method ?? "GET",
      url,
      path: url.pathname.split("/").slice(1).map(decodeURIComponent),
      accept: headers.get("accept"),
      ...(typeof init?.body === "string" && {
        body: JSON.parse(init.body) as unknown,
      }),
    };
    requests.push(request);
    await Promise.resolve();
    if (headers.get("authorization") !== "Bearer " + token) return status(401);
    const injected = control.fail(request);
    if (injected === 429 && control.retryAfter !== undefined)
      return new Response(null, {
        status: 429,
        headers: { "retry-after": control.retryAfter },
      });
    if (injected !== undefined) return status(injected);
    return route(request);
  };

  return {
    organization,
    project,
    repository,
    baseBranch,
    identity,
    repositoryId,
    settings: {
      provider: "AzureDevOps" as const,
      owner: organization,
      project,
      name: repository,
      baseBranch,
    },
    credential: {
      getToken: (scope: string) =>
        Promise.resolve(
          scope === "499b84ac-1321-427f-aa17-267ca6975798/.default"
            ? { token }
            : null,
        ),
    },
    fetch,
    requests,
    refs,
    pulls,
    policies,
    control,
    blob,
    commit,
    complete,
    satisfyPolicies,
    head: (branch: string) => refs.get("refs/heads/" + branch),
    file(branchOrCommit: string, path: string) {
      const sha = refs.get("refs/heads/" + branchOrCommit) ?? branchOrCommit;
      const entry = commits.get(sha)?.files.get(path);
      return entry && blobs.get(entry.objectId)?.toString("utf8");
    },
    files(branchOrCommit: string) {
      const sha = refs.get("refs/heads/" + branchOrCommit) ?? branchOrCommit;
      return [...(commits.get(sha)?.files.keys() ?? [])].sort();
    },
    /**
     * Give an existing branch one more commit, as a person pushing would.
     * Azure DevOps updates lastMergeSourceCommit only after a delay.
     */
    pushAs(branch: string, path: string, content: string, lagging = false) {
      const sha = refs.get("refs/heads/" + branch);
      const parent = sha && commits.get(sha);
      if (!sha || !parent) throw new Error("Missing fake branch");
      const files = new Map(parent.files);
      files.set(path, { mode: "100644", objectId: blob(content) });
      refs.set("refs/heads/" + branch, commit(files, [sha], "Manual change"));
      if (lagging) return;
      for (const pull of pulls.values())
        if (
          pull.status === "active" &&
          pull.sourceRefName === "refs/heads/" + branch
        ) {
          const head = refs.get("refs/heads/" + branch);
          if (head) pull.lastMergeSourceCommit = { commitId: head };
        }
    },
  };
}
