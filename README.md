<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/hero-light.svg" />
    <img alt="nsgfw — Central firewall console for Azure Network Security Groups" src="docs/images/hero-dark.svg" width="100%" />
  </picture>
</p>

<h1 align="center">nsgfw</h1>

<p align="center">
  <strong>A central firewall console for Azure Network Security Groups.</strong><br />
  Author intent-based rules once, preview every generated NSG rule and write step, enforce scoped approvals, and roll out safely across subscriptions via ARM or Terraform/OpenTofu PRs.
</p>

<p align="center">
  <a href="https://github.com/mfgAkilae/nsgfw/actions/workflows/ci.yml"><img src="https://github.com/mfgAkilae/nsgfw/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/mfgAkilae/nsgfw/pkgs/container/nsgfw"><img src="https://img.shields.io/badge/GHCR-ghcr.io%2Fmfgakilae%2Fnsgfw-515ee3?logo=github" alt="GHCR Container Image" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169e1?logo=postgresql&logoColor=white" alt="PostgreSQL 17" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white" alt="TypeScript" />
</p>

<p align="center">
  <a href="https://ko-fi.com/mfgakilae"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support nsgfw on Ko-fi" /></a>
</p>

<p align="center">
  <a href="#console-tour">Console Tour</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#deployment-modes">ARM &amp; Terraform Modes</a> ·
  <a href="#install">Install</a> ·
  <a href="#local-development">Local Development</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

## Why nsgfw?

Managing Azure Network Security Groups across dozens of VNets and subscriptions quickly turns into priority collisions, copy-pasted CIDR lists, blind edits, and risky cutovers. **nsgfw** brings classic enterprise firewall operations to native Azure NSGs without adding a single inline appliance or packet-processing hop.

| Challenge with raw Azure NSGs                          | How **nsgfw** solves it                                                                                                                   |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Rules scattered across per-subnet NSGs & subscriptions | **One central Rule Base** with named Address, Service, Service Tag, and Managed/External ASG objects organized into drag-and-drop Folders |
| Manual priority numbering & accidental shadowing       | **Deterministic Translation Engine** places rules by Zone Coverage, keeps stable NSG rule identities, and enforces denies on both sides   |
| Risky in-place edits without impact visibility         | **Isolated Change Sets** with live NSG diff Preview, Azure Policy pre-check, Tool-path self-lockout guard, and optimistic Rebase          |
| Uncoordinated cross-subnet or cross-subscription swaps | **Crossing-flow Write Order** with configurable Settle times and Managed ASG member-step barriers across Environments                     |
| Out-of-band portal changes & silent policy drift       | **Continuous Drift Detection** with guided **Adopt** or **Overwrite**, plus read-only AVNM, NIC-NSG, and Traffic Analytics visibility     |
| Coarse Azure RBAC & weak audit trails                  | **Scoped Roles & Approvals** (`None`, `Approver`, `Four-eyes`), step-up sign-in, and a **SHA-256 hash-chained Audit Log** with SIEM pull  |

---

## Console Tour

> All screenshots automatically adapt to GitHub's Light and Dark themes and were captured directly from the live **nsgfw** console.

### 1. Central Rule Base & Folders

Organize cross-subscription policies in a single searchable rule table with named objects, drag-and-drop Folders, change-ticket references, expiry dates, hit counts, and a persistent Change Set bar showing affected NSGs and write steps in real time.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-rule-base-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/console-rule-base-light.png" />
  <img alt="nsgfw Rule Base with Folders and active Change Set bar" src="docs/images/console-rule-base-dark.png" width="100%" />
</picture>

### 2. Deterministic Change Set Preview & Review

Before anything reaches Azure or Git, **Review** renders every generated inbound and outbound Azure NSG rule (`priority`, `direction`, `prefixes`, `protocol`, `port`), verifies Tool paths against self-lockout, runs Azure Policy pre-checks, and shows the exact ordered write plan.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/console-preview-light.png" />
  <img alt="nsgfw Review dialog displaying translated Azure NSG rules and ordered write steps" src="docs/images/console-preview-dark.png" width="100%" />
</picture>

### 3. Ordered Deployments & Settle Times

Every committed Version executes an ordered write plan that respects cross-NSG and cross-Environment dependencies, confirms each write via ARM GET readback, enforces Settle times between dependent steps, and surfaces actionable per-write errors and retries.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-deployments-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/console-deployments-light.png" />
  <img alt="nsgfw Deployment write plan with settle times, confirmation states, and per-write retry" src="docs/images/console-deployments-dark.png" width="100%" />
</picture>

### 4. Zone Detail & Read-Only Security Layers

Inspect the effective inbound and outbound policy on any managed subnet alongside read-only Azure Virtual Network Manager (**AVNM**) security admin rules, platform exceptions, NIC-level NSGs, and Traffic Analytics flows.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-security-layers-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/console-security-layers-light.png" />
  <img alt="nsgfw Zone view showing AVNM security admin rules and platform exceptions above Managed NSG rules" src="docs/images/console-security-layers-dark.png" width="100%" />
</picture>

---

## How It Works

```mermaid
flowchart LR
    A["1. Draft in Change Set<br/>Rules · Objects · Zones · Folders"] --> B["2. Live Preview & Checks<br/>NSG Diff · Policy · Tool Paths"]
    B --> C["3. Scoped Approval<br/>None · Approver · Four-eyes"]
    C --> D["4. Immutable Version<br/>Pinned Inventory · Hash-Chained Audit"]
    D --> E{"5. Ordered Rollout<br/>Crossing Flows + Settle Barriers"}
    E -->|ARM Mode| F["Direct ARM Writes<br/>+ GET Readback Confirmation"]
    E -->|Terraform Mode| G["GitHub / Azure DevOps PRs<br/>nsgfw.contract.json + Azure Observation"]
    F --> H["6. Continuous Drift & Flows<br/>Adopt · Overwrite · AVNM & NIC Layers"]
    G --> H
```

### Core Guarantees

- **Zero inline data-plane bottleneck:** nsgfw compiles directly into native Azure Network Security Groups and Application Security Groups — no virtual appliances, no routing hops, and existing NSGs can be adopted in place ([ADR 0003](docs/adr/0003-adopt-existing-nsgs-in-place.md)).
- **Safe cutovers at scale:** Writes are ordered by crossing flows with configurable Settle times ([ADR 0023](docs/adr/0023-writes-are-ordered-only-by-crossing-flows-with-a-settle-time.md)), spanning Environments ([ADR 0025](docs/adr/0025-the-write-order-spans-environments.md)), and Managed ASG membership changes use member-step barriers instead of quadratic edge graphs ([ADR 0024](docs/adr/0024-asg-membership-is-written-as-atoms-in-member-steps.md)).
- **Least-privilege security architecture:** Separate Microsoft Entra Directory and Azure Tool principals ([ADR 0013](docs/adr/0013-backend-sign-in-and-separate-directory-and-azure-principals.md)), split PostgreSQL schema-owner vs. API vs. worker logins ([ADR 0015](docs/adr/0015-separate-migrate-step-protects-audit-log.md)), fresh interactive sign-in for approvals and role changes, and a tamper-evident SHA-256 audit chain with NDJSON SIEM export.
- **Full automation API:** Fetch the OpenAPI 3.1 specification at `GET /api/openapi.json` and authenticate scripts or CI pipelines with Entra bearer tokens using the exact same scoped Role model as the console.

---

## Deployment Modes

Choose per Environment whether **nsgfw** writes directly to Azure Resource Manager or drives your existing Infrastructure-as-Code pipelines via pull requests. Both modes share the same Rule Base, Preview, Approvals, Drift detection, and Audit Log.

| Capability             | ARM Mode                                                   | Terraform / OpenTofu Mode                                                         |
| ---------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Delivery mechanism** | Direct ARM PUT/PATCH writes from the Deployment Worker     | Pull requests updating `nsgfw.contract.json` on **GitHub** or **Azure DevOps**    |
| **Confirmation**       | ARM GET readback after each write + Settle barrier         | Merge watch + live Azure observation confirming the applied target                |
| **Git & IaC state**    | Not required                                               | Owned by your repository and CI/CD pipeline; supports auto-merge/auto-complete    |
| **Drift handling**     | Detect NSG, subnet & ASG drift; **Adopt** or **Overwrite** | Also detects hand-edited Data Contract files; PR-based **Overwrite** or **Adopt** |
| **Azure RBAC needed**  | Custom Reader + scoped NSG/Subnet/ASG Writer roles         | Custom Reader only (pipeline keeps its own apply credentials)                     |

---

## Install

Install a release from the `nsgfw-installation` archive attached to every successful CI run on `main`. Each archive pins the exact multi-platform image digest published to `ghcr.io/mfgakilae/nsgfw` in that run — do not pull the moving `main` tag.

| Target                            | Guide                                                                   | Prerequisites                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| One Linux host with Docker        | [On-premises installation with Docker Compose](infra/compose/README.md) | Docker Compose, OpenSSL, `setfacl`, GitHub CLI, Entra app registration with certificate, web TLS certificate |
| Azure Container Apps in your VNet | [Azure installation](infra/installation/README.md)                      | Azure CLI, Terraform or OpenTofu, `jq`, `psql`, rights to create the Azure resources and Entra application   |

### Azure installation

Use the [guided Instance installation](infra/installation/README.md) with the release image digest. It provisions Azure Container Apps inside your VNet, PostgreSQL Flexible Server, Key Vault, and the least-privilege Entra / Azure identity setup.

### On-premises installation

Follow the [step-by-step Docker Compose guide](infra/compose/README.md). It configures PostgreSQL 17 with TLS, the API and Deployment Worker processes, and an HTTPS reverse proxy, mounting the Tool identity certificate from a protected directory.

---

## Key Operational Concepts

The sections below summarize key runtime safeguards referenced by the installation guides. For complete PostgreSQL grant scripts, rolling-upgrade fences, REST endpoints, and migration notes, see the [Operations, Migrations, and Runtime Grants Reference](docs/operations-reference.md).

### Change set Preview

Every Rule, Object, or Zone edit records an immutable revision in PostgreSQL and triggers a debounced background Preview (`NSGFW_PREVIEW_DEBOUNCE_MS`, default `150 ms`; `NSGFW_PREVIEW_WORKERS` threads). The console shows live affected-NSG and write-step counts in the commit bar, while **Review** renders the full per-NSG rule diff, usage counts, and ordered write plan filtered by the reader's Scope.

See [Change set Preview details](docs/operations-reference.md#change-set-preview), [slot sizing](docs/performance/preview-slots-29cb5350/README.md), and [Preview size benchmarks](docs/performance/preview-size-238/PROFILE.md).

### Tool paths and no self-lockout

Configure `NSGFW_TOOL_SUBNET_IDS` (to exclude the subnets hosting nsgfw from Zone onboarding) and `NSGFW_TOOL_PATHS` (and optional additions under **Admin → Instance → Manage Tool paths**) so **Review**, **Commit**, and automatic **Rule expiry** verify that critical management and dependency flows remain permitted across every Version. Any allow-to-deny change on a protected path requires explicit confirmation with an audited reason.

See [Tool paths and no self-lockout details](docs/operations-reference.md#tool-paths-and-no-self-lockout).

### Terraform Environments on GitHub

Connect a GitHub App (`NSGFW_GITHUB_APP_ID` and `NSGFW_GITHUB_APP_KEY_SECRET` Key Vault URI) with Contents and Pull Requests write access and Checks/Metadata read access. Each Environment targets a repository, base branch, and root layout (`.` or `roots/{subscriptionId}`). nsgfw bootstraps the default HCL module, opens one pull request per ordered write step modifying only `nsgfw.contract.json`, detects contract hand-edits alongside Azure drift, and waits for live Azure observation before confirming each step. Azure DevOps Services repositories are supported through the same workflow using Entra tokens.

See [Terraform Environments on GitHub](docs/operations-reference.md#terraform-environments-on-github) and [Terraform Environments on Azure DevOps](docs/operations-reference.md#terraform-environments-on-azure-devops).

---

## Local Development

Requires **Node.js 24**, **pnpm 10.32.1**, and **PostgreSQL 17**.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Point `DATABASE_URL` to a PostgreSQL database you control, run migrations with the schema owner, and start the combined API + Worker process:

```sh
node apps/server/dist/index.js --role migrate
node apps/server/dist/index.js --role all
```

- Console & API listen on `APP_PORT` (default `8080`).
- Internal probes listen on `HEALTH_PORT` (default `8081`) at `/livez` and `/readyz`.
- Use `--role api` and `--role worker` to run processes independently.

### Quality Checks

```sh
pnpm lint
pnpm format:check
pnpm run licenses
pnpm test:unit
```

For database integration tests (`pnpm test:db`) and Playwright browser tests (`pnpm test:e2e`), point `DATABASE_URL` to disposable PostgreSQL 17 databases (after `pnpm build` and `pnpm exec playwright install chromium`).

CI splits database tests across 12 shards. Each shard uses three Vitest workers with separate PostgreSQL clusters to isolate roles and locks. Run `DB_SHARD=3/12 pnpm test:db` to repeat one shard serially on one cluster. To run it in parallel, also set `DB_WORKER_PORTS=5432,5433,5434` with a separate disposable cluster on each port and the same host, credentials and database name as `DATABASE_URL`.

Parallel workers get a 15-second default per test. CI runs `pnpm test:db packages/db/test/deployment-view-size.db.test.ts` separately with `DB_SHARD` unset and excludes that file from the parallel run. This keeps competing workers off the runner during the three-second SQL latency check.

CI splits console tests across four jobs with a fresh database in each. To repeat a shard, run `pnpm test:e2e --shard=1/4`.

---

## Documentation

| Document                                                                 | Description                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| [Architecture Overview](docs/design/architecture.md)                     | System boundaries, package structure, translation model, and security design                |
| [Glossary](GLOSSARY.md)                                                  | Canonical domain terminology (`Zone`, `Change set`, `Coverage`, `Settle time`, `Drift`)     |
| [Architecture Decision Records](docs/adr/)                               | Design decisions for rule placement, write ordering, ASG barriers, Terraform mode, and RBAC |
| [Operations & Runtime Grants Reference](docs/operations-reference.md)    | Complete guide to Entra sign-in, scoped RBAC, SIEM audit pull, migrations, and SQL grants   |
| [Version Export Format](docs/version-export.md)                          | JSON export schema and REST API for portable policy snapshots                               |
| [Backup, Recovery & Exit Runbook](docs/runbooks/backup-recovery-exit.md) | Database restore markers, Recovery mode, and clean offboarding                              |
| [Alert Channel Runbook](docs/runbooks/alert-channel.md)                  | Alerting setup for drift, rule expiry, and deployment health                                |
| [Nightly Azure Integration Runbook](docs/runbooks/nightly-azure.md)      | Dedicated Azure subscription, federated OIDC identity, and live NSG lifecycle test          |
| [Implementation Backlog](https://github.com/mfgAkilae/nsgfw/issues/48)   | Delivery roadmap and tracked milestones                                                     |

---

## License

Released under the [MIT License](LICENSE) with open-source dependencies only ([ADR 0002](docs/adr/0002-mit-licence-and-open-source-dependencies-only.md)).
