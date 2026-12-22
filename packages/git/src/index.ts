import { createHash, createSign } from "node:crypto";

export type RepositoryProvider = "GitHub" | "AzureDevOps";

export interface Repository {
  /** Absent on repositories recorded before Azure DevOps support: GitHub. */
  provider?: RepositoryProvider | undefined;
  /** The GitHub owner or the Azure DevOps organization. */
  owner: string;
  /** The Azure DevOps project. */
  project?: string | undefined;
  name: string;
  baseBranch: string;
}

export function repositoryProvider(
  repository: Pick<Repository, "provider">,
): RepositoryProvider {
  return repository.provider ?? "GitHub";
}

export interface RepositoryReader {
  /** Resolve the configured base branch to an immutable commit. */
  baseRevision?(repository: Repository): Promise<string>;
  listFiles(repository: Repository, revision?: string): Promise<string[]>;
  /** Read a UTF-8 repository file at the base branch or at a resolved commit. */
  readFile(
    repository: Repository,
    path: string,
    revision?: string,
  ): Promise<string | null>;
  /** The newest commit at or before the revision that changed the file. */
  lastCommit?(
    repository: Repository,
    path: string,
    revision?: string,
  ): Promise<FileCommit | null>;
}

export interface FileCommit {
  sha: string;
  author: string | null;
  committedAt: string | null;
}

export interface PullRequest {
  number: number;
  url: string;
  headSha: string;
  mergeSha?: string;
  mergedAt?: string;
  state: "open" | "closed" | "merged";
  /** A branch policy rejected the merge of this open pull request. */
  rejectedByPolicy?: true;
}

export interface RepositoryWriter extends RepositoryReader {
  /** The providers this writer reaches. Absent: every provider. */
  readonly providers?: readonly RepositoryProvider[];
  allowsAutoMerge(repository: Repository): Promise<boolean>;
  publish(
    repository: Repository,
    change: {
      branch: string;
      title: string;
      files: ReadonlyMap<string, string>;
      addOnly?: boolean;
      /** With addOnly, a file that exists is written only while it holds
       * exactly these bytes. */
      replaces?: ReadonlyMap<string, string>;
      beforeCreate?: () => Promise<void>;
      recoverOnly?: boolean;
    },
  ): Promise<PullRequest | null>;
  pullRequest(repository: Repository, number: number): Promise<PullRequest>;
  /** Paths a commit adds, changes or removes against its first parent. */
  changedFiles(repository: Repository, revision: string): Promise<string[]>;
  cancelAutoMerge?(repository: Repository, number: number): Promise<void>;
  close(repository: Repository, number: number): Promise<void>;
  mergeWhenAllowed(
    repository: Repository,
    number: number,
    expectedHead: string,
    beforeSend?: () => Promise<void>,
  ): Promise<void>;
}

/** A merge commit whose changed files cannot be determined. Retrying does
 * not help, so the caller fails the step instead of polling forever. */
export class UnverifiableRevision extends Error {}

/** The branch of a publication holds commits that nsgfw did not write, for
 * example a push that came before nsgfw stored its pull request. Publishing
 * again does not help, so the caller ends the step. */
export class ForeignBranch extends Error {
  constructor(
    /** The pull request of the branch, in any state. */
    readonly pull?: PullRequest,
  ) {
    super("The deployment branch contains unexpected changes");
  }
}

export class GitProviderUnavailable extends Error {
  constructor(readonly provider: RepositoryProvider) {
    super(provider + " access is not configured");
  }
}

/** Route each call to the writer of the repository's provider. */
export function gitProviders(
  writers: Partial<Record<RepositoryProvider, RepositoryWriter>>,
): RepositoryWriter {
  function writer(repository: Repository) {
    const provider = repositoryProvider(repository);
    const selected = writers[provider];
    if (!selected) throw new GitProviderUnavailable(provider);
    return selected;
  }
  return {
    providers: (["GitHub", "AzureDevOps"] as const).filter(
      (provider) => writers[provider],
    ),
    async baseRevision(repository) {
      const selected = writer(repository);
      if (!selected.baseRevision)
        throw new Error("The Git provider cannot resolve revisions");
      return selected.baseRevision(repository);
    },
    async listFiles(repository, revision) {
      return writer(repository).listFiles(repository, revision);
    },
    async readFile(repository, path, revision) {
      return writer(repository).readFile(repository, path, revision);
    },
    async lastCommit(repository, path, revision) {
      const selected = writer(repository);
      return selected.lastCommit
        ? selected.lastCommit(repository, path, revision)
        : null;
    },
    async allowsAutoMerge(repository) {
      return writer(repository).allowsAutoMerge(repository);
    },
    async publish(repository, change) {
      return writer(repository).publish(repository, change);
    },
    async pullRequest(repository, number) {
      return writer(repository).pullRequest(repository, number);
    },
    async changedFiles(repository, revision) {
      return writer(repository).changedFiles(repository, revision);
    },
    async cancelAutoMerge(repository, number) {
      await writer(repository).cancelAutoMerge?.(repository, number);
    },
    async close(repository, number) {
      await writer(repository).close(repository, number);
    },
    async mergeWhenAllowed(repository, number, expectedHead, beforeSend) {
      await writer(repository).mergeWhenAllowed(
        repository,
        number,
        expectedHead,
        beforeSend,
      );
    },
  };
}

export { azureDevOps, AzureDevOpsError } from "./azure-devops.js";

interface GitHubOptions {
  appId: string;
  privateKeySecret: string;
  readSecret: (reference: string) => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}

class GitHubError extends Error {
  constructor(readonly status: number) {
    super("GitHub request failed (" + String(status) + ")");
  }
}

interface GitHubPull {
  number: number;
  html_url: string;
  node_id: string;
  state: "open" | "closed";
  merged?: boolean;
  merge_commit_sha?: string | null;
  merged_at?: string | null;
  head: { sha: string };
  mergeable_state?: string;
  auto_merge?: object | null;
}

function view(pull: GitHubPull): PullRequest {
  return {
    number: pull.number,
    url: pull.html_url,
    headSha: pull.head.sha,
    ...(pull.merged &&
      pull.merge_commit_sha && { mergeSha: pull.merge_commit_sha }),
    ...(pull.merged && pull.merged_at && { mergedAt: pull.merged_at }),
    state: pull.merged ? "merged" : pull.state,
  };
}

const encode = encodeURIComponent;

/** The object ID that Git gives the file content. */
export function blobId(content: string) {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update("blob " + String(bytes.length) + "\0")
    .update(bytes)
    .digest("hex");
}

export function githubApp(options: GitHubOptions): RepositoryWriter {
  const http = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const tokens = new Map<
    string,
    Promise<{ token: string; expires_at: string }>
  >();

  async function request<T>(
    path: string,
    token: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const response = await http("https://api.github.com/" + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: "Bearer " + token,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "nsgfw",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new GitHubError(response.status);
    return response.status === 204
      ? (undefined as T)
      : ((await response.json()) as T);
  }

  async function installationToken(repository: Repository) {
    const seconds = Math.floor(now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = Buffer.from(
      JSON.stringify({
        iss: options.appId,
        iat: seconds - 60,
        exp: seconds + 540,
      }),
    );
    const unsigned =
      header.toString("base64url") + "." + claims.toString("base64url");
    const key = await options.readSecret(options.privateKeySecret);
    const signature = createSign("RSA-SHA256")
      .update(unsigned)
      .sign(key, "base64url");
    const jwt = unsigned + "." + signature;
    const installation = await request<{ id: number }>(
      repoPath(repository) + "/installation",
      jwt,
    );
    return request<{ token: string; expires_at: string }>(
      "app/installations/" + String(installation.id) + "/access_tokens",
      jwt,
      "POST",
      { repositories: [repository.name] },
    );
  }

  function repoPath(repository: Repository) {
    return "repos/" + encode(repository.owner) + "/" + encode(repository.name);
  }

  async function tokenFor(repository: Repository) {
    const key = repoPath(repository).toLowerCase();
    const pending = tokens.get(key);
    if (pending) {
      const cached = await pending;
      if (Date.parse(cached.expires_at) - now() > 60_000) return cached.token;
    }
    const latest = tokens.get(key);
    if (latest !== pending && latest) return (await latest).token;
    const fresh = installationToken(repository);
    tokens.set(key, fresh);
    try {
      return (await fresh).token;
    } catch (error) {
      if (tokens.get(key) === fresh) tokens.delete(key);
      throw error;
    }
  }

  async function call<T>(
    repository: Repository,
    path: string,
    method?: string,
    body?: unknown,
    beforeSend?: () => Promise<void>,
  ) {
    const token = await tokenFor(repository);
    await beforeSend?.();
    return request<T>(
      repoPath(repository) + (path ? "/" + path : ""),
      token,
      method,
      body,
    );
  }

  function pull(repository: Repository, number: number) {
    return call<GitHubPull>(repository, "pulls/" + String(number));
  }

  async function find(repository: Repository, branch: string) {
    const query = new URLSearchParams({
      state: "all",
      head: repository.owner + ":" + branch,
      base: repository.baseBranch,
    });
    const matches = await call<GitHubPull[]>(
      repository,
      "pulls?" + query.toString(),
    );
    return matches[0] ? pull(repository, matches[0].number) : null;
  }

  async function baseSha(repository: Repository) {
    const ref = await call<{ object: { sha: string } }>(
      repository,
      "git/ref/heads/" + repository.baseBranch.split("/").map(encode).join("/"),
    );
    return ref.object.sha;
  }

  return {
    async baseRevision(repository) {
      const sha = await baseSha(repository);
      if (!/^[a-f0-9]{40}$/.test(sha))
        throw new Error("Invalid base branch revision");
      return sha;
    },
    async listFiles(repository, revision) {
      if (revision !== undefined && !/^[a-f0-9]{40}$/.test(revision))
        throw new Error("Invalid repository revision");
      const sha = revision ?? (await baseSha(repository));
      const commit = await call<{ tree: { sha: string } }>(
        repository,
        "git/commits/" + sha,
      );
      if (revision && !/^[a-f0-9]{40}$/.test(commit.tree.sha))
        throw new Error("Invalid repository tree");
      const listing = await call<{
        truncated: unknown;
        tree: { type: string; path: string; mode: string }[];
      }>(repository, "git/trees/" + commit.tree.sha + "?recursive=1");
      if (
        listing.truncated === true ||
        (revision &&
          (listing.truncated !== false ||
            listing.tree.some(
              (entry) =>
                (entry.type !== "blob" && entry.type !== "tree") ||
                typeof entry.path !== "string" ||
                !entry.path
                  .split("/")
                  .every((part) => part && part !== "." && part !== "..") ||
                (entry.type === "blob" &&
                  !["100644", "100755", "120000"].includes(entry.mode)) ||
                (entry.mode === "120000" &&
                  /\.tf(?:\.json)?$/.test(entry.path)),
            )))
      )
        throw new Error("Repository file listing is incomplete");
      return listing.tree
        .filter((entry) => entry.type === "blob" && entry.mode !== "120000")
        .map((entry) => entry.path)
        .sort();
    },
    async readFile(repository, path, revision) {
      if (revision !== undefined && !/^[a-f0-9]{40}$/.test(revision))
        throw new Error("Invalid repository revision");
      const query = new URLSearchParams({
        ref: revision ?? repository.baseBranch,
      });
      try {
        type Content = { encoding: string; content: string; size: number };
        let file = await call<Content & { sha?: unknown }>(
          repository,
          "contents/" +
            path.split("/").map(encode).join("/") +
            "?" +
            query.toString(),
        );
        // Above 1 MB the contents API leaves out the bytes (encoding "none");
        // the blobs API returns them up to 100 MB.
        if (
          file.encoding === "none" &&
          typeof file.sha === "string" &&
          /^[a-f0-9]{40}$/.test(file.sha)
        )
          file = await call<Content>(repository, "git/blobs/" + file.sha);
        if (file.encoding !== "base64")
          throw new Error("Expected a repository file");
        const bytes = Buffer.from(file.content, "base64");
        if (revision) {
          if (
            bytes.length !== file.size ||
            bytes.toString("base64") !== file.content.replace(/\s/g, "")
          )
            throw new Error("Repository file is incomplete");
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        return bytes.toString("utf8");
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null;
        throw error;
      }
    },
    async lastCommit(repository, path, revision) {
      if (revision !== undefined && !/^[a-f0-9]{40}$/.test(revision))
        throw new Error("Invalid repository revision");
      const query = new URLSearchParams({
        path,
        sha: revision ?? repository.baseBranch,
        per_page: "1",
      });
      const [commit] = await call<
        {
          sha: string;
          author?: { login?: string } | null;
          commit: {
            author?: { name?: string; date?: string } | null;
            committer?: { date?: string } | null;
          };
        }[]
      >(repository, "commits?" + query.toString());
      if (!commit) return null;
      if (!/^[a-f0-9]{40}$/.test(commit.sha))
        throw new Error("Invalid repository commit");
      return {
        sha: commit.sha,
        author: commit.author?.login ?? commit.commit.author?.name ?? null,
        committedAt:
          commit.commit.committer?.date ?? commit.commit.author?.date ?? null,
      };
    },
    async allowsAutoMerge(repository) {
      const info = await call<{ allow_auto_merge?: boolean }>(repository, "");
      await baseSha(repository);
      return info.allow_auto_merge ?? false;
    },
    async publish(repository, change) {
      async function applyFiles(parent: string) {
        const files = new Map(change.files);
        if (change.addOnly) {
          const query = new URLSearchParams({ ref: parent });
          for (const path of files.keys()) {
            try {
              const prior = await call<{ sha?: unknown }>(
                repository,
                "contents/" +
                  path.split("/").map(encode).join("/") +
                  "?" +
                  query.toString(),
              );
              const replaced = change.replaces?.get(path);
              if (replaced === undefined || prior.sha !== blobId(replaced))
                files.delete(path);
            } catch (error) {
              if (!(error instanceof GitHubError && error.status === 404))
                throw error;
            }
          }
        }
        const commit = await call<{ tree: { sha: string } }>(
          repository,
          "git/commits/" + parent,
        );
        const before = commit.tree.sha;
        if (!files.size) return { before, after: before };
        const tree = await call<{ sha: string }>(
          repository,
          "git/trees",
          "POST",
          {
            base_tree: before,
            tree: [...files].map(([path, content]) => ({
              path,
              mode: "100644",
              type: "blob",
              content,
            })),
          },
        );
        return { before, after: tree.sha };
      }

      async function verifyHead(head: string, existing?: GitHubPull) {
        const revision = await call<{
          tree: { sha: string };
          parents: { sha: string }[];
          message: string;
        }>(repository, "git/commits/" + head);
        const parent = revision.parents[0];
        if (
          revision.message !== change.title ||
          revision.parents.length !== 1 ||
          !parent ||
          (await applyFiles(parent.sha)).after !== revision.tree.sha
        )
          throw new ForeignBranch(existing && view(existing));
      }

      const existing = await find(repository, change.branch);
      if (existing) {
        await verifyHead(existing.head.sha, existing);
        return view(existing);
      }
      if (change.recoverOnly) return null;
      const branchRef = change.branch.split("/").map(encode).join("/");
      let head: string | undefined;
      try {
        const ref = await call<{ object: { sha: string } }>(
          repository,
          "git/ref/heads/" + branchRef,
        );
        head = ref.object.sha;
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404))
          throw error;
      }
      if (head) {
        await verifyHead(head);
      } else {
        const parent = await baseSha(repository);
        const { before, after } = await applyFiles(parent);
        if (before === after) return null;
        const revision = await call<{ sha: string }>(
          repository,
          "git/commits",
          "POST",
          {
            message: change.title,
            tree: after,
            parents: [parent],
          },
        );
        head = revision.sha;
        await call(
          repository,
          "git/refs",
          "POST",
          {
            ref: "refs/heads/" + change.branch,
            sha: head,
          },
          change.beforeCreate,
        );
      }
      let candidate: GitHubPull;
      try {
        candidate = await call<GitHubPull>(
          repository,
          "pulls",
          "POST",
          {
            title: change.title,
            head: change.branch,
            base: repository.baseBranch,
          },
          change.beforeCreate,
        );
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 422))
          throw error;
        const concurrent = await find(repository, change.branch);
        if (!concurrent) throw error;
        candidate = concurrent;
      }
      if (candidate.head.sha !== head)
        throw new Error("The deployment branch head changed");
      return view(candidate);
    },
    async pullRequest(repository, number) {
      return view(await pull(repository, number));
    },
    async changedFiles(repository, revision) {
      if (!/^[a-f0-9]{40}$/.test(revision))
        throw new UnverifiableRevision("Invalid repository revision");
      const entries = async (sha: string) => {
        const commit = await call<{
          tree: { sha: string };
          parents: { sha: string }[];
        }>(repository, "git/commits/" + sha);
        const listing = await call<{
          truncated: unknown;
          tree: { type: string; path: string; mode: string; sha: string }[];
        }>(repository, "git/trees/" + commit.tree.sha + "?recursive=1");
        if (listing.truncated !== false)
          throw new UnverifiableRevision(
            "Repository file listing is incomplete",
          );
        return {
          parent: commit.parents[0]?.sha,
          files: new Map(
            listing.tree
              .filter((entry) => entry.type !== "tree")
              .map((entry) => [entry.path, entry.mode + " " + entry.sha]),
          ),
        };
      };
      const after = await entries(revision);
      if (!after.parent || !/^[a-f0-9]{40}$/.test(after.parent))
        throw new UnverifiableRevision("Repository revision has no parent");
      const before = (await entries(after.parent)).files;
      return [...new Set([...before.keys(), ...after.files.keys()])]
        .filter((path) => before.get(path) !== after.files.get(path))
        .sort();
    },
    async close(repository, number) {
      if ((await pull(repository, number)).state === "open")
        await call(repository, "pulls/" + String(number), "PATCH", {
          state: "closed",
        });
    },
    async cancelAutoMerge(repository, number) {
      const current = await pull(repository, number);
      if (current.state !== "open" || !current.auto_merge) return;
      const result = await request<{ errors?: unknown[] }>(
        "graphql",
        await tokenFor(repository),
        "POST",
        {
          query:
            "mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { id } } }",
          variables: { id: current.node_id },
        },
      );
      if (result.errors?.length)
        throw new Error("GitHub declined to disable auto-merge");
    },
    async mergeWhenAllowed(repository, number, expectedHead, beforeSend) {
      const current = await pull(repository, number);
      if (
        current.state !== "open" ||
        current.auto_merge ||
        current.head.sha !== expectedHead
      )
        return;
      if (
        !["clean", "blocked", "behind", "unstable"].includes(
          current.mergeable_state ?? "",
        )
      )
        return;
      const info = await call<{
        allow_auto_merge: boolean;
        allow_squash_merge: boolean;
        allow_merge_commit: boolean;
        allow_rebase_merge: boolean;
      }>(repository, "");
      const method = info.allow_squash_merge
        ? "SQUASH"
        : info.allow_merge_commit
          ? "MERGE"
          : info.allow_rebase_merge
            ? "REBASE"
            : null;
      if (!method) return;
      // An unstable pull request can merge now: only checks that the branch does
      // not require are pending or failed. GitHub refuses auto-merge for both.
      if (["clean", "unstable"].includes(current.mergeable_state ?? "")) {
        // GitHub enforces branch protection and rejects a changed head.
        const result = await call<{ merged: boolean }>(
          repository,
          "pulls/" + String(number) + "/merge",
          "PUT",
          { sha: expectedHead, merge_method: method.toLowerCase() },
          beforeSend,
        );
        if (!result.merged) throw new Error("GitHub declined the merge");
        return;
      }
      if (!info.allow_auto_merge) return;
      const token = await tokenFor(repository);
      await beforeSend?.();
      const result = await request<{ errors?: unknown[] }>(
        "graphql",
        token,
        "POST",
        {
          query:
            "mutation($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method}) { pullRequest { id } } }",
          variables: { id: current.node_id, head: expectedHead, method },
        },
      );
      if (result.errors?.length) throw new Error("GitHub declined auto-merge");
    },
  };
}
