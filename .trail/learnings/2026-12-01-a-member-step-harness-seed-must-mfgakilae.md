---
title: A member step harness seed must report Managed ASGs as the inventory poll does
author: MfgAkilae
date: 2026-12-01
branch: feat/230-nsg-nic-edges
id: l-7f8ea6d7
scope: repo
status: active
src: agent
touches:
  - GLOSSARY.md
  - README.md
  - apps/server/test/terraform-member-steps.db.test.ts
  - docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md
  - docs/design/translation-engine.md
  - docs/performance/member-steps-209/MEASURE.md
  - docs/performance/member-steps-209/repro/member-arm.sh
  - docs/performance/member-steps-209/repro/member-client.mjs
  - docs/performance/member-steps-209/repro/member-estate.mjs
  - docs/performance/member-steps-209/repro/member-setup.mjs
---

## Watch out
A seed for the member step harness (docs/performance/member-steps-209, member-estate.mjs) must deliver the inventory as the poll does: asgUnsupported false and the tool marker on the Managed ASGs. Otherwise the Deployed state lists Managed ASGs through the IP fallback, every atom lands in step 1, and a boundary measurement measures nothing. That is also why #209 never saw the quadratic boundary case.

## Decided
The app-asgs variant of the harness seeds the Deployed state that way, and the 209 base scenario stays unchanged.

In the code: docs/performance/member-steps-209/member-estate.mjs, docs/performance/nsg-nic-barriers-230/.
