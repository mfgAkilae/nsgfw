---
title: "Published OpenAPI patterns must not rely on Zod regex flags or Zod's IPv6 regex"
author: MfgAkilae
date: 2026-12-08
branch: t3/api-import-validation-bughunt
cost: { minutes: 39, tokens: 400688 }
id: l-c7d220c6
scope: repo
status: active
src: agent
touches:
  - apps/server/src/deployment-routes.ts
  - apps/server/src/http.ts
  - packages/model/test/json-schema-patterns.unit.test.ts
  - packages/model/src/environments.ts
  - packages/model/src/schemas.ts
  - packages/model/test/json-schema-ipv6.unit.test.ts
  - packages/model/src/ipv6-pattern.ts
  - packages/model/src/tool-paths.ts
---

## Decided
Zod schemas that end up in the OpenAPI document spell out both letter cases instead of using the /i flag, and IPv6 fields publish a pattern that also accepts a dotted IPv4 tail. Runtime validation stays exactly as before; only the published JSON Schema changes.

## Tried and ruled out
Treating it as a server validation problem: Fastify never validates these bodies with the Zod JSON Schemas (the openapi transform is documentation only), the server parses with Zod. So uppercase GUIDs or ::ffff:10.0.0.5 are accepted and stored; only clients that trust the document reject them, or reject the API's own responses.

## Watch out
Zod 4.6.7 toJSONSchema writes pattern = regex.source and drops flags. It also checks IPv6 at runtime with the URL parser (accepts ::ffff:10.0.0.5) but publishes a hex-only regex. Any new .regex(/.../i) or z.ipv6()/z.cidrv6() in a published schema reintroduces the mismatch.

In the code:
- packages/model/src/environments.ts (subscriptionId, groupId, baseBranch), packages/model/src/schemas.ts (asgId via anyCase), packages/model/src/ipv6-pattern.ts (ipv6()/cidrv6() with .meta({ pattern })), packages/model/src/tool-paths.ts
- Tests: packages/model/test/json-schema-patterns.unit.test.ts, packages/model/test/json-schema-ipv6.unit.test.ts
- Equivalence checks: 800k random strings for the flag-free regexes, 2M candidates for the IPv6 pattern against Zod's isValidIPv6, 0 differences
