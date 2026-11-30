---
title: Handle a broken readiness pipe even while the child reports connected
author: MfgAkilae
date: 2026-11-30
branch: fix/186-isolated-fixture-startup
id: l-a99428d7
scope: repo
status: active
src: agent
touches:
  - e2e/fixture-process.ts
  - e2e/identity-server.ts
  - e2e/isolated-settings.ts
  - packages/db/test/browser-fixture-schema.db.test.ts
---

## Decided

Handle a failed readiness write and the IPC disconnect notification through the same cleanup. A parent waiting for the child can use its exit status even if the close event never arrives.

## Tried and ruled out

Checking connected before sending was insufficient. Pausing the real child at readiness, disconnecting the parent, then releasing the native send produced EPIPE while the child still reported connected. On Windows, waiting only for close left the parent waiting after the child had exited.

## Watch out

To reproduce the ordering, keep the child event loop paused across the parent disconnect and release it through a separate pipe. Waiting for the child to process its disconnect first exercises an earlier branch. Launch these tests without the image API URL override, since that override selects the shared image database fixture path.

In the code: e2e/identity-server.ts, e2e/fixture-process.ts, packages/db/test/browser-fixture-schema.db.test.ts; NSGFW_FIXTURE_API_URL.
