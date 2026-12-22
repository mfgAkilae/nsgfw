import { createHash, generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ForeignBranch, githubApp } from "@nsgfw/git";
import { keyVaultSecrets } from "../src/terraform-github.js";

const json = (value: unknown) => Promise.resolve(Response.json(value));
const href = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
function sentBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== "string")
    throw new Error("Expected a JSON request");
  return JSON.parse(init.body) as unknown;
}

it("uses the configured Key Vault reference and a repo-scoped installation token", async () => {
  const reference = "https://nsgfw-test.vault.azure.net/secrets/github-app";
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
  const now = Date.parse("2026-01-01T00:00:00Z");
  const credential = {
    getToken: vi.fn(() => Promise.resolve({ token: "fake-vault-token" })),
  };
  const vault = vi.fn<typeof fetch>((input, init) => {
    expect(href(input)).toBe(reference + "?api-version=7.4");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer fake-vault-token",
    );
    return json({ value: privateKey });
  });
  const repo = {
    owner: "test",
    name: "terraform",
    baseBranch: "release/network",
  };
  let mergeable = "blocked";
  let autoMerge = true;
  const github = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(href(input));
    const token = new Headers(init?.headers).get("authorization") ?? "";
    expect(url.hostname).toBe("api.github.com");
    if (
      url.pathname.endsWith("/installation") ||
      url.pathname.endsWith("/access_tokens")
    ) {
      const payload = token.split(".")[1] ?? "";
      expect(
        JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
      ).toEqual({
        iss: "613",
        iat: now / 1000 - 60,
        exp: now / 1000 + 540,
      });
      if (url.pathname.endsWith("/installation")) return json({ id: 78 });
      expect(sentBody(init)).toEqual({
        repositories: ["terraform"],
      });
      return json({
        token: "fake-installation",
        expires_at: "2026-01-01T01:00:00Z",
      });
    }
    expect(token).toBe("Bearer fake-installation");
    if (url.pathname.endsWith("/git/ref/heads/release/network"))
      return json({ object: { sha: "base" } });
    if (url.pathname.endsWith("/contents/main.tf")) {
      expect(url.searchParams.get("ref")).toBe("release/network");
      return json({ encoding: "base64", content: "dGVzdAo=" });
    }
    if (url.pathname === "/repos/test/terraform")
      return json({
        allow_auto_merge: autoMerge,
        allow_squash_merge: true,
      });
    if (url.pathname === "/repos/test/terraform/pulls/1")
      return json({
        number: 1,
        state: "open",
        node_id: "PR1",
        head: { sha: "expected" },
        mergeable_state: mergeable,
      });
    if (url.pathname === "/graphql") {
      expect(mergeable).toBe("blocked");
      expect((sentBody(init) as { variables: unknown }).variables).toEqual({
        id: "PR1",
        head: "expected",
        method: "SQUASH",
      });
      return json({
        data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR1" } } },
      });
    }
    if (url.pathname === "/repos/test/terraform/pulls/1/merge") {
      expect(["clean", "unstable"]).toContain(mergeable);
      expect(init?.method).toBe("PUT");
      expect(sentBody(init)).toEqual({
        sha: "expected",
        merge_method: "squash",
      });
      return json({ merged: true });
    }
    throw new Error("Unexpected GitHub request");
  });
  const git = githubApp({
    appId: "613",
    privateKeySecret: reference,
    readSecret: keyVaultSecrets(credential, vault),
    fetch: github,
    now: () => now,
  });
  expect(
    await Promise.all([
      git.allowsAutoMerge(repo),
      git.readFile(repo, "main.tf"),
    ]),
  ).toEqual([true, "test\n"]);
  expect(credential.getToken).toHaveBeenCalledWith(
    "https://vault.azure.net/.default",
  );
  const before = vi.mocked(github).mock.calls.length;
  await git.mergeWhenAllowed(repo, 1, "stale");
  expect(vi.mocked(github).mock.calls).toHaveLength(before + 1);
  await git.mergeWhenAllowed(repo, 1, "expected");
  autoMerge = false;
  const blocked = github.mock.calls.length;
  await git.mergeWhenAllowed(repo, 1, "expected");
  expect(
    github.mock.calls
      .slice(blocked)
      .map(([url]) => new URL(href(url)).pathname),
  ).toEqual(["/repos/test/terraform/pulls/1", "/repos/test/terraform"]);
  mergeable = "clean";
  await git.mergeWhenAllowed(repo, 1, "expected");
  // Only an optional check is pending or failed. GitHub refuses auto-merge for
  // a pull request that can merge now.
  mergeable = "unstable";
  for (autoMerge of [false, true]) {
    const unstable = github.mock.calls.length;
    await git.mergeWhenAllowed(repo, 1, "expected");
    expect(
      github.mock.calls
        .slice(unstable)
        .map(([url]) => new URL(href(url)).pathname),
    ).toEqual([
      "/repos/test/terraform/pulls/1",
      "/repos/test/terraform",
      "/repos/test/terraform/pulls/1/merge",
    ]);
  }
  expect(vault).toHaveBeenCalledTimes(1);
});

it("checks Drift after Git object preparation and again before PR creation on branch resume", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "release" };
  const origin = "/repos/test/terraform/";
  const change = {
    branch: "nsgfw/step",
    title: "Step",
    files: new Map([["nsgfw.contract.json", "{}"]]),
  };
  let headExists = false;
  let drift = false;
  let induceDrift = true;
  let refs = 0;
  let pulls = 0;
  const provider = vi.fn<typeof fetch>((input, init) => {
    const path = new URL(href(input)).pathname;
    const method = init?.method;
    if (path === origin + "installation") return json({ id: 1 });
    if (path.endsWith("/access_tokens"))
      return json({
        token: "installation",
        expires_at: "2034-01-01T00:00:00Z",
      });
    if (path === origin + "pulls" && method === "GET") return json([]);
    if (path === origin + "git/ref/heads/nsgfw/step")
      return headExists
        ? json({ object: { sha: "head" } })
        : Promise.resolve(new Response(null, { status: 404 }));
    if (path === origin + "git/ref/heads/release")
      return json({ object: { sha: "base" } });
    if (path === origin + "git/commits/base")
      return json({ tree: { sha: "before" } });
    if (path === origin + "git/commits/head")
      return json({
        message: change.title,
        tree: { sha: "after" },
        parents: [{ sha: "base" }],
      });
    if (path === origin + "git/trees") {
      if (headExists && induceDrift) drift = true;
      return json({ sha: "after" });
    }
    if (path === origin + "git/commits") {
      if (induceDrift) drift = true;
      return json({ sha: "head" });
    }
    if (path === origin + "git/refs") {
      refs++;
      headExists = true;
      if (!induceDrift) drift = true; // Drift after ref, before actual PR creation.
      return json({});
    }
    if (path === origin + "pulls" && method === "POST") {
      pulls++;
      return json({
        number: 1,
        state: "open",
        html_url: "https://example.test/1",
        head: { sha: "head" },
      });
    }
    throw new Error("Unexpected GitHub request " + path);
  });
  const git = githubApp({
    appId: "613",
    privateKeySecret: "fake",
    readSecret: () =>
      Promise.resolve(
        privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
    fetch: provider,
    now: () => Date.parse("2030-01-01"),
  });
  const beforeCreate = vi.fn(() =>
    drift ? Promise.reject(new Error("Root Drift")) : Promise.resolve(),
  );
  const attempt = () => git.publish(repo, { ...change, beforeCreate });
  await expect(attempt()).rejects.toThrow("Root Drift");
  expect({ refs, pulls }).toEqual({ refs: 0, pulls: 0 });
  drift = false;
  induceDrift = false;
  await expect(attempt()).rejects.toThrow("Root Drift");
  expect({ refs, pulls }).toEqual({ refs: 1, pulls: 0 });
  drift = false;
  induceDrift = true;
  await expect(attempt()).rejects.toThrow("Root Drift");
  expect({ refs, pulls }).toEqual({ refs: 1, pulls: 0 });
  drift = false;
  induceDrift = false;
  await expect(attempt()).resolves.toMatchObject({ number: 1 });
  expect({ refs, pulls }).toEqual({ refs: 1, pulls: 1 });
});

it("replaces an existing bootstrap file only while it holds the expected bytes", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "main" };
  const origin = "/repos/test/terraform/";
  const blob = (content: string) =>
    createHash("sha1")
      .update("blob " + String(content.length) + "\0" + content)
      .digest("hex");
  const base: Record<string, string> = {
    "a.json": "{}",
    "b.json": '{"nsgs":{"x":{}}}',
    "c.json": "{}",
  };
  const trees: unknown[] = [];
  const provider = vi.fn<typeof fetch>((input, init) => {
    const path = new URL(href(input)).pathname;
    if (path === origin + "installation") return json({ id: 1 });
    if (path.endsWith("/access_tokens"))
      return json({
        token: "installation",
        expires_at: "2034-01-01T00:00:00Z",
      });
    if (path === origin + "pulls")
      return json(
        init?.method === "POST"
          ? {
              number: 1,
              state: "open",
              html_url: "https://example.test/1",
              head: { sha: "head" },
            }
          : [],
      );
    if (path === origin + "git/ref/heads/main")
      return json({ object: { sha: "base" } });
    if (path.startsWith(origin + "contents/")) {
      const content = base[path.slice((origin + "contents/").length)];
      if (content !== undefined) return json({ sha: blob(content) });
    }
    if (path === origin + "git/commits/base")
      return json({ tree: { sha: "before" } });
    if (path === origin + "git/trees") {
      trees.push(sentBody(init));
      return json({ sha: "after" });
    }
    if (path === origin + "git/commits") return json({ sha: "head" });
    if (path === origin + "git/refs") return json({});
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  const git = githubApp({
    appId: "1",
    privateKeySecret: "secret",
    readSecret: () =>
      Promise.resolve(
        privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
    fetch: provider,
  });
  await git.publish(repo, {
    branch: "nsgfw/bootstrap",
    title: "Bootstrap",
    addOnly: true,
    files: new Map(
      ["a.json", "b.json", "c.json", "d.json"].map((path) => [path, "empty"]),
    ),
    replaces: new Map([
      ["a.json", "{}"],
      ["b.json", "{}"],
    ]),
  });
  expect(trees).toEqual([
    {
      base_tree: "before",
      tree: ["a.json", "d.json"].map((path) => ({
        path,
        mode: "100644",
        type: "blob",
        content: "empty",
      })),
    },
  ]);
});

it("names the pull request of a branch that holds commits nsgfw did not write", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "release" };
  const origin = "/repos/test/terraform/";
  let merged = false;
  let recorded = true;
  const provider = vi.fn<typeof fetch>((input) => {
    const path = new URL(href(input)).pathname;
    if (path === origin + "installation") return json({ id: 1 });
    if (path.endsWith("/access_tokens"))
      return json({
        token: "installation",
        expires_at: "2034-01-01T00:00:00Z",
      });
    if (path === origin + "pulls") return json(recorded ? [{ number: 7 }] : []);
    if (path === origin + "pulls/7")
      return json({
        number: 7,
        html_url: "https://github.com/test/terraform/pull/7",
        node_id: "PR7",
        state: merged ? "closed" : "open",
        merged,
        merge_commit_sha: "merge",
        head: { sha: "pushed" },
      });
    if (path === origin + "git/ref/heads/nsgfw/step")
      return json({ object: { sha: "pushed" } });
    if (path === origin + "git/commits/pushed")
      return json({
        message: "Reviewer",
        tree: { sha: "other" },
        parents: [{ sha: "head" }],
      });
    throw new Error("Unexpected GitHub request " + path);
  });
  const git = githubApp({
    appId: "1",
    privateKeySecret: "secret",
    readSecret: () =>
      Promise.resolve(privateKey.export({ format: "pem", type: "pkcs8" })),
    fetch: provider,
  });
  const publish = () =>
    git
      .publish(repo, {
        branch: "nsgfw/step",
        title: "Step",
        files: new Map([["nsgfw.contract.json", "{}"]]),
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  const open = await publish();
  expect(open).toBeInstanceOf(ForeignBranch);
  expect(open).toMatchObject({
    message: "The deployment branch contains unexpected changes",
    pull: { number: 7, state: "open", headSha: "pushed" },
  });
  merged = true;
  expect(await publish()).toMatchObject({
    pull: { number: 7, state: "merged", mergeSha: "merge" },
  });
  // The branch exists, but its pull request was never created.
  recorded = false;
  const bare = await publish();
  expect(bare).toBeInstanceOf(ForeignBranch);
  expect(bare).toMatchObject({ pull: undefined });
});

it("lists the files a merge commit changed against its first parent from complete trees", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "main" };
  const origin = "/repos/test/terraform/";
  const merge = "a".repeat(40);
  const parent = "b".repeat(40);
  let truncated = false;
  const trees: Record<string, object[]> = {
    after: [
      { path: "roots", type: "tree", mode: "040000", sha: "t1" },
      {
        path: "roots/nsgfw.contract.json",
        type: "blob",
        mode: "100644",
        sha: "c2",
      },
      { path: "roots/main.tf", type: "blob", mode: "100755", sha: "m1" },
      { path: "extra.tf", type: "blob", mode: "100644", sha: "e1" },
    ],
    before: [
      { path: "roots", type: "tree", mode: "040000", sha: "t0" },
      {
        path: "roots/nsgfw.contract.json",
        type: "blob",
        mode: "100644",
        sha: "c1",
      },
      { path: "roots/main.tf", type: "blob", mode: "100644", sha: "m1" },
      { path: "old.tf", type: "blob", mode: "100644", sha: "o1" },
      { path: "README.md", type: "blob", mode: "100644", sha: "r1" },
    ],
  };
  const provider = vi.fn<typeof fetch>((input) => {
    const path = new URL(href(input)).pathname;
    if (path === origin + "installation") return json({ id: 1 });
    if (path.endsWith("/access_tokens"))
      return json({
        token: "installation",
        expires_at: "2034-01-01T00:00:00Z",
      });
    if (path === origin + "git/commits/" + merge)
      return json({ tree: { sha: "after" }, parents: [{ sha: parent }] });
    if (path === origin + "git/commits/" + parent)
      return json({ tree: { sha: "before" }, parents: [] });
    const tree = /\/git\/trees\/(\w+)$/.exec(path)?.[1];
    if (tree && trees[tree])
      return json({
        truncated: tree === "after" && truncated,
        tree: trees[tree],
      });
    throw new Error("Unexpected GitHub request " + path);
  });
  const git = githubApp({
    appId: "613",
    privateKeySecret: "fake",
    readSecret: () =>
      Promise.resolve(
        privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
    fetch: provider,
    now: () => Date.parse("2030-01-01"),
  });
  expect(await git.changedFiles(repo, merge)).toEqual([
    "README.md",
    "extra.tf",
    "old.tf",
    "roots/main.tf",
    "roots/nsgfw.contract.json",
  ]);
  expect(
    provider.mock.calls
      .map(([url]) => new URL(href(url)))
      .filter((url) => url.pathname.includes("/git/trees/"))
      .map((url) => url.searchParams.get("recursive")),
  ).toEqual(["1", "1"]);
  truncated = true;
  await expect(git.changedFiles(repo, merge)).rejects.toThrow("incomplete");
  await expect(git.changedFiles(repo, parent)).rejects.toThrow("no parent");
  await expect(git.changedFiles(repo, "main")).rejects.toThrow(
    "Invalid repository revision",
  );
});

it("reads the newest commit of a Data contract file at the pinned base revision", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "main" };
  const sha = "c".repeat(40);
  const requests: URL[] = [];
  const provider = vi.fn<typeof fetch>((input) => {
    const url = new URL(href(input));
    if (url.pathname.endsWith("/installation")) return json({ id: 1 });
    if (url.pathname.endsWith("/access_tokens"))
      return json({
        token: "installation",
        expires_at: "2034-01-01T00:00:00Z",
      });
    requests.push(url);
    if (url.pathname === "/repos/test/terraform/commits")
      return json(
        url.searchParams.get("path") === "envs/a/nsgfw.contract.json"
          ? [
              {
                sha,
                author: { login: "j-doe" },
                commit: {
                  author: { name: "J. Doe", date: "2026-11-30T07:00:00Z" },
                  committer: { date: "2026-11-30T08:00:00Z" },
                },
              },
            ]
          : [],
      );
    throw new Error("Unexpected GitHub request " + url.pathname);
  });
  const git = githubApp({
    appId: "613",
    privateKeySecret: "fake",
    readSecret: () =>
      Promise.resolve(
        privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
    fetch: provider,
    now: () => Date.parse("2030-01-01"),
  });
  const base = "b".repeat(40);
  await expect(
    git.lastCommit?.(repo, "envs/a/nsgfw.contract.json", base),
  ).resolves.toEqual({
    sha,
    author: "j-doe",
    committedAt: "2026-11-30T08:00:00Z",
  });
  expect(requests[0]?.searchParams.get("sha")).toBe(base);
  expect(requests[0]?.searchParams.get("per_page")).toBe("1");
  await expect(git.lastCommit?.(repo, "other.json")).resolves.toBeNull();
  expect(requests[1]?.searchParams.get("sha")).toBe("main");
  await expect(
    git.lastCommit?.(repo, "envs/a/nsgfw.contract.json", "main"),
  ).rejects.toThrow("Invalid repository revision");
});

// GitHub returns a file of 1-100 MB from the contents API without its bytes
// (encoding "none", content ""); the Git blobs API returns them. A Data
// contract takes about 730 bytes per NSG rule, so a root module with about
// 1,400 rules passes 1 MB.
it("reads a Data contract file larger than 1 MB at a revision", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repo = { owner: "test", name: "terraform", baseBranch: "main" };
  const origin = "/repos/test/terraform/";
  const revision = "a".repeat(40);
  const path = "lz/nsgfw.contract.json";
  const bytes =
    JSON.stringify({ nsgs: { pad: "x".repeat(1_500_000) } }, null, 2) + "\n";
  const size = Buffer.byteLength(bytes);
  const blob = createHash("sha1")
    .update("blob " + String(size) + "\0" + bytes)
    .digest("hex");
  const git = githubApp({
    appId: "613",
    privateKeySecret: "fake",
    readSecret: () =>
      Promise.resolve(
        privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
    now: () => Date.parse("2030-01-01"),
    fetch: (input) => {
      const url = new URL(href(input));
      if (url.pathname === origin + "installation") return json({ id: 1 });
      if (url.pathname.endsWith("/access_tokens"))
        return json({ token: "t", expires_at: "2034-01-01T00:00:00Z" });
      if (url.pathname === origin + "contents/" + path) {
        expect(url.searchParams.get("ref")).toBe(revision);
        return json({
          type: "file",
          encoding: "none",
          content: "",
          size,
          sha: blob,
        });
      }
      if (url.pathname === origin + "git/blobs/" + blob)
        return json({
          sha: blob,
          size,
          encoding: "base64",
          content: Buffer.from(bytes).toString("base64"),
        });
      throw new Error("Unexpected GitHub request " + url.pathname);
    },
  });
  await expect(git.readFile(repo, path, revision)).resolves.toBe(bytes);
});
