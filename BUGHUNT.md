# BUGHUNT 2026-12-03

- Start: Thu Dec 3 09:52:14 WEST 2026
- Arbeits-Branch: `fix/bughunt-2026-12-03` (von `main` @ `5ddc7ac6`)
- Ende spätestens: 2026-12-03 19:52 WEST

## System (lokal)

| Feld                | Wert                                                      |
| ------------------- | --------------------------------------------------------- |
| Hostname            | Endorian                                                  |
| OS                  | Windows 11 Pro 10.0.26300 (Git Bash 5.3, MINGW64)         |
| Node.js             | v25.4.0 (CI: 24)                                          |
| pnpm                | 10.32.1 über corepack-Shim im Scratchpad (nicht auf PATH) |
| Docker              | Docker Desktop 29.5.3, Linux-Engine                       |
| PostgreSQL 17 lokal | nein (nur als Container)                                  |
| bash                | GNU bash 5.3.15 (Git Bash)                                |

Kein Linux-Host: test:db, test:e2e, Image-Build und `scripts/test-image.sh` laufen delegiert oder in einem lokalen Linux-Container (node:24-bookworm), Unit-Tests lokal.

## Rechner

| Hostname | environmentId                                | Zweck                                                                                                                    | letzter Thread                                                                                            | Aufräumstatus                            |
| -------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Endorian | lokal (ce4285ed-8207-4f63-a402-4ad2362bf2fc) | Code, Unit-Tests, gezielte db-Tests gegen Container `nsgfw-bughunt-20261203-pg` (127.0.0.1:55433), Linux-CI im Container | Baseline, val1 (fertig, aufgeräumt), val2 (läuft); Base Image `node:24-bookworm` neu gepullt und belassen | offen: `nsgfw-bughunt-20261203-pg` läuft |

Vorgefunden (nicht von dieser Session): Container `nsgfw-bughunt-20261202-pg` und `nsgfw-bughunt-20261202-runner` aus der gescheiterten Session vom 02.12. (Thread „Fehler finden, belegen und beheben“, Status failed). Nicht angefasst.

## CI-Schritte (aus .github/workflows/ci.yml, contract-mocks.yml, infra-mocks.yml)

ci.yml (ubuntu-latest, Service postgres:17-alpine, `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/nsgfw_test`):

1. `pnpm install --frozen-lockfile`
2. `pnpm build`
3. `pnpm lint`
4. `pnpm format:check`
5. `pnpm run licenses`
6. `pnpm test:unit`
7. `pnpm test:db`
8. `pnpm exec playwright install --with-deps chromium`
9. `pnpm --filter @nsgfw/model test:browser`
10. `createdb nsgfw_e2e`; `DATABASE_URL=…/nsgfw_e2e pnpm test:e2e`
11. `docker build --tag nsgfw:ci .`
12. `bash scripts/test-image.sh nsgfw:ci`

contract-mocks.yml (nur bei Änderungen in packages/contract, packages/engine, pnpm-lock.yaml): Matrix terraform 1.15.7 / tofu 1.13.10 × azurerm 4/5:
`pnpm install --frozen-lockfile`; `pnpm exec tsc -b packages/contract`; `$CLI fmt -check -recursive packages/contract`; `node packages/contract/test/terraform-mocks.mjs $CLI $MAJOR`.

infra-mocks.yml (nur bei Änderungen in infra/, packages/azure/src/roles.json): `$CLI fmt -check -recursive infra`; `bash infra/instance/modules/migration/tests/wait.sh`; `bash infra/instance/modules/migration/tests/update.sh $CLI`; `bash infra/installation/tests/scripts.sh`; je Modul (infra/installation, infra/installation/access, infra/instance, infra/environment-access, infra/tests/linked-access) `init -input=false -backend=false [-lockfile=readonly]`, `validate`, `test`.

Regel: test:db, test:e2e, test-image.sh höchstens ein Lauf gleichzeitig über alle Rechner.

## Ausgangszustand (main @ 5ddc7ac6)

Lokal (Windows, Node 25.4, nur Hinweis, CI nutzt Node 24):

- `pnpm install --frozen-lockfile` 1 s (Store warm), `pnpm build` 23 s: grün.
- Gezielte db-Tests (`schema.db.test.ts`, `preview.db.test.ts`) gegen postgres:17-alpine-Container: grün, 15 s.
- App-Start: `--role migrate` als `nsgfw_migrate` auf leerer DB (2 s), Grants wie in `scripts/test-image.sh` (test-image-roles, grant-audit-runtime, grant-drift-runtime, grant-pgboss-runtime, verify-hosting-grants), dann `node scripts/test-recovery-probe.ts --role all` als `nsgfw_tool` (Fixture-Identity statt Entra, keine Azure-Calls): `/livez` 200, `/readyz` 200 nach < 1 s, Console `/` 200, `/api/openapi.json` 200 (45 Paths, 53 Operations). Danach beendet.
- Ohne Fixture-Identity bricht `--role all` mit „The Recovery check requires a Tool identity.“ bzw. mit ENTRA_* ohne erreichbare Managed Identity mit der generischen Meldung „Runtime failed …“ ab (erwartet, kein Azure-Zugriff erlaubt).

Linux (delegiert, Thread „nsgfw Linux-CI Baseline 5ddc7ac6“ auf Endorian; Script `linux-ci.sh` im Scratchpad: Runner node:24-bookworm + postgres:17-alpine im selben Network-Namespace, Image-Build und test-image.sh auf dem Docker-Host), main @ 5ddc7ac6, 09:59–10:45:

| Schritt            | Ergebnis                                                                                                                                                                                                                              | Sekunden |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| install            | grün                                                                                                                                                                                                                                  | 9        |
| build              | grün                                                                                                                                                                                                                                  | 14       |
| lint               | grün                                                                                                                                                                                                                                  | 36       |
| format:check       | grün                                                                                                                                                                                                                                  | 7        |
| licenses           | grün                                                                                                                                                                                                                                  | 1        |
| test:unit          | grün                                                                                                                                                                                                                                  | 13       |
| test:db            | grün (61 Files, 691 Tests, 17 skipped)                                                                                                                                                                                                | 2460     |
| playwright install | grün                                                                                                                                                                                                                                  | 37       |
| test:browser       | grün                                                                                                                                                                                                                                  | 2        |
| test:e2e           | rot: 33 failed, 53 passed – Umgebung, nicht Code: „sorry, too many clients already“ (Playwright startet ohne `workers` 50 % der Kerne = 16 Workers auf Endorian statt 2 auf ubuntu-latest mit 4 vCPU; PostgreSQL max_connections 100) | 108      |
| docker build       | grün                                                                                                                                                                                                                                  | 48       |
| test-image.sh      | rot – Umgebung: Git Bash konvertiert `/grants/…` in einen Windows-Pfad                                                                                                                                                                | 7        |

Korrektur im Script: e2e mit `--workers=2` (entspricht ubuntu-latest), test-image.sh mit `MSYS2_ARG_CONV_EXCL="/grants;/tmp/;/app/"` (Mount-Probe erfolgreich). e2e und Image-Test werden mit dem ersten Fix-Commit erneut gefahren; bei Rot zusätzlich auf main zum Vergleich.

## Systeme nach Risiko

1. Translation Engine und Preview (falsche/fehlende NSG-Rules, Priorities, Shadowing, Deny beidseitig, Rule-Identität, Preview vs. Write) – Agent „Engine“
2. Write Order und Deployments (Crossing Flows, Settle Time, Member-Step-Barriers, Crash/Lease/Retry, Readback, Tool-Path-Lockout) – Agent „Deployment Worker“
3. Autorisierung (Scoped Roles, Approvals, Four-eyes, Step-up, Access by Coverage, Routen) – Agent „Authz“
4. Audit Log (Hash-Chain, fehlende Einträge, SIEM-Export) – Agent „Audit/Migrations“
5. Daten und Migrations (Upgrade, Grants, Recovery Mode, Version History/Export) – Agent „Audit/Migrations“
6. Drift (Adopt, Overwrite), Terraform-Modus, Data Contract – Agent „Drift/Terraform/Import“
7. Import und Onboarding – Agent „Drift/Terraform/Import“
8. Concurrency bei Change Sets und Rebase – Agent „Drift/Terraform/Import“
9. API-Validierung (OpenAPI-Abweichungen, Eingaben) – Main
10. Console-Flows – später
11. Kosmetik

## Hypothesen

| #   | System                | Verdacht                                                                                                                                                                                                                                                  | Methode                                                                                                                                                                         | Status                                                                                                      |
| --- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| H1  | Deployments (ARM)     | Verbindungsabbruch/Timeout beim ARM-GET in Stage 2 (Drift-Pre-check) und im Overwrite-Pre-check beendet das Deployment endgültig („Live deployment pre-check unavailable.“), statt wie ein 5xx zu retryen (architecture.md „Retry unit“)                  | Write-Plan-Simulation mit Fake-Transport (Agent Deployment)                                                                                                                     | bestätigt → B1                                                                                              |
| H2  | Deployments (ARM)     | HTTP 500/Netzfehler beim Permission-Read lässt alle Writes der Subscription mit „Deployment permissions unavailable.“ scheitern                                                                                                                           | Write-Plan-Simulation                                                                                                                                                           | bestätigt → B2                                                                                              |
| H3  | Deployments (ARM)     | 403 AuthorizationFailed auf einen Write ist sofort permanent; die laut architecture.md vorgeschriebene erneute Permission-Prüfung fehlt                                                                                                                   | Write-Plan-Simulation                                                                                                                                                           | bestätigt (Test), Fix offen                                                                                 |
| H4  | Audit Log             | Writer hasht JS-Werte, PostgreSQL speichert anders (Großschreib-UUID in `setId`, Lone Surrogate in Freitext) → Hash-Chain dauerhaft „broken“, durch jeden Editor/Approver auslösbar                                                                       | Roundtrip-Test append → verify                                                                                                                                                  | bestätigt → B3                                                                                              |
| H5  | Audit Log / Terraform | Restore eines Hand-Edits wird doppelt auditiert (Provider ruft `beforeCreate` zweimal) und hält den globalen Audit-Lock während der GitHub/Azure-DevOps-Requests                                                                                          | Fake-Provider mit zwei Hook-Aufrufen, `pg_locks`                                                                                                                                | bestätigt → B4                                                                                              |
| H6  | Import                | Cycle break schließt beim gemeinsamen Onboarding zweier Zones einen Flow auf der NSG der anderen Zone ohne `cycleClosure`-Warning (ADR 0011)                                                                                                              | Property-Test mit zufälligen Legacy-NSGs (Seeds 13, 410, 953) + minimaler Test                                                                                                  | bestätigt → B5                                                                                              |
| H7  | Autorisierung         | Editor einer Zone sieht nach einem nie eingereichten Draft any→any die ganze Rule base                                                                                                                                                                    | Authz-Matrix, db-Test                                                                                                                                                           | bestätigt, aber Code folgt ADR 0012 wörtlich → Beobachtung/Manuell prüfen                                   |
| H8  | Import                | Einseitige `VirtualNetwork`-Allows schließen Flows ohne flow-genaue Note                                                                                                                                                                                  | Property-Test Seed 39                                                                                                                                                           | unbestätigt (ADR 0011 nennt VirtualNetwork-Verdikte approximativ)                                           |
| H9  | Deployments           | Write, der nie gesendet wurde, wird nach `outsideEnvironment` beim zweiten `sendBarrier` als `uncertain` markiert                                                                                                                                         | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                 |
| H10 | Audit                 | NUL (`�`) in einem Kommentar → INSERT scheitert, 500 statt 400                                                                                                                                                                                            | Code-Review                                                                                                                                                                     | bestätigt → B8 (500 statt 400, PostgreSQL 22021/22P05)                                                      |
| H11 | Autorisierung         | `claimExpiryProposal` ohne Service-Principal-Guard; `zoneScopes()` schreibt `vnetId` gemischt groß/klein (fail closed)                                                                                                                                    | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                 |
| H12 | Runtime               | `/readyz` bei verlorener DB-Verbindung                                                                                                                                                                                                                    | lokaler Start, PostgreSQL gestoppt/gestartet                                                                                                                                    | widerlegt: 503 sofort, 200 eine Sekunde nach Neustart                                                       |
| H13 | API                   | Routen fehlen in `/api/openapi.json`                                                                                                                                                                                                                      | Abgleich Routen vs. OpenAPI                                                                                                                                                     | widerlegt: nur im Recovery mode ausgeblendete Routen                                                        |
| H14 | Translation Engine    | Inkrementelle Translation verpasst die Änderung eines source-seitigen Deny, wenn in der Ziel-Zone ein Private Endpoint erscheint/verschwindet (Zone wechselt zwischen ASG-Referenz und IP-Fallback); Version ≠ volle Translation                          | Differential inkrementell vs. voll, 3000 Seeds (Fehler nur bei Endpoint-Edits, Seeds 259, 544, 621, 889, 1749)                                                                  | bestätigt → B6                                                                                              |
| H15 | Translation Engine    | Step 5 behandelt ASG-Referenzen nie als bekanntes Ziel (Beispiel 16 aus translation-engine.md scheitert)                                                                                                                                                  | Table-driven Test                                                                                                                                                               | bestätigt, Fix ändert NSG-Ausgabe → Manuell prüfen                                                          |
| H16 | Rule warnings         | Warning „not enforced for Zone X (Application Gateway v2)“ fehlt                                                                                                                                                                                          | Table-driven Test                                                                                                                                                               | bestätigt, Feature-Lücke → Manuell prüfen                                                                   |
| H17 | Translation Engine    | Step 5 lässt Source-Deny weg, obwohl sich Source-Adressen mit anderer Zone überlappen (z. B. gleiche AKS-Extra-Prefixes) → Flow-Verdikt ändert sich                                                                                                       | Property-Test Overlap-Differential                                                                                                                                              | ADR-Zweifel → Beobachtung                                                                                   |
| H18 | Rebase / Folders      | Rule-Move (POST /api/rules/actions) in einen Folder überschreibt bei Rebase eine parallele Platzierung derselben Rule in einen anderen Folder ohne Folder-Konflikt (ADR 0021)                                                                             | Race-Tests zwischen zwei Change sets (Agent Rebase/Concurrency)                                                                                                                 | bestätigt → B9                                                                                              |
| H19 | Drift / Terraform     | Drift auf einer NSG mit offenem Terraform-PR (wartet auf Merge durch Person) wird nie gemeldet, weil Writes ab PR-Publish `inflight` sind; der Apply nach dem Merge setzt sie still zurück (ADR 0010, 0026)                                               | Fake-Git + Mock-ARM, Portal-Änderung während PR offen                                                                                                                           | bestätigt → B10                                                                                             |
| H20 | Drift / Adopt         | Zwei Rule-Drifts auf einer NSG: jede Adopt erzeugt einen eigenen Change set, keiner kann deployen (exakte Adopt-Regel), nur Overwrite bleibt                                                                                                              | db-Test mit zwei Portal-Rules                                                                                                                                                   | bestätigt, Fix verlangt Designentscheidung → Manuell prüfen                                                 |
| H21 | Rebase                | Draft löscht Rule R, Head hat R verschoben → kein Konflikt                                                                                                                                                                                                | Code-Review                                                                                                                                                                     | unbestätigt (ADR 0007 mehrdeutig)                                                                           |
| H22 | Drift / Terraform     | Auto-Merge armed, GitHub merged Stunden später: dazwischen entstandene Drift ungeprüft                                                                                                                                                                    | Code-Review                                                                                                                                                                     | unbestätigt; Fix für B10 deckt es voraussichtlich mit ab                                                    |
| H23 | Drift / Overwrite     | `requestOverwrite` übergibt `automatic=false` auch für automatische Requests (`drift-overwrite.ts:126`)                                                                                                                                                   | Code-Review                                                                                                                                                                     | unbestätigt, Wirkung nur auf Audit-Scope                                                                    |
| H24 | Grants / Compose      | Getrennter Worker-Login hat nur SELECT auf `service_tag_catalog`; der tägliche Service-Tag-Refresh scheitert still, Service-Tag-Objects lassen sich nie anlegen (operations-reference.md: Worker braucht DML)                                             | db-Test mit den echten Split-Grants wie `infra/compose/grants.sh`                                                                                                               | bestätigt → B11                                                                                             |
| H25 | Grants / Upgrade      | `grants.sh` ist nicht idempotent: ab dem zweiten Lauf (und nach Upgrade über 049) erhält der Worker INSERT auf `drift_adoption`                                                                                                                           | Privilegien-Matrix vor/nach erneutem Lauf, Upgrade von Release #187/#216                                                                                                        | bestätigt, aber Migration 049 gewährt das laut Kommentar absichtlich jeder Overwrite-Rolle → Manuell prüfen |
| H26 | Daten / Upgrade       | Befülltes Upgrade 046 → aktuell verliert Daten oder bricht die Audit-Chain                                                                                                                                                                                | Seed + Migration + `verifyAuditIfDue`                                                                                                                                           | widerlegt                                                                                                   |
| H27 | Console               | Rail-Dot der Deployments zeigt einen `waiting` Deployment nicht als aktiv (console.md)                                                                                                                                                                    | Table-Test mit `renderToStaticMarkup`                                                                                                                                           | bestätigt → B12                                                                                             |
| H28 | Console               | Stage-1-Pre-check scheitert beim Commit (409 `precheckFailed` mit `detail`): CommitDialog zeigt „Reload and review“ statt Drift/Policy-Grund (`apps/web/src/Versions.tsx:148-163, 321-326, 608`)                                                          | Code-Review; Beweis braucht jsdom oder e2e                                                                                                                                      | unbestätigt (Kandidat für Linux-e2e-Runde)                                                                  |
| H29 | Console               | Review-Dialog rendert „0“, wenn `managedAsgs` für einen Scoped Reader leer ist (`DraftBar.tsx:462`)                                                                                                                                                       | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                 |
| H30 | Autorisierung         | `GET /api/versions` zeigt Description, Ticket, Committer und Change-set-ID aller Versions jedem Scoped Reader (ADR 0012: „Every API that lists … Versions … must apply the same filter“)                                                                  | Contract-Fuzzing + Scoped Viewer                                                                                                                                                | bestätigt → B13                                                                                             |
| H31 | API-Validierung       | Einzelnes UTF-16-Surrogate in Freitext (gültiges JSON) → jsonb 22P02 → 500 auf Rules, Folders, Instance Settings                                                                                                                                          | Schema-getriebenes Fuzzing (~680 Requests)                                                                                                                                      | bestätigt → B8                                                                                              |
| H32 | API-Validierung       | `from`/`to` = `…T23:59:60Z` im Audit-Filter: ajv akzeptiert, `new Date()` ungültig → 500                                                                                                                                                                  | Fuzzing                                                                                                                                                                         | bestätigt → B14                                                                                             |
| H33 | API                   | Deployment-Responses mit `schema.response` verlieren Felder (fast-json-stringify)                                                                                                                                                                         | Vergleich HTTP vs. DB-Ergebnis                                                                                                                                                  | unbestätigt (nur leeres Deployment geprüft)                                                                 |
| H34 | API                   | DELETE Schedule auf unbekannten Change set → 403 statt dokumentiert 204                                                                                                                                                                                   | Fuzzing                                                                                                                                                                         | unbestätigt                                                                                                 |
| H35 | Plattform             | Zeitzonen- oder Locale-Abhängigkeit (Datumsgrenzen, Sortierung, Groß/Klein) in Engine, Model, DB-Helpern, Console-Helpern                                                                                                                                 | Linux-Container node:24-bookworm, `pnpm test:unit` auf `b5f18d41` unter TZ=Pacific/Chatham, America/St_Johns, Asia/Kathmandu, UTC und LANG de_DE, tr_TR, C sowie ohne ICU-Daten | widerlegt: 4× 80 Files / 562 Tests grün                                                                     |
| H36 | Translation Engine    | Metamorphe Relationen (Umbenennen, Umordnen, CIDR-Split, disabled/shadowed Rule, Swap disjunkter Rules, Expandieren, Stabilität von Namen/Priorities, Azure-Constraints, Affected Zones ⊇ geänderte Flows)                                                | Metamorphes Testen, mehrere Tausend Seeds je Relation, ~43 000 inkrementelle Edits                                                                                              | widerlegt (nur dokumentiertes Verhalten oder bekannte H15/H16)                                              |
| H37 | Deployments           | Crash/Restart an jeder Step-Boundary verletzt Write Order, Settle Time, Barriers, Idempotenz oder Audit                                                                                                                                                   | Fault Injection: Kill nach jedem ARM-Request (sync k=1..41, async k=5..49) und PostgreSQL-Verbindungsabbruch nach 121 Mutations-Statements, Lease-Ablauf, frischer Worker       | widerlegt für Write Order; Nebenbefund → B15                                                                |
| H38 | Deployments           | Worker mit abgelaufenem Lease sendet nach dem letzten Permit-Check noch einen PUT parallel zum neuen Lease-Holder (`arm-deployments.ts:598`, `withRecoveryWrite` prüft den Lease nicht); ETag `If-Match` sollte einen der beiden mit 412 scheitern lassen | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                 |

## Bugs

| #   | Schweregrad    | System                                                                                           | Commit     | Test                                                                                                              | Engine/Migration/API                                                                       | Status                  |
| --- | -------------- | ------------------------------------------------------------------------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------- |
| B1  | mittel-hoch    | Deployments: Stage-2-/Overwrite-Pre-check                                                        | `69d5bba4` | `apps/server/test/versions.db.test.ts` „retries Stage 2 after a dropped connection …“                             | nein                                                                                       | Linux-Validierung offen |
| B2  | mittel         | Deployments: Permission-Check                                                                    | `23e8ab2d` | `versions.db.test.ts` „retries a Deployment after an HTTP 500 from the permission read …“                         | nein                                                                                       | Linux-Validierung offen |
| B3  | hoch           | Audit Log: Hash-Chain                                                                            | `8d138b98` | `packages/db/test/audit-hash-roundtrip.db.test.ts`, `audit-log.db.test.ts` (2 neue)                               | nein (bestehende Chains bleiben gültig)                                                    | Linux-Validierung offen |
| B4  | niedrig-mittel | Audit Log / Terraform-Stage                                                                      | `7a625d43` | `apps/server/test/terraform-drift.db.test.ts` (2 neue)                                                            | nein                                                                                       | Linux-Validierung offen |
| B5  | mittel-hoch    | Import (Engine, Import notes)                                                                    | `446ddf09` | `packages/engine/test/import.unit.test.ts` „warns about a flow that a cycle break closes …“                       | Engine: nur Import notes, keine NSG-Rules                                                  | Linux-Validierung offen |
| B6  | mittel         | Translation Engine (inkrementelle Abhängigkeiten)                                                | `0b56614e` | `packages/engine/test/incremental-endpoint.unit.test.ts`                                                          | Engine: inkrementeller Pfad liefert jetzt die volle Translation; keine neue Engine-Version | Linux-Validierung offen |
| B7  | niedrig-mittel | Deployments: 403 AuthorizationFailed auf einen Write                                             | `424dba44` | `versions.db.test.ts` „runs the permission check again after a 403 …“, „fails a write after a 403 when … missing“ | nein                                                                                       | Linux-Validierung offen |
| B8  | niedrig-mittel | API-Validierung: Freitext, den PostgreSQL nicht speichern kann (NUL, einzelnes UTF-16-Surrogate) | `014e749a` | `apps/server/test/nul-input.db.test.ts`, `apps/server/test/api-contract.db.test.ts` „refuses a lone surrogate …“  | API: 400 statt 500, sonst unverändert                                                      | Linux-Validierung offen |
| B9  | mittel         | Rebase: Folder-Konflikt bei Rule-Move                                                            | `2c3e0074` | `apps/server/test/change-set-races.db.test.ts` (3 Folder-Tests + 5 Race-Regressionstests)                         | nein                                                                                       | Linux-Validierung offen |
| B10 | hoch           | Drift im Terraform-Modus bei offenem PR                                                          | `b5f18d41` | `terraform-drift.db.test.ts` „reports Azure Drift … waits for a person to merge“, „… armed auto-merge …“          | nein (Drift-Report zeigt mehr)                                                             | Linux-Validierung offen |
| B11 | mittel         | Grants: Worker-Login und Service-Tag-Katalog                                                     | `3a833139` | `apps/server/test/serving-roles.db.test.ts` (2 Tests)                                                             | nein (nur Grant-Scripts)                                                                   | Linux-Validierung offen |
| B12 | niedrig        | Console: Deployment-Indikator in der Rail                                                        | `5e727eda` | `apps/web/test/deployment-indicator.unit.test.ts`                                                                 | nein                                                                                       | Linux-Validierung offen |
| B13 | mittel         | Autorisierung: `GET /api/versions` ohne Read-Filter                                              | `d87c4001` | `apps/server/test/version-list-scope.db.test.ts`                                                                  | API: Scoped Reader sieht weniger                                                           | Linux-Validierung offen |
| B14 | niedrig        | API-Validierung: Leap Second im Audit-Filter                                                     | `66adc90e` | `api-contract.db.test.ts` „answers a leap-second audit filter without a 500“                                      | API: 400 statt 500                                                                         | Linux-Validierung offen |
| B15 | mittel         | Datenbankzugriff: Verbindungsverlust eines ausgecheckten Clients beendet den Prozess             | (folgt)    | `apps/server/test/database-connection-loss.db.test.ts`                                                            | nein                                                                                       | Linux-Validierung offen |

## Lokale Prüfungen vor den Commits

- B13 (`d87c4001`): `version-list-scope` rot ohne Fix, grün mit Fix; `audit-log`, `audit-hash-roundtrip`, `coverage`, `emergency` grün (36/36); der Agent fuhr zusätzlich 15 Files (271 Tests) grün, darunter `versions.db`. Filterregel: Scoped Reader sieht eine Version, wenn er ihren Commit-Eintrag im Audit Log oder eines ihrer Deployments sieht; Zeilen werden ausgeblendet, Nummern bleiben global. Alternative Lesart (Felder leeren, Zeilen behalten) verworfen, weil die Rule base ebenfalls ausblendet.
- Volle `pnpm test:db` lokal (Container-PostgreSQL, Stand B1–B7, 10:46–12:01): 694 passed, 5 failed, 17 skipped, 1 Vitest-Worker abgestürzt. Alle 5 Fehler sind Umgebung: 2× 40001 „Concurrent Rule Base publication“ durch parallele Probe-Läufe in derselben Datenbank (siehe Beobachtung Advisory Lock), 3× 5-s-Timeout unter Last (`inventory-adopt`, `rule-folders`, `versions`). Isoliert wiederholt: `asg-auto-adopt` 62/62, `inventory-adopt` grün, `rule-folders` 16/16 (mit `--testTimeout=30000` nur lokal zur Diagnose; auf dem Base-Commit timen dieselben Tests lokal ebenso aus).
- Gezielt mit allen Fixes (B8–B14): `change-set-races`, `serving-roles`, `api-contract`, `nul-input`, `terraform-drift` + `drift` (58/58), `audit-log` + `audit-hash-roundtrip` (16/16).
- HEAD `b5f18d41`: `pnpm test:unit` 80 Files / 562 Tests, `pnpm lint`, `pnpm format:check` grün.
- Die volle `test:db` läuft je Batch in der Linux-CI (verbindlich).

## Linux-Validierung

| Lauf | Commit     | Bugs                                                                    | Thread                                                       | Ergebnis                                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | ---------- | ----------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| val1 | `8d138b98` | B1–B3                                                                   | „nsgfw Linux-CI val1 8d138b98 (B1-B3)“ (Endorian, Container) | install, build, lint, format, licenses, unit (78/553), db (62 Files, 698 Tests, 17 skipped), browser, e2e (86/86, `--workers=2`), image-build grün; image-test rot – Umgebung: Git Bash schrieb `--env ENTRA_CERTIFICATE_PATH=/tmp/…` in einen Windows-Pfad um (`MSYS2_ARG_CONV_EXCL` greift nur auf Präfixe). Script ergänzt um `ENTRA_CERTIFICATE_PATH=`, Probe bestätigt. image-test folgt mit val2. |
| val2 | `0b56614e` | B4–B6 (+ contract-mocks: terraform 1.15.7 / tofu 1.13.10 × azurerm 4/5) | „nsgfw Linux-CI val2 0b56614e (B4-B6)“                       | läuft                                                                                                                                                                                                                                                                                                                                                                                                   |

## Manuell prüfen

- **Leseleck durch any→any-Draft (ADR 0012, hoch).** Ein Editor mit Rolle nur auf einer Zone legt einen Draft `any → any, any service` an (nie Submit) und sieht danach über `/api/rule-base` alle Rules der Rule base mit Flag „through your Change set“. Ursache: `packages/engine/src/read-coverage.ts:50-83` (`readableRules`) nimmt jede eigene Draft-Rule als Anker, any→any überlappt alles. Der Code folgt wörtlich der ADR-0012-Regel („Rules whose source, destination and service overlap a Rule they added“), die ADR verwirft aber genau dieses Szenario als Grund ihrer Änderung. Designentscheidung nötig (Vorschläge: Anker nur auf NSGs von Zones, die der Author lesen darf, oder Anker mit Coverage außerhalb der eigenen Scopes ignorieren). Test (nicht committet, scheitert auf main): Agent-Worktree `apps/server/test/authz-coverage-any.db.test.ts`, Inhalt im Abschnitt „Tests zu Manuell prüfen“ unten.
- **Step 5 und ASG-Referenzen (H15).** translation-engine.md Step 5 sagt, ASG-Referenzen gelten als bekanntes Ziel; `packages/engine/src/egress.ts:195` und `:48` behandeln sie wie unbekannt. Beispiel 16 der Doku scheitert (eine ASG-Referenz-Zeile bleibt auf jeder destination-enforced Zone). Ein Fix ändert die Engine-Ausgabe bestehender Rule Bases (neue Engine-Version + Re-translation, ADR 0028); ob ASG-Referenzen wegen Member-Step-Timing bewusst nicht vertraut werden, ist im Code nicht dokumentiert. Nicht behoben.
- **Fehlende Rule warning für Application Gateway v2 (H16).** Ein Deny, den der Gateway-Zone-Outbound weglässt (Azure verbietet dort ein outbound Deny-all), ist für Traffic aus dieser Zone nicht durchgesetzt; die in translation-engine.md Step 6 und ADR 0016 genannte Warning existiert nicht (`packages/engine/src/rule-warnings.ts`). Neue Warning inkl. Übersetzungen nötig; nicht behoben.

- **Adopt bei mehreren Rule-Drifts auf einer NSG (H20, mittel).** Zwei Portal-Rules auf derselben NSG: `adoptDrift` (`packages/db/src/adopt-drift.ts:115-119`) verweigert eine zweite Adopt, solange der Actor einen Change set hat (409), und `adoptedOnly` (`apps/server/src/deployment-precheck.ts:19-29`) akzeptiert eine Ressource nur, wenn jede Live-Abweichung von derselben Version adoptiert ist. Kein Adopt-Change-set kann deployen („drift: …nsg-a“), nur Overwrite bleibt (löscht beide fremden Rules). Fix verlangt eine Entscheidung zwischen ADR 0026 („ein Change set pro Ursache“) und der Regel „Deployment akzeptiert nur exakt adoptierte Drift“ (Learning). Test liegt im Agent-Worktree `agent-ae65999685fb0f73e` (`drift-adopt.db.test.ts` „adopts two foreign rules of one NSG …“).

- **Worker erhält `drift_adoption` INSERT erst beim zweiten `grants.sh`-Lauf (H25, niedrig).** `grant_terraform_drift_console_roles()` (`packages/db/src/migrations/049-terraform-drift-console.ts:56-72`) gibt `select, insert on drift_adoption` jeder Rolle mit Column-INSERT auf `drift_overwrite.environment_id`; der Worker bekommt diesen Grant erst durch `grant-drift-runtime.sql`, das nach `grant-serving-roles.sql:113` läuft. Ergebnis: frische und neu gestartete/aktualisierte Installationen haben verschiedene Rechte. Der Kommentar in 049 („an Adopt also follows the Overwrite grant, as 044 does“) macht unklar, welcher Zustand gewollt ist; Least Privilege spricht gegen den Worker-Grant. Ein Fix bräuchte eine neue Migration mit `create or replace`. Test im Agent-Worktree `agent-a32fbed866b30bad8` (`serving-roles.db.test.ts` „gives the split logins the same privileges when grants.sh runs again …“).

- **Drift bei offenem Terraform-PR lässt sich nicht auflösen (Folge von B10).** Nach dem Fix ist die Drift sichtbar, alarmiert und auditiert, aber ein Merge durch eine Person setzt sie weiter per Apply zurück. Adopt antwortet 409, solange ein Write `pending`/`inflight` ist (`adopt-drift.ts:132`), Terraform-Overwrite 409, solange ein Stage `publishing`/`open`/`merged` ist (`terraform-drift.ts:801`). Möglicher nächster Schritt: Pre-check pro Stage-Watch-Tick (nur wenn `resource_drift` für eine Ressource der Roots existiert) und PR bei `TerraformDrift` schließen wie bei einer Rejection (`terraform-stages.ts:1374-1393`). Designentscheidung, nicht umgesetzt.

## Beobachtungen

- ADR 0012 widerspricht sich selbst (siehe Manuell prüfen, any→any-Draft).
- ADR 0016 prüft Overlaps nur auf der Destination-Seite: Zwei Zones mit gleichem Extra prefix (z. B. AKS-CNI-Overlay 10.244.0.0/16) und `allow aks1 → db`, dann `deny aks2 → db`: der Deny wird auf aks2 weggelassen, auf db erlaubt die vorherige Allow-Rule die überlappende Quelle, aks2-Pods erreichen db. Designentscheidung nötig.
- 412 (ETag-Konflikt) auf einen Write ist permanent; ein paralleler fremder Tag-Change lässt den Write scheitern, obwohl fremde Tags laut architecture.md nie Drift sind. Bestehende Tests fixieren das Verhalten.
- Stage-2-Retries haben kein 30-Minuten-Limit (architecture.md „Retry unit“ nennt 30 Minuten für Writes).
- Recovery-mode-Start löscht alle Sessions inkl. der des startenden Admins (Spec: „every other session ends“).
- Schema-Validierung (400) läuft auf einigen Recovery-Routen, `/api/preferences` und `/api/change-sets/{id}/decision` vor der Autorisierung.
- Ein Scope-Admin kann eine explizite Approval-Stufe „none“ setzen, die eine spätere Anhebung im Parent-Scope nicht mehr erbt.
- Test-Infrastruktur: Der 039a-Trigger `lock_rule_base_publication` nimmt einen datenbankweiten Advisory Lock; parallele db-Tests in derselben Datenbank (auch andere Schemas) scheitern sporadisch mit 40001 in `publication-fixture.ts:284`. CI ist nicht betroffen (ein Lauf); für parallele Läufe eigene Datenbanken verwenden.
- Auflösen eines per-Rule-Folder-Konflikts setzt Approvals immer zurück (`conflict-resolution.ts:553-563`), ADR 0021 sagt, eine Auflösung ohne Rule-Bewegung behält sie. Konservativ, kein Sicherheitsproblem.
- Admin-Discard fremder Change sets: console.md nennt „owner or an admin“, `rule-edits.ts:398` erlaubt nur den Owner (fehlendes Feature).
- Adopt einer geänderten NSG-Rule-`description` erzeugt eine wirkungslose Änderung; das Deployment schreibt die alte Description zurück (kosmetisch).
- `splitRoleGrants` deckt nur `grant-serving-roles.sql` und `verify-split-roles.sql` ab; Audit- und Drift-Grants portiert jeder Test von Hand (unterschiedlich). Ein Worker-Pfad, der durch `revoke all` in `grant-drift-runtime.sql` einen Grant verliert, fällt nur im Image-Test auf.
- `scripts/test-image.sh` gab dem Worker `service_tag_catalog`-DML von Hand und verdeckte damit B11; die Zeile ist mit dem Fix entfernt, damit der Image-Test die Script-Grants prüft.
- Console: Folder-Konflikt bietet nur „ours/theirs“, console.md:152 verlangt zusätzlich „types another“ (Server und UI); Banner für failed/waiting Deployments und Drift-Severity aus console.md fehlen (noch nicht gebaut); Versions-Tabelle bietet „Revert“ auf Re-translation-Versionen an; Emergency-Approval-Zusammenfassung zeigt für Scoped Reader „approved“, wenn nur die sichtbaren Zones approved sind.
- OpenAPI: `PATCH /api/instance/settings` und `PATCH /api/environments/{id}/settings` veröffentlichen keinen `requestBody`; 422/409/400-Antworten mit `reason` sind großteils undokumentiert. Claim-Routen validieren den Path (400) vor Origin und Authz.
- Engine (Round 4, metamorph): Auf einer App-Gateway-v2-Zone wird eine vollständig von einem Deny überschattete Allow-Rule outbound wirksam (Step 6 lässt outbound Denys weg) – Folge von H16, die fehlende Warning ist der Ort dafür. ADR 0017: Auf der Gegenseite trägt die NSG-Rule das eigene Prefix des Objects, ein an v2 gebundenes Object matcht dort auch Hosts in v1 (ADR-Zweifel). IPv6-Fallback-Zeilen wachsen quadratisch mit Dual-Stack-ASG-Objects (25 Objects → 1 536 Rows; ab ~45 wird das Limit von 1 994 überschritten und der Change set blockiert) – folgt der Spec.

## Aufräumen offen

## Tests zu Manuell prüfen

`apps/server/test/authz-coverage-any.db.test.ts` (scheitert auf main und auf dem Branch, weil der Code ADR 0012 wörtlich folgt; nicht committet als Test-File):

```ts
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { anyAddress, anyService, type Rule } from "@nsgfw/model";
import type { RuleWorkspace } from "../../web/src/rule-api.js";
import { seedCoverage } from "../../../e2e/coverage-fixture.js";
import { app, db, origin, zone, session } from "./publication-fixture.js";

// ADR 0012 (amended 2026-11-12) rejected the earlier draft-widening rule because
// "An editor of one Zone could draft a Rule from any to any, never Submit it and
// read the whole Rule base." The overlap rule that replaced it must not reopen
// the same leak.
it("does not reveal the whole Rule base to a one-Zone editor who drafts any to any", async () => {
  const remote = await seedCoverage(db, zone);
  const admin = await session("root");
  const editorId = randomUUID();
  const editor = await session(editorId, false);
  const granted = await app.inject({
    method: "PUT",
    url: "/api/access/assignments",
    cookies: admin,
    headers: { origin },
    payload: {
      scope: "zone:" + zone.id,
      role: "editor",
      kind: "user",
      principalId: editorId,
    },
  });
  expect(granted.statusCode, granted.body).toBe(204);

  const before = await app.inject({ url: "/api/rule-base", cookies: editor });
  expect(before.statusCode, before.body).toBe(200);
  const initial = before.json<RuleWorkspace>();
  // Only the Rules that cover the editor's own Zone.
  expect(initial.rules.map((r) => r.id).sort()).toEqual(["local-a", "local-b"]);

  const probe: Rule = {
    id: "any-probe",
    name: "any-probe",
    source: [anyAddress.id],
    destination: [anyAddress.id],
    service: [anyService.id],
    action: "allow",
    enabled: true,
    comment: "",
    ticketReference: "",
    owner: { kind: "group", id: "not-the-author" },
  };
  const drafted = await app.inject({
    method: "PUT",
    url: "/api/rules/" + probe.id,
    cookies: editor,
    headers: { origin },
    payload: { token: initial.token, verb: "create", rule: probe },
  });
  expect(drafted.statusCode, drafted.body).toBe(200);

  const after = await app.inject({ url: "/api/rule-base", cookies: editor });
  const ids = after.json<RuleWorkspace>().rules.map((r) => r.id);
  // prod-https and prod-dns cover only the remote Zone, outside every Scope
  // of this editor. A never-Submitted any-to-any draft must not expose them.
  expect(ids, "remote Zone " + remote.id + " Rules leaked").not.toContain(
    "prod-https",
  );
  expect(ids).not.toContain("prod-dns");
}, 60000);
```
