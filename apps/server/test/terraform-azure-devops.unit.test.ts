import { expect, it, vi } from "vitest";
import {
  azureDevOps,
  AzureDevOpsError,
  ForeignBranch,
  GitProviderUnavailable,
  gitProviders,
  type RepositoryWriter,
} from "@nsgfw/git";
import {
  azureDevOpsFake,
  mergeTypePolicy,
  reviewerPolicy,
  type FakePull,
} from "./azure-devops-fake.js";

function setup(files?: Record<string, string>) {
  const fake = azureDevOpsFake(files ? { files } : {});
  const getToken = vi.fn(fake.credential.getToken);
  const git = azureDevOps({ credential: { getToken }, fetch: fake.fetch });
  return { fake, git, getToken, repo: fake.settings };
}

const contract = '{"nsgs":{}}\n';
const change = {
  branch: "nsgfw/env/v1/step-0",
  title: "nsgfw Version 1 step 1",
  files: new Map([["roots/a/nsgfw.contract.json", contract]]),
};
const calls = (fake: ReturnType<typeof azureDevOpsFake>, from = 0) =>
  fake.requests
    .slice(from)
    .map(
      (request) =>
        request.method +
        " " +
        request.path
          .slice(request.path[4] === "repositories" ? 6 : -1)
          .join("/"),
    );
const policy = (
  id: string,
  settings: Record<string, unknown> = {},
  isBlocking = true,
) => ({ isEnabled: true, isBlocking, type: { id }, settings });
const step = (version: number) => ({
  branch: "nsgfw/env/v" + String(version) + "/step-0",
  title: "nsgfw Version " + String(version) + " step 1",
  files: new Map([
    ["roots/a/nsgfw.contract.json", JSON.stringify({ revision: version })],
  ]),
});
const options = (mergeStrategy: string) => ({
  mergeStrategy,
  deleteSourceBranch: false,
  transitionWorkItems: false,
});

it("publishes one step through REST 7.1 with the Tool identity token and recovers it by branch", async () => {
  const { fake, git, getToken, repo } = setup();
  const base = fake.head("main");
  const beforeCreate = vi.fn(() => Promise.resolve());
  const pull = await git.publish(repo, { ...change, beforeCreate });
  expect(new Set(getToken.mock.calls.map(([scope]) => scope))).toEqual(
    new Set(["499b84ac-1321-427f-aa17-267ca6975798/.default"]),
  );
  expect(
    fake.requests.map((request) => request.url.searchParams.get("api-version")),
  ).toEqual(fake.requests.map(() => "7.1"));
  expect(fake.requests[0]?.url.pathname).toBe(
    "/contoso/Network%20Platform/_apis/git/repositories/landing%20zones/pullrequests",
  );
  expect(calls(fake)).toEqual([
    "GET pullrequests",
    "GET refs",
    "GET refs",
    "GET commits/" + String(base),
    expect.stringMatching(/^GET trees\/[a-f0-9]{40}$/),
    "POST pushes",
    "POST pullrequests",
  ]);
  expect(fake.requests[1]?.url.searchParams.get("filter")).toBe(
    "heads/" + change.branch,
  );
  expect(fake.requests[0]?.url.searchParams.get("searchCriteria.status")).toBe(
    "all",
  );
  expect(fake.requests[5]?.body).toEqual({
    refUpdates: [{ name: "refs/heads/" + change.branch, oldObjectId: base }],
    commits: [
      {
        comment: change.title,
        changes: [
          {
            changeType: "add",
            item: { path: "/roots/a/nsgfw.contract.json" },
            newContent: {
              content: Buffer.from(contract).toString("base64"),
              contentType: "base64encoded",
            },
          },
        ],
      },
    ],
  });
  expect(fake.requests[6]?.body).toEqual({
    sourceRefName: "refs/heads/" + change.branch,
    targetRefName: "refs/heads/main",
    title: change.title,
  });
  expect(beforeCreate).toHaveBeenCalledTimes(2);
  expect(pull).toEqual({
    number: 1,
    url: "https://dev.azure.com/contoso/Network%20Platform/_git/landing%20zones/pullrequest/1",
    headSha: fake.head(change.branch),
    state: "open",
  });
  expect(fake.file(change.branch, "roots/a/nsgfw.contract.json")).toBe(
    contract,
  );

  const count = fake.requests.length;
  expect(await git.publish(repo, change)).toEqual(pull);
  expect(await git.publish(repo, { ...change, recoverOnly: true })).toEqual(
    pull,
  );
  expect(calls(fake, count).some((call) => call.startsWith("POST"))).toBe(
    false,
  );
  expect(
    await git.publish(repo, {
      ...change,
      branch: "nsgfw/env/v9/step-0",
      recoverOnly: true,
    }),
  ).toBeNull();
});

it("checks Drift before the push and again before the pull request on branch resume", async () => {
  const { fake, git, repo } = setup();
  const drift = vi.fn(() => Promise.reject(new Error("Root Drift")));
  await expect(
    git.publish(repo, { ...change, beforeCreate: drift }),
  ).rejects.toThrow("Root Drift");
  expect(fake.head(change.branch)).toBeUndefined();
  let checks = 0;
  const later = () =>
    ++checks === 2
      ? Promise.reject(new Error("Root Drift"))
      : Promise.resolve();
  await expect(
    git.publish(repo, { ...change, beforeCreate: later }),
  ).rejects.toThrow("Root Drift");
  expect(fake.head(change.branch)).toBeDefined();
  expect(fake.pulls.size).toBe(0);
  const resumed = vi.fn(() => Promise.resolve());
  await expect(
    git.publish(repo, { ...change, beforeCreate: resumed }),
  ).resolves.toMatchObject({ number: 1 });
  expect(resumed).toHaveBeenCalledTimes(1);
  expect(calls(fake).filter((call) => call === "POST pushes")).toHaveLength(1);
});

it("adds only missing bootstrap files, skips an unchanged step and rejects a branch someone changed", async () => {
  const { fake, git, repo } = setup({
    "nsgfw.tf": "custom\n",
    "README.md": "x\n",
  });
  const bootstrap = await git.publish(repo, {
    branch: "nsgfw/env/bootstrap/abc",
    title: "Bootstrap nsgfw Terraform",
    addOnly: true,
    files: new Map([
      ["nsgfw.tf", "default\n"],
      ["nsgfw.contract.json", "{}\n"],
    ]),
  });
  expect(bootstrap?.state).toBe("open");
  expect(fake.files("nsgfw/env/bootstrap/abc")).toEqual([
    "README.md",
    "nsgfw.contract.json",
    "nsgfw.tf",
  ]);
  expect(fake.file("nsgfw/env/bootstrap/abc", "nsgfw.tf")).toBe("custom\n");
  expect(
    await git.publish(repo, {
      branch: "nsgfw/env/noop",
      title: "Nothing",
      files: new Map([["README.md", "x\n"]]),
    }),
  ).toBeNull();
  expect(fake.head("nsgfw/env/noop")).toBeUndefined();

  await git.publish(repo, change);
  fake.pushAs(change.branch, "extra.tf", "resource {}\n");
  await expect(git.publish(repo, change)).rejects.toThrow("unexpected changes");
  // The caller closes the step with the pull request in its current state.
  await expect(git.publish(repo, change)).rejects.toMatchObject({
    pull: { number: 2, state: "open", headSha: fake.head(change.branch) },
  });
  await expect(git.publish(repo, change)).rejects.toBeInstanceOf(ForeignBranch);
});

it("replaces an existing bootstrap file only while it holds the expected bytes", async () => {
  const { fake, git, repo } = setup({
    "a/nsgfw.contract.json": "{}",
    "b/nsgfw.contract.json": '{"nsgs":{"x":{}}}',
    "c/nsgfw.contract.json": "{}",
  });
  const restore = {
    branch: "nsgfw/env/bootstrap/def",
    title: "Bootstrap nsgfw Terraform",
    addOnly: true,
    files: new Map(
      ["a", "b", "c"].map((root) => [root + "/nsgfw.contract.json", contract]),
    ),
    replaces: new Map(
      ["a", "b"].map((root) => [root + "/nsgfw.contract.json", "{}"]),
    ),
  };
  const pull = await git.publish(repo, restore);
  const file = (root: string) =>
    fake.file(restore.branch, root + "/nsgfw.contract.json");
  expect(["a", "b", "c"].map(file)).toEqual([
    contract,
    '{"nsgs":{"x":{}}}',
    "{}",
  ]);
  // A resumed publication recognizes its own commit.
  expect(await git.publish(repo, restore)).toEqual(pull);
});

it("maps pull request states, reads the merge commit and abandons once", async () => {
  const { fake, git, repo } = setup();
  const pull = await git.publish(repo, change);
  if (!pull) throw new Error("Missing pull request");
  const merge = fake.complete(pull.number);
  const merged = await git.pullRequest(repo, pull.number);
  expect(merged).toMatchObject({
    state: "merged",
    mergeSha: merge,
    headSha: pull.headSha,
  });
  expect(typeof merged.mergedAt).toBe("string");
  expect(await git.readFile(repo, "roots/a/nsgfw.contract.json", merge)).toBe(
    contract,
  );
  const read = fake.requests.at(-1);
  expect(read?.accept).toBe("application/octet-stream");
  expect(read?.url.searchParams.get("versionDescriptor.versionType")).toBe(
    "commit",
  );
  expect(read?.url.searchParams.get("path")).toBe(
    "/roots/a/nsgfw.contract.json",
  );
  expect(await git.readFile(repo, "missing.tf", merge)).toBeNull();
  expect(await git.readFile(repo, "roots/a/nsgfw.contract.json")).toBe(
    contract,
  );
  await expect(git.readFile(repo, "x", "main")).rejects.toThrow(
    "Invalid repository revision",
  );
  expect(await git.baseRevision?.(repo)).toBe(merge);

  const second = await git.publish(repo, {
    ...change,
    branch: "nsgfw/env/v2/step-0",
    files: new Map([["b.json", "{}"]]),
  });
  if (!second) throw new Error("Missing second pull request");
  await git.close(repo, second.number);
  expect(fake.requests.at(-1)?.body).toEqual({ status: "abandoned" });
  expect(await git.pullRequest(repo, second.number)).toMatchObject({
    state: "closed",
  });
  const count = fake.requests.length;
  await git.close(repo, second.number);
  expect(calls(fake, count)).toEqual(["GET pullrequests/2"]);
});

it("lists repository files strictly at a revision", async () => {
  const { fake, git, repo } = setup({ "b/main.tf": "a\n", "a.tf": "b\n" });
  const base = fake.head("main");
  if (!base) throw new Error("Missing base");
  expect(await git.listFiles(repo, base)).toEqual(["a.tf", "b/main.tf"]);
  const linked = fake.commit(
    new Map([["link.tf", { mode: "120000", objectId: fake.blob("a.tf") }]]),
    [base],
    "Symlink",
  );
  await expect(git.listFiles(repo, linked)).rejects.toThrow("incomplete");
  fake.refs.set("refs/heads/main", linked);
  expect(await git.listFiles(repo)).toEqual([]);
});

it("completes a pull request at once, or requests auto-complete under blocking policies, with an allowed merge type", async () => {
  const { fake, git, repo } = setup();
  const first = await git.publish(repo, change);
  if (!first) throw new Error("Missing pull request");
  const beforeSend = vi.fn(() => Promise.resolve());
  let count = fake.requests.length;
  await git.mergeWhenAllowed(repo, first.number, "0".repeat(40), beforeSend);
  expect(calls(fake, count)).toEqual(["GET pullrequests/1"]);
  count = fake.requests.length;
  await git.mergeWhenAllowed(repo, first.number, first.headSha, beforeSend);
  expect(beforeSend).toHaveBeenCalledTimes(1);
  expect(calls(fake, count)).toEqual([
    "GET pullrequests/1",
    "GET ",
    "GET configurations",
    "GET refs",
    "PATCH pullrequests/1",
  ]);
  expect(
    fake.requests
      .find((request) => request.path.at(-1) === "configurations")
      ?.url.searchParams.get("refName"),
  ).toBe("refs/heads/main");
  expect(fake.requests.at(-2)?.url.searchParams.get("filter")).toBe(
    "heads/" + change.branch,
  );
  expect(fake.requests.at(-1)?.body).toEqual({
    status: "completed",
    lastMergeSourceCommit: { commitId: first.headSha },
    completionOptions: options("squash"),
  });
  expect(fake.pulls.get(1)?.status).toBe("completed");

  fake.policies.push(
    policy(reviewerPolicy, { minimumApproverCount: 1 }),
    policy(mergeTypePolicy, {
      allowSquash: false,
      allowNoFastForward: false,
      allowRebase: true,
      allowRebaseMerge: true,
    }),
  );
  fake.control.policiesSatisfied = false;
  const second = await git.publish(repo, step(2));
  if (!second) throw new Error("Missing second pull request");
  await git.mergeWhenAllowed(repo, second.number, second.headSha, beforeSend);
  expect(
    fake.requests.find((request) => request.path.at(-1) === "connectionData")
      ?.url.pathname,
  ).toBe("/contoso/_apis/connectionData");
  expect(fake.requests.at(-1)?.body).toEqual({
    autoCompleteSetBy: { id: fake.identity },
    completionOptions: options("rebase"),
  });
  expect(fake.pulls.get(2)).toMatchObject({
    status: "active",
    autoCompleteSetBy: { id: fake.identity },
  });
  count = fake.requests.length;
  await git.mergeWhenAllowed(repo, second.number, second.headSha, beforeSend);
  expect(calls(fake, count)).toEqual(["GET pullrequests/2"]);
  await git.cancelAutoMerge?.(repo, second.number);
  expect(fake.requests.at(-1)?.body).toEqual({
    autoCompleteSetBy: { id: "00000000-0000-0000-0000-000000000000" },
  });
  expect(fake.pulls.get(2)?.autoCompleteSetBy).toBeUndefined();
  count = fake.requests.length;
  await git.cancelAutoMerge?.(repo, second.number);
  expect(calls(fake, count)).toEqual(["GET pullrequests/2"]);
  await git.mergeWhenAllowed(repo, second.number, second.headSha, beforeSend);
  fake.satisfyPolicies();
  expect(await git.pullRequest(repo, second.number)).toMatchObject({
    state: "merged",
  });

  fake.policies.splice(
    0,
    2,
    policy(mergeTypePolicy, {
      allowSquash: false,
      allowNoFastForward: false,
      allowRebase: false,
      allowRebaseMerge: false,
    }),
  );
  const third = await git.publish(repo, step(3));
  if (!third) throw new Error("Missing third pull request");
  count = fake.requests.length;
  await git.mergeWhenAllowed(repo, third.number, third.headSha);
  expect(calls(fake, count).some((call) => call.startsWith("PATCH"))).toBe(
    false,
  );

  fake.policies.splice(0, 1, policy(mergeTypePolicy, { useSquashMerge: true }));
  await git.mergeWhenAllowed(repo, third.number, third.headSha);
  expect(fake.pulls.get(3)).toMatchObject({
    status: "completed",
    completionOptions: { mergeStrategy: "squash" },
  });

  fake.control.mergeStatus = "conflicts";
  const fourth = await git.publish(repo, step(4));
  if (!fourth) throw new Error("Missing fourth pull request");
  count = fake.requests.length;
  await git.mergeWhenAllowed(repo, fourth.number, fourth.headSha);
  expect(calls(fake, count)).toEqual(["GET pullrequests/4"]);
});

it("falls back to auto-complete after a refused completion and leaves a moved head alone", async () => {
  const { fake, git, repo } = setup();
  const pull = await git.publish(repo, change);
  if (!pull) throw new Error("Missing pull request");
  let refused = 0;
  fake.control.fail = (request) =>
    request.method === "PATCH" &&
    (request.body as { status?: string }).status === "completed" &&
    refused++ === 0
      ? 412
      : undefined;
  await git.mergeWhenAllowed(repo, pull.number, pull.headSha);
  expect(fake.pulls.get(1)).toMatchObject({
    status: "completed",
    autoCompleteSetBy: { id: fake.identity },
  });

  const moved = await git.publish(repo, step(2));
  if (!moved) throw new Error("Missing second pull request");
  fake.control.fail = (request) => {
    if (request.method !== "PATCH") return undefined;
    fake.pushAs(step(2).branch, "late.tf", "x");
    return 409;
  };
  await git.mergeWhenAllowed(repo, moved.number, moved.headSha);
  expect(fake.pulls.get(2)?.status).toBe("active");
  expect(fake.pulls.get(2)?.autoCompleteSetBy).toBeUndefined();
  expect(
    fake.requests.filter((request) => request.method === "PATCH"),
  ).toHaveLength(3);
});

it("surfaces 401, 403 and the 203 sign-in page, and recovers from 409 on push and pull request creation", async () => {
  const { fake, git, repo } = setup();
  fake.control.fail = () => 401;
  await expect(git.allowsAutoMerge(repo)).rejects.toEqual(
    new AzureDevOpsError(401),
  );
  fake.control.fail = (request) =>
    request.path.at(-1) === "pushes" ? 403 : undefined;
  await expect(git.publish(repo, change)).rejects.toMatchObject({
    status: 403,
  });
  fake.control.fail = () => 203;
  await expect(git.baseRevision?.(repo)).rejects.toMatchObject({
    status: 203,
  });
  fake.control.fail = () => undefined;
  expect(await git.allowsAutoMerge(repo)).toBe(true);
  await expect(
    git.allowsAutoMerge({ ...repo, baseBranch: "missing" }),
  ).rejects.toThrow("Invalid base branch revision");

  const base = fake.head("main");
  if (!base) throw new Error("Missing base");
  const branch = "refs/heads/" + change.branch;
  fake.control.fail = (request) => {
    if (request.path.at(-1) !== "pushes" || fake.refs.has(branch))
      return undefined;
    fake.refs.set(branch, base);
    return 409;
  };
  await expect(git.publish(repo, change)).rejects.toThrow("unexpected changes");

  // Another replica pushed the same commit first.
  fake.refs.set(
    branch,
    fake.commit(
      new Map([
        ["README.md", { mode: "100644", objectId: fake.blob("network\n") }],
        [
          "roots/a/nsgfw.contract.json",
          { mode: "100644", objectId: fake.blob(contract) },
        ],
      ]),
      [base],
      change.title,
    ),
  );
  const head = fake.refs.get(branch);
  if (!head) throw new Error("Missing concurrent head");
  fake.control.fail = (request) => {
    if (request.method !== "POST" || request.path.at(-1) !== "pullrequests")
      return undefined;
    const concurrent: FakePull = {
      pullRequestId: 7,
      status: "active",
      mergeStatus: "succeeded",
      isDraft: false,
      title: change.title,
      sourceRefName: branch,
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: head },
      createdBy: { id: fake.identity },
    };
    fake.pulls.set(7, concurrent);
    return 409;
  };
  await expect(git.publish(repo, change)).resolves.toMatchObject({
    number: 7,
    headSha: head,
    state: "open",
  });
});

it("routes each repository to its provider and refuses an unconfigured one", async () => {
  const { git, repo } = setup();
  const github = { ...git, readFile: vi.fn(() => Promise.resolve("github")) };
  const gitHubRepository = { owner: "o", name: "n", baseBranch: "main" };
  const routed = gitProviders({ AzureDevOps: git });
  expect(routed.providers).toEqual(["AzureDevOps"]);
  await expect(routed.readFile(gitHubRepository, "x")).rejects.toEqual(
    new GitProviderUnavailable("GitHub"),
  );
  expect(await routed.allowsAutoMerge(repo)).toBe(true);
  const both = gitProviders({ GitHub: github, AzureDevOps: git });
  expect(both.providers).toEqual(["GitHub", "AzureDevOps"]);
  expect(await both.readFile(gitHubRepository, "x")).toBe("github");
  expect(github.readFile).toHaveBeenCalledWith(
    gitHubRepository,
    "x",
    undefined,
  );
});

it("lists every file a merge changed against its first parent, across all commits of the pull request", async () => {
  const { fake, git, repo } = setup();
  const pull = await git.publish(repo, change);
  if (!pull) throw new Error("Missing pull request");
  fake.pushAs(change.branch, "extra.tf", "resource {}\n");
  const merge = fake.complete(pull.number);
  expect(await git.pullRequest(repo, pull.number)).toMatchObject({
    state: "merged",
    headSha: fake.head(change.branch),
    mergeSha: merge,
  });
  expect(await git.changedFiles(repo, merge)).toEqual([
    "extra.tf",
    "roots/a/nsgfw.contract.json",
  ]);
  const base = fake.commit(new Map(), [], "Root");
  await expect(git.changedFiles(repo, base)).rejects.toThrow("no parent");
  await expect(git.changedFiles(repo, "main")).rejects.toThrow(
    "Invalid repository revision",
  );
});

it("reads the newest commit that changed a Data contract file at a revision, also through the provider router", async () => {
  const path = "roots/a/nsgfw.contract.json";
  const { fake, git, repo } = setup({ [path]: contract, "README.md": "a\n" });
  const initial = fake.head("main");
  if (!initial) throw new Error("Missing base");
  const entry = (content: string) => ({
    mode: "100644",
    objectId: fake.blob(content),
  });
  const edited = fake.commit(
    new Map([
      [path, entry("{}\n")],
      ["README.md", entry("a\n")],
    ]),
    [initial],
    "Hand edit",
    "J. Doe",
  );
  const unrelated = fake.commit(
    new Map([
      [path, entry("{}\n")],
      ["README.md", entry("b\n")],
    ]),
    [edited],
    "Docs",
  );
  fake.refs.set("refs/heads/main", unrelated);
  const count = fake.requests.length;
  const found = await git.lastCommit?.(repo, path, unrelated);
  expect(found).toMatchObject({ sha: edited, author: "J. Doe" });
  expect(found?.committedAt).toMatch(/^2026-01-01T/);
  expect(calls(fake, count)).toEqual(["GET commits"]);
  const query = fake.requests[count]?.url.searchParams;
  expect(Object.fromEntries(query ?? [])).toEqual({
    "searchCriteria.itemPath": "/" + path,
    "searchCriteria.itemVersion.version": unrelated,
    "searchCriteria.itemVersion.versionType": "commit",
    "searchCriteria.$top": "1",
    "api-version": "7.1",
  });
  expect(await git.lastCommit?.(repo, path, initial)).toMatchObject({
    sha: initial,
    author: "nsgfw",
  });
  expect(await git.lastCommit?.(repo, "other.json", unrelated)).toBeNull();
  await expect(git.lastCommit?.(repo, path, "main")).rejects.toThrow(
    "Invalid repository revision",
  );

  const github = { ...git, lastCommit: vi.fn(() => Promise.resolve(null)) };
  const routed = gitProviders({ GitHub: github, AzureDevOps: git });
  const before = fake.requests.length;
  expect(await routed.lastCommit?.(repo, path)).toMatchObject({ sha: edited });
  expect(
    fake.requests[before]?.url.searchParams.get(
      "searchCriteria.itemVersion.versionType",
    ),
  ).toBe("branch");
  expect(github.lastCommit).not.toHaveBeenCalled();
  const withoutHistory: RepositoryWriter = { ...git };
  delete withoutHistory.lastCommit;
  expect(
    await gitProviders({ AzureDevOps: withoutHistory }).lastCommit?.(
      repo,
      path,
    ),
  ).toBeNull();
});

it("reads the source branch before it completes and leaves a pull request alone whose head Azure DevOps has not caught up with", async () => {
  const { fake, git, repo } = setup();
  const pull = await git.publish(repo, change);
  if (!pull) throw new Error("Missing pull request");
  fake.pushAs(change.branch, "extra.tf", "resource {}\n", true);
  expect(await git.pullRequest(repo, pull.number)).toMatchObject({
    state: "open",
    headSha: pull.headSha,
  });
  const beforeSend = vi.fn(() => Promise.resolve());
  await git.mergeWhenAllowed(repo, pull.number, pull.headSha, beforeSend);
  expect(fake.pulls.get(1)).toMatchObject({ status: "active" });
  expect(fake.pulls.get(1)?.autoCompleteSetBy).toBeUndefined();

  fake.policies.push(policy(reviewerPolicy, { minimumApproverCount: 1 }));
  fake.control.policiesSatisfied = false;
  const count = fake.requests.length;
  await git.mergeWhenAllowed(repo, pull.number, pull.headSha, beforeSend);
  expect(calls(fake, count).some((call) => call.startsWith("PATCH"))).toBe(
    false,
  );
  expect(fake.pulls.get(1)?.autoCompleteSetBy).toBeUndefined();
  expect(beforeSend).toHaveBeenCalledTimes(2);
  expect(fake.files("main")).not.toContain("extra.tf");
});

it("falls back to auto-complete after any other refusal, reports a policy rejection and keeps throttling retryable", async () => {
  const { fake, git, repo } = setup();
  const pull = await git.publish(repo, change);
  if (!pull) throw new Error("Missing pull request");
  fake.control.fail = (request) =>
    request.method === "PATCH" &&
    (request.body as { status?: string }).status === "completed"
      ? 400
      : undefined;
  await git.mergeWhenAllowed(repo, pull.number, pull.headSha);
  expect(fake.pulls.get(1)).toMatchObject({
    status: "completed",
    autoCompleteSetBy: { id: fake.identity },
  });

  const throttled = await git.publish(repo, step(2));
  if (!throttled) throw new Error("Missing second pull request");
  fake.control.fail = (request) =>
    request.method === "PATCH" &&
    (request.body as { status?: string }).status === "completed"
      ? 429
      : undefined;
  await expect(
    git.mergeWhenAllowed(repo, throttled.number, throttled.headSha),
  ).rejects.toEqual(new AzureDevOpsError(429));
  expect(fake.pulls.get(2)?.autoCompleteSetBy).toBeUndefined();

  fake.control.fail = () => undefined;
  fake.control.mergeStatus = "rejectedByPolicy";
  const rejected = await git.publish(repo, step(3));
  if (!rejected) throw new Error("Missing third pull request");
  expect(rejected.rejectedByPolicy).toBe(true);
  const count = fake.requests.length;
  await git.mergeWhenAllowed(repo, rejected.number, rejected.headSha);
  expect(calls(fake, count)).toEqual(["GET pullrequests/3"]);
  const accepted = fake.pulls.get(3);
  if (!accepted) throw new Error("Missing fake pull request");
  accepted.mergeStatus = "succeeded";
  expect(
    (await git.pullRequest(repo, rejected.number)).rejectedByPolicy,
  ).toBeUndefined();
});

it("pages branch refs to the exact name and waits once for a short Retry-After", async () => {
  const fake = azureDevOpsFake();
  const sleep = vi.fn(() => Promise.resolve());
  const git = azureDevOps({
    credential: fake.credential,
    fetch: fake.fetch,
    sleep,
  });
  const repo = fake.settings;
  const base = fake.head("main");
  if (!base) throw new Error("Missing base");
  fake.refs.delete("refs/heads/main");
  for (const suffix of ["-a", "-b", "-c"])
    fake.refs.set("refs/heads/main" + suffix, base);
  fake.refs.set("refs/heads/main", base);
  fake.control.refsPage = 2;
  expect(await git.baseRevision?.(repo)).toBe(base);
  const pages = fake.requests.filter(
    (request) => request.path.at(-1) === "refs",
  );
  expect(pages.map((request) => request.url.searchParams.get("$top"))).toEqual([
    "1000",
    "1000",
  ]);
  expect(pages[1]?.url.searchParams.get("continuationToken")).toBe("2");
  fake.refs.delete("refs/heads/main");
  await expect(git.baseRevision?.(repo)).rejects.toThrow(
    "Invalid base branch revision",
  );
  fake.refs.set("refs/heads/main", base);

  let throttled = 0;
  fake.control.fail = () => (throttled++ === 0 ? 429 : undefined);
  fake.control.retryAfter = "2";
  expect(await git.allowsAutoMerge(repo)).toBe(true);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(2000);

  throttled = 0;
  fake.control.retryAfter = "120";
  await expect(git.allowsAutoMerge(repo)).rejects.toEqual(
    new AzureDevOpsError(429),
  );
  throttled = 0;
  fake.control.retryAfter = undefined;
  await expect(git.allowsAutoMerge(repo)).rejects.toEqual(
    new AzureDevOpsError(429),
  );
  expect(sleep).toHaveBeenCalledTimes(1);
});
