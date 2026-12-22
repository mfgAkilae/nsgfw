import type { FileCommit, PullRequest, RepositoryWriter } from "@nsgfw/git";
import { vi } from "vitest";

export function terraformGitFixture() {
  const pulls = new Map<number, PullRequest>();
  const revisions = new Map<string, ReadonlyMap<string, string>>();
  const branches = new Map<string, number>();
  const commits = new Map<string, FileCommit>();
  const parents = new Map<string, ReadonlyMap<string, string>>();
  const git = {
    allowsAutoMerge: vi.fn(() => Promise.resolve(false)),
    readFile: vi.fn<RepositoryWriter["readFile"]>((repo, path, revision) =>
      Promise.resolve(
        revisions.get(revision ?? repo.baseBranch)?.get(path) ?? null,
      ),
    ),
    listFiles: vi.fn(() => Promise.resolve([])),
    lastCommit: vi.fn<NonNullable<RepositoryWriter["lastCommit"]>>(
      (_repo, path) => Promise.resolve(commits.get(path) ?? null),
    ),
    publish: vi.fn<RepositoryWriter["publish"]>(async (repo, change) => {
      const existing = branches.get(change.branch);
      const prior = existing && pulls.get(existing);
      if (prior) return { ...prior };
      if (change.recoverOnly) return null;
      const base = revisions.get(repo.baseBranch) ?? new Map<string, string>();
      const written = [...change.files].filter(
        ([path]) =>
          !change.addOnly ||
          !base.has(path) ||
          base.get(path) === change.replaces?.get(path),
      );
      if (change.addOnly && !written.length) return null;
      await change.beforeCreate?.();
      const number = pulls.size + 1;
      const pull: PullRequest = {
        number,
        url: "https://github.com/test/terraform/pull/" + String(number),
        headSha: "head-" + String(number),
        state: "open",
        mergeSha: "merge-" + String(number),
      };
      const files = new Map([...base, ...written]);
      revisions.set("head-" + String(number), files);
      revisions.set("merge-" + String(number), files);
      parents.set("merge-" + String(number), base);
      pulls.set(number, pull);
      branches.set(change.branch, number);
      return { ...pull };
    }),
    pullRequest: vi.fn<RepositoryWriter["pullRequest"]>((_repo, number) => {
      const pull = pulls.get(number);
      if (!pull) throw new Error("Missing fake pull request");
      return Promise.resolve({ ...pull });
    }),
    changedFiles: vi.fn<RepositoryWriter["changedFiles"]>((_repo, revision) => {
      const before = parents.get(revision);
      const after = revisions.get(revision);
      return Promise.resolve(
        [...new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])]
          .filter((path) => before?.get(path) !== after?.get(path))
          .sort(),
      );
    }),
    cancelAutoMerge: vi.fn(() => Promise.resolve()),
    close: vi.fn<RepositoryWriter["close"]>((_repo, number) => {
      const pull = pulls.get(number);
      if (pull) pull.state = "closed";
      return Promise.resolve();
    }),
    mergeWhenAllowed: vi.fn<RepositoryWriter["mergeWhenAllowed"]>(
      (_repo, _number, _head, beforeSend) =>
        beforeSend?.() ?? Promise.resolve(),
    ), // Branch protection is pending.
  } satisfies RepositoryWriter;
  return { git, pulls, revisions, commits };
}
