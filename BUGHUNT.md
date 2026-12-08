# BUGHUNT 2026-12-03

- Start: Thu Dec 3 09:52:14 WEST 2026
- Arbeits-Branch: `fix/bughunt-2026-12-03` (von `main` @ `5ddc7ac6`)
- Ende spätestens: 2026-12-03 19:52 WEST
- Ende tatsächlich: 20:05 WEST (die PR-CI lief 1 h 17 min, Start 18:43)
- PR: https://github.com/mfgAkilae/nsgfw/pull/256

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

| Hostname | environmentId                                | Zweck                                                                                                                    | letzter Thread                                                                                                                                                                                                                                                                                   | Aufräumstatus                                                                                                                                                                                                                                                                      |
| -------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Endorian | lokal (ce4285ed-8207-4f63-a402-4ad2362bf2fc) | Code, Unit-Tests, gezielte db-Tests gegen Container `nsgfw-bughunt-20261203-pg` (127.0.0.1:55433), Linux-CI im Container | Baseline, val1, val2 (fertig, aufgeräumt), Runde 6b Container-Lifecycle (fertig, aufgeräumt), val3, val4 (fertig, aufgeräumt), Runde 9b Netzwerk-Fehlerinjektion mit toxiproxy (fertig, aufgeräumt), val5 (fertig, aufgeräumt); Base Images `node:24-bookworm`, `node:24-bookworm-slim` belassen | aufgeräumt (20:05): Container `nsgfw-bughunt-20261203-pg` samt Volume entfernt, Agent-Worktrees `.claude/worktrees/agent-*` und Branches entfernt, eigene Dateien in `/e/tmp` gelöscht, nichts lauscht auf 18080–18140; T3-Worktrees der delegierten Threads siehe Aufräumen offen |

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

| #   | System                              | Verdacht                                                                                                                                                                                                                                                                                                      | Methode                                                                                                                                                                         | Status                                                                                                               |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| H1  | Deployments (ARM)                   | Verbindungsabbruch/Timeout beim ARM-GET in Stage 2 (Drift-Pre-check) und im Overwrite-Pre-check beendet das Deployment endgültig („Live deployment pre-check unavailable.“), statt wie ein 5xx zu retryen (architecture.md „Retry unit“)                                                                      | Write-Plan-Simulation mit Fake-Transport (Agent Deployment)                                                                                                                     | bestätigt → B1                                                                                                       |
| H2  | Deployments (ARM)                   | HTTP 500/Netzfehler beim Permission-Read lässt alle Writes der Subscription mit „Deployment permissions unavailable.“ scheitern                                                                                                                                                                               | Write-Plan-Simulation                                                                                                                                                           | bestätigt → B2                                                                                                       |
| H3  | Deployments (ARM)                   | 403 AuthorizationFailed auf einen Write ist sofort permanent; die laut architecture.md vorgeschriebene erneute Permission-Prüfung fehlt                                                                                                                                                                       | Write-Plan-Simulation                                                                                                                                                           | bestätigt (Test), Fix offen                                                                                          |
| H4  | Audit Log                           | Writer hasht JS-Werte, PostgreSQL speichert anders (Großschreib-UUID in `setId`, Lone Surrogate in Freitext) → Hash-Chain dauerhaft „broken“, durch jeden Editor/Approver auslösbar                                                                                                                           | Roundtrip-Test append → verify                                                                                                                                                  | bestätigt → B3                                                                                                       |
| H5  | Audit Log / Terraform               | Restore eines Hand-Edits wird doppelt auditiert (Provider ruft `beforeCreate` zweimal) und hält den globalen Audit-Lock während der GitHub/Azure-DevOps-Requests                                                                                                                                              | Fake-Provider mit zwei Hook-Aufrufen, `pg_locks`                                                                                                                                | bestätigt → B4                                                                                                       |
| H6  | Import                              | Cycle break schließt beim gemeinsamen Onboarding zweier Zones einen Flow auf der NSG der anderen Zone ohne `cycleClosure`-Warning (ADR 0011)                                                                                                                                                                  | Property-Test mit zufälligen Legacy-NSGs (Seeds 13, 410, 953) + minimaler Test                                                                                                  | bestätigt → B5                                                                                                       |
| H7  | Autorisierung                       | Editor einer Zone sieht nach einem nie eingereichten Draft any→any die ganze Rule base                                                                                                                                                                                                                        | Authz-Matrix, db-Test                                                                                                                                                           | bestätigt, aber Code folgt ADR 0012 wörtlich → Beobachtung/Manuell prüfen                                            |
| H8  | Import                              | Einseitige `VirtualNetwork`-Allows schließen Flows ohne flow-genaue Note                                                                                                                                                                                                                                      | Property-Test Seed 39                                                                                                                                                           | unbestätigt (ADR 0011 nennt VirtualNetwork-Verdikte approximativ)                                                    |
| H9  | Deployments                         | Write, der nie gesendet wurde, wird nach `outsideEnvironment` beim zweiten `sendBarrier` als `uncertain` markiert                                                                                                                                                                                             | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                          |
| H10 | Audit                               | NUL (`�`) in einem Kommentar → INSERT scheitert, 500 statt 400                                                                                                                                                                                                                                                | Code-Review                                                                                                                                                                     | bestätigt → B8 (500 statt 400, PostgreSQL 22021/22P05)                                                               |
| H11 | Autorisierung                       | `claimExpiryProposal` ohne Service-Principal-Guard; `zoneScopes()` schreibt `vnetId` gemischt groß/klein (fail closed)                                                                                                                                                                                        | Code-Review                                                                                                                                                                     | bestätigt (Guard-Teil) → B16; `vnetId`-Teil fail closed                                                              |
| H12 | Runtime                             | `/readyz` bei verlorener DB-Verbindung                                                                                                                                                                                                                                                                        | lokaler Start, PostgreSQL gestoppt/gestartet                                                                                                                                    | widerlegt: 503 sofort, 200 eine Sekunde nach Neustart                                                                |
| H13 | API                                 | Routen fehlen in `/api/openapi.json`                                                                                                                                                                                                                                                                          | Abgleich Routen vs. OpenAPI                                                                                                                                                     | widerlegt: nur im Recovery mode ausgeblendete Routen                                                                 |
| H14 | Translation Engine                  | Inkrementelle Translation verpasst die Änderung eines source-seitigen Deny, wenn in der Ziel-Zone ein Private Endpoint erscheint/verschwindet (Zone wechselt zwischen ASG-Referenz und IP-Fallback); Version ≠ volle Translation                                                                              | Differential inkrementell vs. voll, 3000 Seeds (Fehler nur bei Endpoint-Edits, Seeds 259, 544, 621, 889, 1749)                                                                  | bestätigt → B6                                                                                                       |
| H15 | Translation Engine                  | Step 5 behandelt ASG-Referenzen nie als bekanntes Ziel (Beispiel 16 aus translation-engine.md scheitert)                                                                                                                                                                                                      | Table-driven Test                                                                                                                                                               | bestätigt, Fix ändert NSG-Ausgabe → Manuell prüfen                                                                   |
| H16 | Rule warnings                       | Warning „not enforced for Zone X (Application Gateway v2)“ fehlt                                                                                                                                                                                                                                              | Table-driven Test                                                                                                                                                               | bestätigt, Feature-Lücke → Manuell prüfen                                                                            |
| H17 | Translation Engine                  | Step 5 lässt Source-Deny weg, obwohl sich Source-Adressen mit anderer Zone überlappen (z. B. gleiche AKS-Extra-Prefixes) → Flow-Verdikt ändert sich                                                                                                                                                           | Property-Test Overlap-Differential                                                                                                                                              | ADR-Zweifel → Beobachtung                                                                                            |
| H18 | Rebase / Folders                    | Rule-Move (POST /api/rules/actions) in einen Folder überschreibt bei Rebase eine parallele Platzierung derselben Rule in einen anderen Folder ohne Folder-Konflikt (ADR 0021)                                                                                                                                 | Race-Tests zwischen zwei Change sets (Agent Rebase/Concurrency)                                                                                                                 | bestätigt → B9                                                                                                       |
| H19 | Drift / Terraform                   | Drift auf einer NSG mit offenem Terraform-PR (wartet auf Merge durch Person) wird nie gemeldet, weil Writes ab PR-Publish `inflight` sind; der Apply nach dem Merge setzt sie still zurück (ADR 0010, 0026)                                                                                                   | Fake-Git + Mock-ARM, Portal-Änderung während PR offen                                                                                                                           | bestätigt → B10                                                                                                      |
| H20 | Drift / Adopt                       | Zwei Rule-Drifts auf einer NSG: jede Adopt erzeugt einen eigenen Change set, keiner kann deployen (exakte Adopt-Regel), nur Overwrite bleibt                                                                                                                                                                  | db-Test mit zwei Portal-Rules                                                                                                                                                   | bestätigt, Fix verlangt Designentscheidung → Manuell prüfen                                                          |
| H21 | Rebase                              | Draft löscht Rule R, Head hat R verschoben → kein Konflikt                                                                                                                                                                                                                                                    | Code-Review                                                                                                                                                                     | unbestätigt (ADR 0007 mehrdeutig)                                                                                    |
| H22 | Drift / Terraform                   | Auto-Merge armed, GitHub merged Stunden später: dazwischen entstandene Drift ungeprüft                                                                                                                                                                                                                        | Code-Review                                                                                                                                                                     | unbestätigt; Fix für B10 deckt es voraussichtlich mit ab                                                             |
| H23 | Drift / Overwrite                   | `requestOverwrite` übergibt `automatic=false` auch für automatische Requests (`drift-overwrite.ts:126`)                                                                                                                                                                                                       | Code-Review                                                                                                                                                                     | unbestätigt, Wirkung nur auf Audit-Scope                                                                             |
| H24 | Grants / Compose                    | Getrennter Worker-Login hat nur SELECT auf `service_tag_catalog`; der tägliche Service-Tag-Refresh scheitert still, Service-Tag-Objects lassen sich nie anlegen (operations-reference.md: Worker braucht DML)                                                                                                 | db-Test mit den echten Split-Grants wie `infra/compose/grants.sh`                                                                                                               | bestätigt → B11                                                                                                      |
| H25 | Grants / Upgrade                    | `grants.sh` ist nicht idempotent: ab dem zweiten Lauf (und nach Upgrade über 049) erhält der Worker INSERT auf `drift_adoption`                                                                                                                                                                               | Privilegien-Matrix vor/nach erneutem Lauf, Upgrade von Release #187/#216                                                                                                        | bestätigt, aber Migration 049 gewährt das laut Kommentar absichtlich jeder Overwrite-Rolle → Manuell prüfen          |
| H26 | Daten / Upgrade                     | Befülltes Upgrade 046 → aktuell verliert Daten oder bricht die Audit-Chain                                                                                                                                                                                                                                    | Seed + Migration + `verifyAuditIfDue`                                                                                                                                           | widerlegt                                                                                                            |
| H27 | Console                             | Rail-Dot der Deployments zeigt einen `waiting` Deployment nicht als aktiv (console.md)                                                                                                                                                                                                                        | Table-Test mit `renderToStaticMarkup`                                                                                                                                           | bestätigt → B12                                                                                                      |
| H28 | Console                             | Stage-1-Pre-check scheitert beim Commit (409 `precheckFailed` mit `detail`): CommitDialog zeigt „Reload and review“ statt Drift/Policy-Grund (`apps/web/src/Versions.tsx:148-163, 321-326, 608`)                                                                                                              | Code-Review; Beweis braucht jsdom oder e2e                                                                                                                                      | unbestätigt (Kandidat für Linux-e2e-Runde)                                                                           |
| H29 | Console                             | Review-Dialog rendert „0“, wenn `managedAsgs` für einen Scoped Reader leer ist (`DraftBar.tsx:462`)                                                                                                                                                                                                           | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                          |
| H30 | Autorisierung                       | `GET /api/versions` zeigt Description, Ticket, Committer und Change-set-ID aller Versions jedem Scoped Reader (ADR 0012: „Every API that lists … Versions … must apply the same filter“)                                                                                                                      | Contract-Fuzzing + Scoped Viewer                                                                                                                                                | bestätigt → B13                                                                                                      |
| H31 | API-Validierung                     | Einzelnes UTF-16-Surrogate in Freitext (gültiges JSON) → jsonb 22P02 → 500 auf Rules, Folders, Instance Settings                                                                                                                                                                                              | Schema-getriebenes Fuzzing (~680 Requests)                                                                                                                                      | bestätigt → B8                                                                                                       |
| H32 | API-Validierung                     | `from`/`to` = `…T23:59:60Z` im Audit-Filter: ajv akzeptiert, `new Date()` ungültig → 500                                                                                                                                                                                                                      | Fuzzing                                                                                                                                                                         | bestätigt → B14                                                                                                      |
| H33 | API                                 | Deployment-Responses mit `schema.response` verlieren Felder (fast-json-stringify)                                                                                                                                                                                                                             | Vergleich HTTP vs. DB-Ergebnis                                                                                                                                                  | unbestätigt (nur leeres Deployment geprüft)                                                                          |
| H34 | API                                 | DELETE Schedule auf unbekannten Change set → 403 statt dokumentiert 204                                                                                                                                                                                                                                       | Fuzzing                                                                                                                                                                         | unbestätigt                                                                                                          |
| H35 | Plattform                           | Zeitzonen- oder Locale-Abhängigkeit (Datumsgrenzen, Sortierung, Groß/Klein) in Engine, Model, DB-Helpern, Console-Helpern                                                                                                                                                                                     | Linux-Container node:24-bookworm, `pnpm test:unit` auf `b5f18d41` unter TZ=Pacific/Chatham, America/St_Johns, Asia/Kathmandu, UTC und LANG de_DE, tr_TR, C sowie ohne ICU-Daten | widerlegt: 4× 80 Files / 562 Tests grün                                                                              |
| H36 | Translation Engine                  | Metamorphe Relationen (Umbenennen, Umordnen, CIDR-Split, disabled/shadowed Rule, Swap disjunkter Rules, Expandieren, Stabilität von Namen/Priorities, Azure-Constraints, Affected Zones ⊇ geänderte Flows)                                                                                                    | Metamorphes Testen, mehrere Tausend Seeds je Relation, ~43 000 inkrementelle Edits                                                                                              | widerlegt (nur dokumentiertes Verhalten oder bekannte H15/H16)                                                       |
| H37 | Deployments                         | Crash/Restart an jeder Step-Boundary verletzt Write Order, Settle Time, Barriers, Idempotenz oder Audit                                                                                                                                                                                                       | Fault Injection: Kill nach jedem ARM-Request (sync k=1..41, async k=5..49) und PostgreSQL-Verbindungsabbruch nach 121 Mutations-Statements, Lease-Ablauf, frischer Worker       | widerlegt für Write Order; Nebenbefund → B15                                                                         |
| H38 | Deployments                         | Worker mit abgelaufenem Lease sendet nach dem letzten Permit-Check noch einen PUT parallel zum neuen Lease-Holder (`arm-deployments.ts:598`, `withRecoveryWrite` prüft den Lease nicht); ETag `If-Match` sollte einen der beiden mit 412 scheitern lassen                                                     | Code-Review                                                                                                                                                                     | unbestätigt                                                                                                          |
| H39 | Approvals                           | Approval eines Gruppen-Approvers zählt beim späteren Commit nicht mehr, wenn die Person seit 15 min keinen eigenen Request hatte (`bearer_membership.checked_at` veraltet)                                                                                                                                    | Missbrauchs-/Timing-Tests Emergency, Schedule, Expiry (Runde 5)                                                                                                                 | bestätigt, fail closed → Manuell prüfen                                                                              |
| H40 | Scheduled Commits                   | Geplanter Commit eines Gruppen-Editors oder InstanceAdmins scheitert zur geplanten Zeit aus demselben Grund                                                                                                                                                                                                   | wie H39                                                                                                                                                                         | bestätigt, fail closed → Manuell prüfen                                                                              |
| H41 | Emergency Commit                    | Rejection eines Emergency Commits wird verweigert, wenn sich der Revert nicht vorbereiten lässt                                                                                                                                                                                                               | wie H39                                                                                                                                                                         | unbestätigt                                                                                                          |
| H42 | Migrationen                         | Upgrade-Pfade (006, 015c, 019, 036, 046, 049 → HEAD) ergeben ein anderes Schema/andere Rechte als eine frische Installation                                                                                                                                                                                   | Schema-Diff `pg_dump --schema-only` + Katalog-Queries + Grants mit Split-Rollen (Runde 5)                                                                                       | widerlegt (nur bekannte H25 und redundante Column-Grants)                                                            |
| H43 | Git (GitHub)                        | `readFile` liest Data contract files über 1 MB nicht (Contents-API liefert `encoding: "none"`)                                                                                                                                                                                                                | Protokoll-Konformität gegen Fake-Transport nach GitHub-Doku (Runde 6a)                                                                                                          | bestätigt → B17                                                                                                      |
| H44 | Git (Azure DevOps)                  | `changedFiles` meldet eine ungültige Tree-Antwort nicht als `UnverifiableRevision`, der Step pollt statt zu scheitern                                                                                                                                                                                         | wie H43                                                                                                                                                                         | nur mit einer Antwort reproduzierbar, die Azure DevOps nicht liefert → Beobachtung                                   |
| H45 | Alerts / Inventory Adopt            | Alert eines hängenden automatischen Adopts wird vom Worker verworfen statt gesendet (Schlüssel `automatic_since` ≠ Submission `submitted_at`, `policy_pending`)                                                                                                                                               | Spec-Traceability: jede normative Aussage zu Alerts gegen Code und Test (Runde 6c)                                                                                              | bestätigt → B18                                                                                                      |
| H46 | Audit / Alerts                      | Gebrochene Hash-Chain erreicht den Alert-Channel nicht (architecture.md:101), nur Health-View und stdout                                                                                                                                                                                                      | wie H45                                                                                                                                                                         | bestätigt → Manuell prüfen (neue Alert-Art + Migration, Runbook widerspricht)                                        |
| H47 | Alerts / Rule expiry                | `alert_expiry_once` ohne Zeitdimension: ein Hold-Grund A → B → A oder ein verschobenes und zurückgelegtes Expiry-Datum wird nicht erneut gemeldet                                                                                                                                                             | wie H45                                                                                                                                                                         | unbestätigt                                                                                                          |
| H48 | Runtime / Container                 | Lifecycle des Production-Images: parallele Migrationen, SIGTERM in jeder Phase, PostgreSQL-Neustart, Fehlkonfiguration, Read-only/fremde UID                                                                                                                                                                  | Linux+Docker-Szenarien gegen das gebaute Image (Runde 6b, Thread „nsgfw Bughunt Runde 6b Container-Lifecycle (Linux+Docker)“)                                                   | bestätigt (SIGTERM beim Start und im migrate ignoriert) → B19; Rest korrekt                                          |
| H49 | Alerts (Teams)                      | Rule ID mit Markdown-Link erscheint als klickbarer Link in der Teams Adaptive Card                                                                                                                                                                                                                            | Taint-Analyse Quellen → Senken (Runde 7a)                                                                                                                                       | bestätigt → B20                                                                                                      |
| H50 | Rule expiry                         | Validierung lässt `expiryDate = heute` zu, der Worker behandelt heute als abgelaufen (Öffnen und sofortiges Schließen per Tool-Commit)                                                                                                                                                                        | Grenzwertanalyse Zeit (Runde 7b)                                                                                                                                                | bestätigt, beide Semantiken durch Tests fixiert → Manuell prüfen                                                     |
| H51 | Scheduled Commits / API             | Schedule-Zeitpunkt im Jahr 0000 → 500 (PostgreSQL 22008)                                                                                                                                                                                                                                                      | wie H50                                                                                                                                                                         | bestätigt → B21                                                                                                      |
| H52 | Sessions / Step-up                  | Keine Clock-Skew-Toleranz für `auth_time`; App-, DB- und Entra-Uhr gemischt (Step-up 428-Schleife, Recovery-Start)                                                                                                                                                                                            | wie H50                                                                                                                                                                         | unbestätigt                                                                                                          |
| H53 | Sessions                            | 60-min-Idle-Timeout greift nie, solange ein Console-Tab pollt (5-s-/30-s-Intervalle zählen als Aktivität)                                                                                                                                                                                                     | wie H50                                                                                                                                                                         | unbestätigt (Designfrage)                                                                                            |
| H54 | Deployments ARM vs Terraform        | ARM-Write-Pfad und Data contract führen für dieselbe Version zu unterschiedlichen NSGs (Rules, Tags, Associations, ASG-Mitgliedschaften, Reihenfolge)                                                                                                                                                         | Differentielles Testen der zwei Backends, Property-Test über zufällige Rule bases (Runde 8a)                                                                                    | widerlegt (gleich per Konstruktion)                                                                                  |
| H55 | Terraform                           | NSG ohne `region` im gepinnten Inventory (Pre-Import-Adopt) bricht den Terraform-Stage mit „Incomplete Terraform NSG target“ ab, ARM fällt auf die Live-Location zurück (`deployment-plan.ts:928-930`, `terraform-stages.ts:224-225`)                                                                         | wie H54                                                                                                                                                                         | unbestätigt                                                                                                          |
| H56 | Terraform                           | Ein applyTimeout-Stage, dessen Apply später doch lief, hinterlässt State, den `deployed_state` nicht kennt; die nächste Version ohne Write dafür zerstört die Ressource                                                                                                                                       | wie H54                                                                                                                                                                         | unbestätigt                                                                                                          |
| H57 | Translation Engine (Crossing flows) | `policyDeltas` paart jede alte mit jeder neuen First-match-Entscheidung (~n⁴): ein Ein-Rule-Edit auf einer NSG mit 500 Rows dauert 12,5 s, hochgerechnet ~50 min bei 1 994 Rows; Preview, Commit und Deployment-Planer hängen                                                                                 | Adversarial-Complexity-Test, Wachstumskurven (Runde 9a)                                                                                                                         | bestätigt (hoch) → Manuell prüfen (Algorithmus-Umbau)                                                                |
| H58 | Translation Engine (Limits)         | Das NSG-Rule-Limit wird erst geprüft, nachdem alle Zones fertig gepackt sind (`targets.ts:45-58` vor `measureNsg`); 10 000 Objects × 80 Zones = 1,5 GB Heap                                                                                                                                                   | wie H57                                                                                                                                                                         | bestätigt (mittel) → Manuell prüfen                                                                                  |
| H59 | Preview-Pool                        | Ein abstürzender Preview-Worker (OOM) wird jede Sekunde neu gestartet; Previews haben kein Zeitbudget, vier pathologische Previews belegen alle Slots                                                                                                                                                         | wie H57                                                                                                                                                                         | unbestätigt                                                                                                          |
| H60 | Folders / Approvals                 | Folder-Edit, während die rebaste Preview noch rechnet, setzt Approvals und Schedule zurück (ADR 0021)                                                                                                                                                                                                         | Modellbasiertes Testen: zufällige Lifecycle-Sequenzen gegen Invarianten, ~100 Seeds à 40–50 Schritte, Shrinking (Runde 8b, Seed 225)                                            | bestätigt → B22                                                                                                      |
| H61 | Folders / Approvals                 | Change set mit angelegter und wieder gelöschter Rule plus Folder-Edits braucht weiter Instance-four-eyes, obwohl netto nur Folder-Edits bleiben (`isLayoutOnlyDraft`, `draft-preview.ts:494-505`)                                                                                                             | wie H60                                                                                                                                                                         | bestätigt (niedrig, fail closed) → Manuell prüfen                                                                    |
| H62 | Approvals / Rebase                  | Rebase setzt eine Approval zurück, sobald ein anderer Commit irgendeine NSG-Rule derselben Zone ändert (`approval-review.ts:142-176` speichert den ganzen Zone-NSG-Inhalt; ADR 0007 „the NSG rules that the Change set writes“)                                                                               | wie H60                                                                                                                                                                         | unbestätigt (Auslegung von „writes“)                                                                                 |
| H63 | Datenbank-Pool                      | Ein gepoolter Client, dessen Query `query_timeout` (4 s) erreicht, bleibt belegt; pg reiht jede spätere Query hinter der verlorenen Antwort ein, der Pool gibt ihn LIFO wieder aus, `/readyz` flappt und Hintergrund-Loops scheitern dauerhaft (architecture.md:632)                                          | Netzwerk-Fehlerinjektion mit toxiproxy (Linux+Docker, Runde 9b): Latenz, Partition, half-open, reset_peer, Bandbreite                                                           | bestätigt → B23                                                                                                      |
| H64 | Deployment lease                    | Ein verschwundener Lease-Holder (half-open, kein FIN/RST) bleibt „idle in transaction“ mit dem Row Lock auf `arm_environment_lease`; Takeover nach Ablauf des 45-s-Lease ist ~2 h 11 min blockiert (architecture.md:92), Claimants halten dabei `publicationLock`                                             | wie H63                                                                                                                                                                         | bestätigt → B24                                                                                                      |
| H65 | Deployments / Drift                 | `adoptedOnly` (`deployment-precheck.ts:19-29`) akzeptiert eine echte Teilmenge des adoptierten Drifts, Learning l-dc09c5d6 und operations-reference.md:374 sagen „exactly“                                                                                                                                    | Learnings als Test-Orakel: 23 Claims aus `.trail/learnings` und ADRs, drei Property-Tests (Runde 10a)                                                                           | unbestätigt (Auslegung von „exactly“; voller Undo passt ohnehin über `armMatches`)                                   |
| H66 | Emergency Commit / Console          | Der „Approve afterwards“-Diff (`EmergencyReview.tsx:69-78`) vergleicht `base_version` mit `version`; zeigt er fremde Commits, wenn ein Emergency Commit ohne aktuelle Basis publiziert?                                                                                                                       | Spec-Konformität der Console-Logik gegen console.md mit Unit-Tests (Runde 11)                                                                                                   | unbestätigt (offene Change sets werden bei jedem Commit rebast, die Basis ist damit aktuell; nicht per Test geprüft) |
| H67 | Console / Deployments               | Badge eines failed Deployments lautet „Pending · Failed“ (`Deployments.tsx:73-78`), console.md:186 führt failed als eigenen Zustand                                                                                                                                                                           | wie H66                                                                                                                                                                         | unbestätigt (failed ist retrybar, evtl. gewollt)                                                                     |
| H68 | Audit Log / Recovery mode           | Bearer-Requests, die Recovery mode mit 403 ablehnt, hinterlassen keinen Audit-Eintrag und keinen `bearer_denial`-Zähler; die Ablehnung kommt vor `auditActors.set` (`session-routes.ts`), abgelehnte Session-Sign-ins in Recovery werden dagegen auditiert (architecture.md:187 „a denied action is audited“) | Inventar-Orakel: jede zustandsändernde REST-Route gegen die Audit-Vorgaben der Docs (Runde 12)                                                                                  | bestätigt → B25                                                                                                      |
| H69 | Audit Log / Scopes                  | Fehlereinträge eines Nicht-Admins bekommen nur die Instance-Scope (`audit-routes.ts:124-131` löst `setId`/Scopes nur für Admins auf); der Admin der betroffenen Zone sieht die abgelehnte Aktion nicht (console.md „A reader sees the entries that touch their Scopes“)                                       | wie H68                                                                                                                                                                         | unbestätigt (Gate seit 376e94ed, Absicht unklar)                                                                     |

## Bugs

| #   | Schweregrad    | System                                                                                           | Commit                 | Test                                                                                                              | Engine/Migration/API                                                                       | Status                 |
| --- | -------------- | ------------------------------------------------------------------------------------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------- |
| B1  | mittel-hoch    | Deployments: Stage-2-/Overwrite-Pre-check                                                        | `69d5bba4`             | `apps/server/test/versions.db.test.ts` „retries Stage 2 after a dropped connection …“                             | nein                                                                                       | validiert (val2, val4) |
| B2  | mittel         | Deployments: Permission-Check                                                                    | `23e8ab2d`             | `versions.db.test.ts` „retries a Deployment after an HTTP 500 from the permission read …“                         | nein                                                                                       | validiert (val2, val4) |
| B3  | hoch           | Audit Log: Hash-Chain                                                                            | `8d138b98`             | `packages/db/test/audit-hash-roundtrip.db.test.ts`, `audit-log.db.test.ts` (2 neue)                               | nein (bestehende Chains bleiben gültig)                                                    | validiert (val2, val4) |
| B4  | niedrig-mittel | Audit Log / Terraform-Stage                                                                      | `7a625d43`             | `apps/server/test/terraform-drift.db.test.ts` (2 neue)                                                            | nein                                                                                       | validiert (val2, val4) |
| B5  | mittel-hoch    | Import (Engine, Import notes)                                                                    | `446ddf09`             | `packages/engine/test/import.unit.test.ts` „warns about a flow that a cycle break closes …“                       | Engine: nur Import notes, keine NSG-Rules                                                  | validiert (val2, val4) |
| B6  | mittel         | Translation Engine (inkrementelle Abhängigkeiten)                                                | `0b56614e`             | `packages/engine/test/incremental-endpoint.unit.test.ts`                                                          | Engine: inkrementeller Pfad liefert jetzt die volle Translation; keine neue Engine-Version | validiert (val2, val4) |
| B7  | niedrig-mittel | Deployments: 403 AuthorizationFailed auf einen Write                                             | `424dba44`             | `versions.db.test.ts` „runs the permission check again after a 403 …“, „fails a write after a 403 when … missing“ | nein                                                                                       | validiert (val4)       |
| B8  | niedrig-mittel | API-Validierung: Freitext, den PostgreSQL nicht speichern kann (NUL, einzelnes UTF-16-Surrogate) | `014e749a`             | `apps/server/test/nul-input.db.test.ts`, `apps/server/test/api-contract.db.test.ts` „refuses a lone surrogate …“  | API: 400 statt 500, sonst unverändert                                                      | validiert (val4)       |
| B9  | mittel         | Rebase: Folder-Konflikt bei Rule-Move                                                            | `2c3e0074`             | `apps/server/test/change-set-races.db.test.ts` (3 Folder-Tests + 5 Race-Regressionstests)                         | nein                                                                                       | validiert (val4)       |
| B10 | hoch           | Drift im Terraform-Modus bei offenem PR                                                          | `b5f18d41`             | `terraform-drift.db.test.ts` „reports Azure Drift … waits for a person to merge“, „… armed auto-merge …“          | nein (Drift-Report zeigt mehr)                                                             | validiert (val4)       |
| B11 | mittel         | Grants: Worker-Login und Service-Tag-Katalog                                                     | `3a833139`             | `apps/server/test/serving-roles.db.test.ts` (2 Tests)                                                             | nein (nur Grant-Scripts)                                                                   | validiert (val4)       |
| B12 | niedrig        | Console: Deployment-Indikator in der Rail                                                        | `5e727eda`             | `apps/web/test/deployment-indicator.unit.test.ts`                                                                 | nein                                                                                       | validiert (val4)       |
| B13 | mittel         | Autorisierung: `GET /api/versions` ohne Read-Filter                                              | `d87c4001`             | `apps/server/test/version-list-scope.db.test.ts`                                                                  | API: Scoped Reader sieht weniger                                                           | validiert (val4)       |
| B14 | niedrig        | API-Validierung: Leap Second im Audit-Filter                                                     | `66adc90e`             | `api-contract.db.test.ts` „answers a leap-second audit filter without a 500“                                      | API: 400 statt 500                                                                         | validiert (val4)       |
| B15 | mittel         | Datenbankzugriff: Verbindungsverlust eines ausgecheckten Clients beendet den Prozess             | `ebfdb1e8`             | `apps/server/test/database-connection-loss.db.test.ts`                                                            | nein                                                                                       | validiert (val4)       |
| B16 | niedrig        | Autorisierung: Service Principal übernimmt/verwirft Expiry-Proposal eines Tools                  | `39415e1f`, `8b3a05da` | `apps/server/test/expiry-proposal-principal.db.test.ts`                                                           | API: 403 statt 204 für Service Principals                                                  | validiert (val4)       |
| B17 | hoch           | Terraform/GitHub: Data contract file über 1 MB nicht lesbar                                      | `a8127c7e`             | `terraform-github.unit.test.ts` „reads a Data contract file larger than 1 MB at a revision“                       | nein (nur GitHub-Protokoll)                                                                | validiert (val4)       |
| B18 | mittel         | Alerts: Alert eines hängenden automatischen Adopts wird verworfen                                | `0bd7d84a`             | `asg-auto-adopt.db.test.ts` „counts an automatic Adopt as stalled … and alerts once“ (erweitert)                  | nein                                                                                       | validiert (val4)       |
| B19 | mittel         | Runtime: SIGTERM während Start und migrate ignoriert (Node als PID 1)                            | `34714409`             | `apps/server/test/startup-signals.unit.test.ts`                                                                   | nein                                                                                       | validiert (val4)       |
| B20 | mittel         | Alerts: Markdown-Injection in die Teams-Karte über Rule ID                                       | `40274faf`             | `apps/server/test/alerts.unit.test.ts`                                                                            | nein (Teams-Kartentext escaped)                                                            | validiert (val4)       |
| B21 | niedrig        | API-Validierung: Date-time außerhalb des PostgreSQL-Bereichs → 500                               | `c97df50c`             | `api-contract.db.test.ts` „answers a schedule time outside the database's date range without a 500“               | API: 400 statt 500                                                                         | validiert (val4)       |
| B22 | mittel         | Folders/Approvals: Folder-Edit bei laufender Rebase-Preview setzt Approvals und Schedule zurück  | `ae411112`             | `apps/server/test/folder-edit-pending-preview.db.test.ts`                                                         | nein                                                                                       | validiert (val5)       |
| B23 | hoch           | Datenbank-Pool: Client nach Query read timeout vergiftet den Pool                                | `424940da`             | `apps/server/test/database-read-timeout.db.test.ts`                                                               | nein                                                                                       | validiert (val5)       |
| B24 | hoch           | Deployment lease: toter Holder blockiert Takeover ~2 h (keine TCP-Keepalives)                    | `2d16e3b4`             | `apps/server/test/database-keepalive.db.test.ts`                                                                  | nein                                                                                       | validiert (val5)       |
| B25 | mittel         | Audit Log: in Recovery mode abgelehnte Bearer-Requests nicht auditiert                           | `37c903c1`             | `apps/server/test/recovery-bearer-audit.db.test.ts`                                                               | API: Antwort unverändert 403 (ohne Role nach 5 Versuchen/Stunde 429 wie im Normalbetrieb)  | validiert (PR-CI)      |

## Lokale Prüfungen vor den Commits

- B13 (`d87c4001`): `version-list-scope` rot ohne Fix, grün mit Fix; `audit-log`, `audit-hash-roundtrip`, `coverage`, `emergency` grün (36/36); der Agent fuhr zusätzlich 15 Files (271 Tests) grün, darunter `versions.db`. Filterregel: Scoped Reader sieht eine Version, wenn er ihren Commit-Eintrag im Audit Log oder eines ihrer Deployments sieht; Zeilen werden ausgeblendet, Nummern bleiben global. Alternative Lesart (Felder leeren, Zeilen behalten) verworfen, weil die Rule base ebenfalls ausblendet.
- Volle `pnpm test:db` lokal (Container-PostgreSQL, Stand B1–B7, 10:46–12:01): 694 passed, 5 failed, 17 skipped, 1 Vitest-Worker abgestürzt. Alle 5 Fehler sind Umgebung: 2× 40001 „Concurrent Rule Base publication“ durch parallele Probe-Läufe in derselben Datenbank (siehe Beobachtung Advisory Lock), 3× 5-s-Timeout unter Last (`inventory-adopt`, `rule-folders`, `versions`). Isoliert wiederholt: `asg-auto-adopt` 62/62, `inventory-adopt` grün, `rule-folders` 16/16 (mit `--testTimeout=30000` nur lokal zur Diagnose; auf dem Base-Commit timen dieselben Tests lokal ebenso aus).
- Gezielt mit allen Fixes (B8–B14): `change-set-races`, `serving-roles`, `api-contract`, `nul-input`, `terraform-drift` + `drift` (58/58), `audit-log` + `audit-hash-roundtrip` (16/16).
- B16: `expiry-proposal-principal` rot ohne Fix (200 statt 403), grün mit Fix; `approval.db` (Expiry-Takeover/Dismiss) grün (15/15); `pnpm test:unit` 562/562; eslint/prettier auf den geänderten Files grün. Nachbesserung nach val3: Guard hinter den Lookup verschoben, damit eine unbekannte Proposal weiter 404 liefert (`bearer-api.db.test.ts`).
- B17: Test rot ohne Fix („Expected a repository file“), grün mit Fix; `pnpm test:unit` 563/563; eslint/prettier grün.
- B18: Test rot ohne Fix (`cancelled` statt `sent`), grün mit Fix; `alerts`, `asg-auto-adopt` (74/74), `inventory-adopt`, `approval` (36 passed, 3 skipped) grün; `pnpm test:unit` 563/563.
- B19: Test rot ohne Fix (0 SIGTERM-Handler während migrate), grün mit Fix; migrate auf leerer und migrierter DB endet weiter mit exit 0 (2,1 s / 1,2 s); `pnpm test:unit` 81 Files / 564 Tests. Linux-Verhalten aus Runde 6b: `docker stop` direkt nach `docker run` brauchte 30 s und endete mit 137, mit Handler (`--init`) unter 0,5 s.
- B20: Unit-Test rot ohne Fix, grün mit Fix; `alerts.db` 12/12 (bestehender Teams-Kartentest unverändert grün); `pnpm test:unit` 565/565.
- B21: Test rot (500), grün mit Fix; `api-contract` + `nul-input` 4/4; `pnpm test:unit` 565/565.
- B22: Test rot ohne Fix (Approvals `[]`), grün mit Fix, Kontrollfall grün; alle Folder-bezogenen db-Files (`api-contract`, `approval`, `change-set-races`, `folder-rebase-removal`, `preview-address-lists`, `rule-folders`, `rule-write-response`, `scheduled-commits`, `writer-handover`: 65/65) und der Folder-Test in `versions.db` (2/2) grün; `pnpm test:unit` 565/565.
- B23: Test rot ohne Fix (`later: ["Query read timeout" ×3]`), grün mit Fix (`["ok","ok","ok"]`); Reproduktion mit TCP-Relay im Child-Prozess, dessen Verbindung still wird (kein Reset). Fix in `openDatabase`: nach „Query read timeout“ `client.end()`, pg zerstört den Socket, pg-pool verwirft den Client beim Release.
- B24: Test rot ohne Fix (Keepalive 7200 + 75 × 9 = 7875 s), grün mit Fix (15 + 5 × 3 = 30 s < 45 s Lease). Fix: `tcp_keepalives_idle/interval/count` per `set_config` in `onCreateConnection`, wie die bestehenden `nsgfw.*`-Settings. Kein `idle_in_transaction_session_timeout`: es würde auch lebende Transaktionen beenden, die zwischen Statements warten (nicht vollständig geprüft). Verhalten bei echtem Paketverlust belegt nur Runde 9b (toxiproxy pause/delete); den Keepalive-Effekt selbst prüft die Linux-Validierung nicht.
- B23/B24 gemeinsam: alle db-Test-Files, die `withDeploymentLease`, `openDatabase(` oder Pool-Verhalten berühren, plus `preview-address-lists` (49 Files: 45 passed, 4 skipped; 422 Tests: 405 passed, 17 skipped); `pnpm test:unit` 82 Files / 565 Tests; eslint und prettier auf den geänderten Files grün.
- B25: Test rot ohne Fix (1 statt 2 `denied`-Einträge), grün mit Fix (`attemptMutation`, `setToolPaths`, `apiAccessDenied`). Fix: Recovery-Prüfung des Bearer-Hooks nach `resolveBearer` und `auditActors.set`, wie im Session-Pfad (`accessSession` vor der Recovery-Prüfung). Ein Principal ohne Role zählt nun auch in Recovery in `bearer_denial`. Bearer-/Recovery-bezogene db-Files: 40 Files: 38 passed, 2 skipped; 520 Tests: 508 passed, 12 skipped; `pnpm test:unit` 82 Files / 565 Tests; eslint und prettier grün. Liegt nach val5, Linux-Validierung über die PR-CI (ci.yml).
- H50 versuchsweise gefixt (`pastExpiry` mit `<=`): `versions.db.test.ts` „checks enabled Allow expiry on history preparation … (delete|disable)“ fixiert den Ablauftag selbst als „last eligible UTC day“ und wurde rot → Fix zurückgenommen, nicht committet.
- HEAD `b5f18d41`: `pnpm test:unit` 80 Files / 562 Tests, `pnpm lint`, `pnpm format:check` grün.
- Die volle `test:db` läuft je Batch in der Linux-CI (verbindlich).

## Linux-Validierung

| Lauf  | Commit     | Bugs                                                                    | Thread                                                               | Ergebnis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----- | ---------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| val1  | `8d138b98` | B1–B3                                                                   | „nsgfw Linux-CI val1 8d138b98 (B1-B3)“ (Endorian, Container)         | install, build, lint, format, licenses, unit (78/553), db (62 Files, 698 Tests, 17 skipped), browser, e2e (86/86, `--workers=2`), image-build grün; image-test rot – Umgebung: Git Bash schrieb `--env ENTRA_CERTIFICATE_PATH=/tmp/…` in einen Windows-Pfad um (`MSYS2_ARG_CONV_EXCL` greift nur auf Präfixe). Script ergänzt um `ENTRA_CERTIFICATE_PATH=`, Probe bestätigt. image-test folgt mit val2.                                                                                                                                                                                                                                    |
| val2  | `0b56614e` | B4–B6 (+ contract-mocks: terraform 1.15.7 / tofu 1.13.10 × azurerm 4/5) | „nsgfw Linux-CI val2 0b56614e (B4-B6)“ (Endorian, Container)         | install, build, lint, format, licenses, unit (79/556), contract-mocks (terraform/tofu × azurerm 4/5), db (62 Files, 700 Tests, 17 skipped), browser, e2e (86/86), image-build grün → B1–B6 validiert (außer image-test). image-test rot – Umgebung: Git Bash schrieb `-subj /CN=HealthFixture` in einen Windows-Pfad um; Script um `/CN=` ergänzt, Probe rc=0; image-test folgt mit val3.                                                                                                                                                                                                                                                  |
| val3  | `8229bef9` | B7–B17 (+ contract-mocks)                                               | „nsgfw Linux-CI val3 8229bef9 (B7-B17)“ (Endorian, Container)        | RED: install, build, lint, format, licenses, unit (80/563), contract-mocks (4/4), browser, e2e (86/86), image-build und erstmals image-test grün; db 719 passed, 17 skipped, **1 failed**: `packages/db/test/bearer-api.db.test.ts:626` erwartet 404 für eine unbekannte Expiry-Proposal eines Service Principals, der B16-Guard (`39415e1f`) antwortete vorher 403. Ursache: B16, lokal nur die betroffenen Files geprüft, `bearer-api` nicht. Fix nach vorn: Guard nach dem Lookup (`8b3a05da`), `bearer-api` + B16-Test 10/10 grün. Abweichung „bis zu 3 Fixes pro Batch“: ein Lauf dauert ~70 min (db 41 min), nur einer gleichzeitig. |
| val4  | `4e3c00c9` | B1–B21 inkl. B16-Nachbesserung (+ contract-mocks)                       | „nsgfw Linux-CI val4 4e3c00c9 (B7-B21)“ (Endorian, Container)        | **GREEN**: install, build, lint, format, licenses, unit (82 Files / 565), contract-mocks terraform/tofu × azurerm 4/5, db (73 Files: 69 passed, 4 skipped; 738 Tests: 721 passed, 17 skipped), pwinstall, browser, e2e (86/86, `--workers=2`), image-build, image-test. Alle Bugs B1–B21 liegen auf oder vor diesem Commit → validiert.                                                                                                                                                                                                                                                                                                    |
| val5  | `340af0df` | B1–B24 (+ contract-mocks), finaler Lauf                                 | „nsgfw Linux-CI val5 340af0df (B1-B24, final)“ (Endorian, Container) | **GREEN**: install, build, lint, format, licenses, unit (82 Files / 565), contract-mocks terraform/tofu × azurerm 4/5, db (76 Files: 72 passed, 4 skipped; 742 Tests: 725 passed, 17 skipped; 2 423 s, wie val4), pwinstall, browser, e2e (86/86, `--workers=2`), image-build, image-test. B22–B24 validiert. Aufgeräumt inkl. der gezogenen terraform-/opentofu-Images.                                                                                                                                                                                                                                                                   |
| PR-CI | `e8cc00f0` | B1–B25                                                                  | PR #256, GitHub Actions                                              | **GREEN**: `CI` / verify (ci.yml, 1 h 17 min), `Terraform Data contract checks` mock-apply terraform/tofu × azurerm 4/5. `infra-mocks` nicht ausgelöst (Path-Filter `infra/**`, `roles.json`; der Branch ändert beides nicht). B25 validiert.                                                                                                                                                                                                                                                                                                                                                                                              |
| PR-CI | `0276d791` | B1–B25 (nur BUGHUNT.md geändert)                                        | PR #256, GitHub Actions, Run 47180735499                             | RED: e2e 85 passed, **1 failed**: `instance-recovery.spec.ts:13` mit „sorry, too many clients already“. Umgebung, nicht Code: Die Suite startet rund 16 Fixture-Server mit eigenen Pools gegen einen PostgreSQL mit `max_connections` 100. Lokal gemessen (08.12., 2 Workers, postgres:17-alpine): 60–84 offene Connections, 86/86 grün, fast alle idle in Pools. Fix: ci.yml setzt vor `test:e2e` `max_connections = 300` (`alter system`, Container-Restart, Check).                                                                                                                                                                     |

## Manuell prüfen

- **Leseleck durch any→any-Draft (ADR 0012, hoch).** Ein Editor mit Rolle nur auf einer Zone legt einen Draft `any → any, any service` an (nie Submit) und sieht danach über `/api/rule-base` alle Rules der Rule base mit Flag „through your Change set“. Ursache: `packages/engine/src/read-coverage.ts:50-83` (`readableRules`) nimmt jede eigene Draft-Rule als Anker, any→any überlappt alles. Der Code folgt wörtlich der ADR-0012-Regel („Rules whose source, destination and service overlap a Rule they added“), die ADR verwirft aber genau dieses Szenario als Grund ihrer Änderung. Designentscheidung nötig (Vorschläge: Anker nur auf NSGs von Zones, die der Author lesen darf, oder Anker mit Coverage außerhalb der eigenen Scopes ignorieren). Test (nicht committet, scheitert auf main): Agent-Worktree `apps/server/test/authz-coverage-any.db.test.ts`, Inhalt im Abschnitt „Tests zu Manuell prüfen“ unten.
- **Step 5 und ASG-Referenzen (H15).** translation-engine.md Step 5 sagt, ASG-Referenzen gelten als bekanntes Ziel; `packages/engine/src/egress.ts:195` und `:48` behandeln sie wie unbekannt. Beispiel 16 der Doku scheitert (eine ASG-Referenz-Zeile bleibt auf jeder destination-enforced Zone). Ein Fix ändert die Engine-Ausgabe bestehender Rule Bases (neue Engine-Version + Re-translation, ADR 0028); ob ASG-Referenzen wegen Member-Step-Timing bewusst nicht vertraut werden, ist im Code nicht dokumentiert. Nicht behoben.
- **Fehlende Rule warning für Application Gateway v2 (H16).** Ein Deny, den der Gateway-Zone-Outbound weglässt (Azure verbietet dort ein outbound Deny-all), ist für Traffic aus dieser Zone nicht durchgesetzt; die in translation-engine.md Step 6 und ADR 0016 genannte Warning existiert nicht (`packages/engine/src/rule-warnings.ts`). Neue Warning inkl. Übersetzungen nötig; nicht behoben.

- **Adopt bei mehreren Rule-Drifts auf einer NSG (H20, mittel).** Zwei Portal-Rules auf derselben NSG: `adoptDrift` (`packages/db/src/adopt-drift.ts:115-119`) verweigert eine zweite Adopt, solange der Actor einen Change set hat (409), und `adoptedOnly` (`apps/server/src/deployment-precheck.ts:19-29`) akzeptiert eine Ressource nur, wenn jede Live-Abweichung von derselben Version adoptiert ist. Kein Adopt-Change-set kann deployen („drift: …nsg-a“), nur Overwrite bleibt (löscht beide fremden Rules). Fix verlangt eine Entscheidung zwischen ADR 0026 („ein Change set pro Ursache“) und der Regel „Deployment akzeptiert nur exakt adoptierte Drift“ (Learning). Test liegt im Agent-Worktree `agent-ae65999685fb0f73e` (`drift-adopt.db.test.ts` „adopts two foreign rules of one NSG …“).

- **Worker erhält `drift_adoption` INSERT erst beim zweiten `grants.sh`-Lauf (H25, niedrig).** `grant_terraform_drift_console_roles()` (`packages/db/src/migrations/049-terraform-drift-console.ts:56-72`) gibt `select, insert on drift_adoption` jeder Rolle mit Column-INSERT auf `drift_overwrite.environment_id`; der Worker bekommt diesen Grant erst durch `grant-drift-runtime.sql`, das nach `grant-serving-roles.sql:113` läuft. Ergebnis: frische und neu gestartete/aktualisierte Installationen haben verschiedene Rechte. Der Kommentar in 049 („an Adopt also follows the Overwrite grant, as 044 does“) macht unklar, welcher Zustand gewollt ist; Least Privilege spricht gegen den Worker-Grant. Ein Fix bräuchte eine neue Migration mit `create or replace`. Test im Agent-Worktree `agent-a32fbed866b30bad8` (`serving-roles.db.test.ts` „gives the split logins the same privileges when grants.sh runs again …“).

- **Drift bei offenem Terraform-PR lässt sich nicht auflösen (Folge von B10).** Nach dem Fix ist die Drift sichtbar, alarmiert und auditiert, aber ein Merge durch eine Person setzt sie weiter per Apply zurück. Adopt antwortet 409, solange ein Write `pending`/`inflight` ist (`adopt-drift.ts:132`), Terraform-Overwrite 409, solange ein Stage `publishing`/`open`/`merged` ist (`terraform-drift.ts:801`). Möglicher nächster Schritt: Pre-check pro Stage-Watch-Tick (nur wenn `resource_drift` für eine Ressource der Roots existiert) und PR bei `TerraformDrift` schließen wie bei einer Rejection (`terraform-stages.ts:1374-1393`). Designentscheidung, nicht umgesetzt.

- **Gruppen-Membership veraltet zwischen Approval/Schedule und Commit (H39/H40, mittel, fail closed).** `bearer_membership.checked_at` wird nur durch eigene Requests der Person aufgefrischt (`packages/db/src/access.ts:59-64`); `approval-review.ts:263-275` zählt eine Gruppen-Approval und `commit-schedules.ts` einen Gruppen-Scheduler nur mit Membership jünger als 15 Minuten. Folge: Ein Commit nach Feierabend verliert die Approval eines Gruppen-Approvers, ein geplanter Commit eines Gruppen-Editors scheitert, obwohl beide noch in der Gruppe sind. Learning „Recheck current group membership for both review decisions“ verlangt die frischeste geprüfte Membership; ein Fix braucht einen Graph-Lookup zur Commit-Zeit (Directory-Call aus dem Worker) – Designentscheidung, nicht umgesetzt. Tests im Agent-Worktree `agent-a70fbb7cb3ac0bd78` (`apps/server/test/approval-abuse.db.test.ts`, Tests 1 und 2).

- **GitHub/Azure DevOps nur gegen echte APIs prüfbar (Runde 6a).** (1) Ob GitHub für Files von 1–100 MB im JSON-Media-Type statt `encoding: "none"` auch 403 `too_large` liefert; B17 deckt nur die dokumentierte Variante ab. (2) Ob `allow_squash_merge`/`allow_merge_commit`/`allow_rebase_merge` mit den Rechten der GitHub App sichtbar sind; sonst merged `mergeWhenAllowed` (`packages/git/src/index.ts`) nie. (3) Ob `lastMergeCommit` von Azure DevOps nach Squash/Rebase-Completion der Commit auf dem Target-Branch ist (`azure-devops.ts:136-146`). Runbook: docs/runbooks/nightly-azure.md.

- **Gebrochene Audit-Hash-Chain ohne Alert (H46, mittel).** architecture.md:101 („reports a broken hash chain to the alert channel and the health view“); `verifyAuditIfDue` (`packages/db/src/audit-verification.ts:116-207`) setzt nur `broken_id` und loggt `auditChainBroken`; `alert_delivery` kennt keine Audit-Art (CHECK in `041-alert-notifications.ts:7`), docs/runbooks/alert-channel.md nennt das Ereignis nicht. Ein Fix braucht eine neue Alert-Art (neue Migration mit CHECK und SECURITY-DEFINER-Trigger auf `audit_verification.broken_id`, `AlertMessage`, Titel, Runbook) und eine Entscheidung, welches Dokument gilt. Test im Agent-Worktree `agent-a784c906b6f725a4b` (`packages/db/test/audit-verification.db.test.ts` „reports a broken hash chain to the configured alert channel“).

- **Ablauftag einer Rule (H50, mittel).** `pastExpiry` (`packages/db/src/rule-operations.ts:128-133`) und der 012b-Trigger zählen den Ablauftag selbst als gültig (UI: „Use today or a future date“), der Worker (`rule-expiry.ts:267`, `:329`, `:509`; operations-reference: Prüfung um Mitternacht UTC) deaktiviert die Rule um 00:00 UTC desselben Tages. Folge: Eine Rule mit `expiryDate = heute` wird committet, deployt, öffnet Traffic und wird beim nächsten Worker-Lauf per Tool-Commit wieder deaktiviert; eine Deny-Rule erzeugt sofort ein Disable-Proposal. Beide Seiten sind durch Tests fixiert (`versions.db.test.ts` „last eligible UTC day“ vs. Worker-Sweep `versions.db.test.ts:2131`). Entscheidung nötig: Ablauf am Anfang (Validierung `<=`, UI-Text, ggf. neue Migration für den Trigger) oder am Ende des Tages (Worker). Test im Agent-Worktree `agent-a27212be290fa28af` (`apps/server/test/time-boundaries.db.test.ts`).
- **Teams-Escapes (B20).** Ob der Teams-Renderer CommonMark-Backslash-Escapes in Adaptive-Card-TextBlocks anzeigt (statt sichtbarer Backslashes), nur gegen echtes Teams prüfbar. **Rule-Namen mit Steuerzeichen**: ob ARM CR/LF in NSG-Rule-Descriptions annimmt und 140 Zeichen gleich zählt (`packages/engine/src/packing.ts:180-182`), nur gegen echtes Azure (docs/runbooks/nightly-azure.md).

- **Groß-/Kleinschreibung der Managed-NSG-ID im Data contract (Runde 8a).** `packages/contract/src/index.ts:69` nimmt `name` und `parent_id` aus der ungekürzten `managedNsgId`; ändert sich deren Schreibweise zwischen Versionen, könnte azapi die NSG ersetzen (destroy/create), ARM vergleicht case-insensitiv. Nur mit Terraform gegen echtes Azure prüfbar (docs/runbooks/nightly-azure.md). Ebenso offen: ob die azurerm-ASG-Association bei kleingeschriebenen ASG-/NIC-IDs dauerhafte Diffs zeigt.

- **Laufzeit der Crossing-flow-Deltas (H57, hoch).** `packages/engine/src/flow-space.ts:370-378` schneidet jede alte mit jeder neuen Entscheidung; translation-engine.md („grows with the size of the change“) und architecture.md (Preview p95 2 s) werden verfehlt: 53 Rows 17 ms, 203 Rows 348 ms, 403 Rows 5,2 s, 503 Rows 12,5 s. Gleiches Muster in `sideOpenings` (`:430`) und `openedFlow` (`:460`). Ein Fix ist ein Algorithmus-Umbau (ein First-match-Durchlauf über beide Policies oder Achsen-Index, plus Box-Cap wie `hasPolicyOverlap`), der die Engine-Ausgabe bit-genau erhalten muss; ein Cap mit konservativem Ergebnis ändert die Ausgabe (ADR 0028). Nicht im Rahmen eines minimalen Fixes umgesetzt. Test im Anhang.
- **Limit-Prüfung nach dem Packen (H58, mittel).** `packages/engine/src/targets.ts:45-58` packt alle Kandidaten aller Zones, `measureNsg` (`translation-result.ts:85`) prüft danach; Speicher wächst linear mit Zones, beim Ziel von 20 000 Zones läuft der Worker vor der Ablehnung aus dem Speicher. Fix: laufender Row-Zähler pro Zone, Abbruch bei `rulesPerNsg` mit `topRules`. Berührt die Fehlermeldung der Engine (Step 9). Test im Anhang.

- **Netto-Folder-only Change set (H61, niedrig).** ADR 0021/0008 Ausnahme 3 („only Folder edits needs no Approval“) gegen `isLayoutOnlyDraft`, das jeden Eintrag der Edit-History prüft: Eine angelegte und wieder gelöschte Rule verlangt Instance-Approval für einen No-op. Ein Fix würde eine Approval-Ausnahme lockern; Entscheidung nötig. Test im Anhang.
- **PostgreSQL-Keepalive und Pooler in Azure (B24).** Azure Database for PostgreSQL setzt `tcp_keepalives_*` und `idle_in_transaction_session_timeout` als Server-Parameter; prüfen, ob die Session-Werte aus `onCreateConnection` dort greifen und ob ein vorgeschalteter PgBouncer (Port 6432) sie durchlässt (die bestehenden `set nsgfw.*` haben dieselbe Voraussetzung). Siehe docs/runbooks/nightly-azure.md. Offen: ob zusätzlich `idle_in_transaction_session_timeout` sinnvoll ist (verlangt den Nachweis, dass keine Transaktion zwischen Statements auf ARM/HTTP wartet).
- **Adopted Drift als Teilmenge (H65, niedrig).** Soll ein Deployment auch akzeptieren, wenn Azure nur einen Teil des adoptierten Drifts zeigt (jemand hat eine von zwei adoptierten Rules von Hand zurückgenommen)? Learning l-dc09c5d6 sagt „exactly“. Test-Skizze: `drift_adoption` mit zwei Rule-Differences, eine Rule im Mock-ARM-NSG löschen, Stage 2 muss mit `Drift:` scheitern.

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
- Emergency (Runde 5): Den Revert eines abgelehnten Emergency Commits kann sein Owner verwerfen; der committende Admin kann seinen Emergency Commit danach selbst approven; Approval-Stufen werden beim Commit eingefroren.
- Migrationen (Runde 5): Migrationen vergeben Grants nur an Rollen, die beim Lauf existieren; frische Installationen hängen allein an `grants.sh`, Upgrades bekommen beides (heute nur redundante Column-Grants aus 037/040 plus H25). Ein aus `scripts/grant-*.sql` entfernter Grant bliebe auf Upgrades bestehen. 039c legt die permissive RLS-Policy nur auf Tabellen ohne aktiviertes RLS an (laut Kommentar gewollt).
- Git (Runde 6a): Azure DevOps `changedFiles` wirft bei ungültiger Tree-Antwort einen einfachen `Error` (Retry), GitHub nur bei `truncated` `UnverifiableRevision` (H44). `retryDelay` (`azure-devops.ts:111`, `packages/azure/src/read.ts:22`) parst `Retry-After: -1`/`1.5` als Datum und retryt sofort. GitHub hat keine Rate-Limit-Behandlung; ein 403/429 erscheint als `gitRepositoryAccess` (422). Ein auf einen anderen Base-Branch umgehängter und dort gemergter PR passiert `foreignMerge`; die Azure-Beobachtung fängt ihn ab (applyTimeout statt falschem Erfolg).
- Alerts (Runde 6c): `dropDeletedAdoptedAsgs` (`deployment-members.ts:345`) verengt die `differences` einer NIC-Drift und löst so einen weiteren „New Drift“-Alert aus (laut Runbook zählen geänderte Differences als neue Erkennung). `deliverDueAlerts` sendet höchstens 25 Zeilen pro Minuten-Tick; ein Rückstau von Hunderten braucht viele Minuten.
- Runtime (Runde 6b): `/readyz` bleibt 200, bis der Listener schließt; Fehlermeldungen sind grob („Check the database connection, permissions and listener configuration“ auch für eine gescheiterte Migration); `scripts/test-recovery-probe.ts` ruft `main` ohne catch (Stack-Trace nur in der Test-Fixture); ein migrate, das beim Warten auf den Kysely-Lock gestoppt wird, hinterlässt das pg-boss-Schema ohne App-Schema (zweite Transaktion, ein weiteres migrate läuft sauber durch); der `pg_hba` von `postgres:17-alpine` vertraut 127.0.0.1, falsche Passwörter fallen in `test-image.sh` nicht auf.
- Taint/Zeit (Runde 7): Rule IDs sind beliebige Labels und werden nur geprüft, wenn die Rule NSG-Rules erzeugt (ADR 0005 nimmt NSG-taugliche IDs an; eine solche Rule kann später nie in einer Zone wirken); Rule expiry ist nur UTC (console.md:462 nennt Instanz-Zeitzone als offen); ein Schedule in der Vergangenheit antwortet 409 `scheduleChanged` (irreführender Grund); `certificate-health.ts:16` meldet „expired“ schon bei `now == notAfter` (X.509 inklusiv, < 1 s). SQL, SMTP, Graph, JSON-Webhook, Logs, Exporte und Console-Rendering ohne unsichere Flüsse.
- Complexity (Runde 9a): Rule-, REST- und Gruppen-Listen haben kein `maxItems`, nur das Fastify-Body-Limit von 1 MiB greift; die Audit-Suche läuft linear über alle Einträge eines Tenants. Regex-Schemas ohne ReDoS, `planRuleOperations`, `rankRules`, `prefixList`, `addressUnion`, `flatten` ohne superlineare Pfade.
- Lifecycle (Runde 8b): Ein zweites Approve derselben Person auf einen Approved Change set antwortet 204 und schreibt einen weiteren `approve`-Audit-Eintrag ohne Zustandsänderung; Submit wirkt nur auf den aktuellen Change set (404 sonst); nach Commit/Discard wählt der Server einen anderen offenen Change set als aktuellen (`selectRemainingDraft`), im Glossar nicht beschrieben; `GET /previews/:rev` liefert einem nicht beteiligten Approver 404 statt „pending“, solange die rebaste Preview rechnet. Rebase-Konflikte traten in den Zufallsläufen nie auf (Lücke für eine nächste Runde).
- Netzwerk (Runde 9b): toxiproxy 2.12 `timeout` modelliert keine half-open Sockets (pause/disconnect/delete nötig); Requests haben keine Gesamt-Deadline (PUT 18,7 s bei 200 ms Latenz); `connectionTimeoutMillis` deckt die `set`-Statements in `onCreateConnection` nicht ab; der Worker loggt „PostgreSQL job queue unavailable.“ 63–127-mal pro Fehler; pg-boss hat einen eigenen Pool ohne `statement_timeout`/`query_timeout`/Keepalive (unbestätigt, ob er hängen kann); ein Schnitt im Lease-Acquire hält `publicationLock` instanzweit (nicht reproduziert, mit B24 ebenfalls nach ~30 s frei). Korrekt: Latenz- und Partitions-Recovery, reset_peer ohne Crash und ohne Teil-Write (Audit-Chain intakt), Migrate unter Bandbreitenlimit.
- Learnings als Orakel (Runde 10a): 23 Claims aus Learnings/ADRs halten; Property-Tests (inkrementelle = volle Übersetzung, 7 485 Vergleiche; NSG-Entscheidung = First-match, 117 880 Flows; Affected Zones decken jede geänderte Entscheidung, 660 000 Checks) grün. `findingKey` (`emergency.ts:19-28`) hasht `assignmentId` ohne Lowercase, `waiverId` mit (fail closed). ADR 0021 liest sich, als bräuchte jeder Folder-Move Approval; Tests fixieren, dass ein Move mit identischen NSGs Approvals behält.
- Console (Runde 11, kein Bug): Hits-Spalte kann „no access“ nicht zeigen (Server sendet `null` für beides, console.md:25/232); Rule-Editor ohne die Expiry-Warnungen aus console.md:46-47; Commit-Bar bietet kein „Submit for Approval“ (console.md:86); Emergency-Commit-Button erscheint für Admins jeder Scope, die Ablehnung nennt die Scopes nicht (console.md:305-306); Schedule in UTC, alle anderen Zeiten lokal; „Expiring“-Chip zählt auch abgelaufene und deaktivierte Rules. Geprüft und korrekt: Rule-Tabelle/Filter, `mergeWrittenRules`, Rule-/Object-Writes, Rule-Warnings-Refresh, Blocking-Policy-Effekte und Waiver, Approver-Statuszeile, Zone-Bänder, Security-Layer-Bänder, Zone-Settings-Warnungen, Overwrite-Flowtext, Inbox-Gründe, Role-Gating, Audit-Datumsfilter, Schedule-UTC.
- Audit (Runde 12): Ein mit 409 `previewChanged` abgelehnter Commit schreibt zwei Einträge (erfolgreiches `refreshPreview` und den fehlgeschlagenen `commit`), vermutlich gewollt; `saveObservations` (`environments.ts:236-265`) schreibt `environmentCheck` immer als Scheduler „nsgfw“, latent falsch, falls ein Admin-Onboarding je bestehende Environments mitgibt. Geprüft und korrekt: Refusal-Pfad aller mutierenden `/api/`-Routen (genau ein `failed`/`denied`-Eintrag), Instance-/Environment-Settings, Onboarding, Recovery-Entscheidungen und `auditTransaction` (Retry-sicher, Flush nach Commit). Nicht einzeln geprüft: Scopes der Erfolgspfade von Rule-, Change-set- und Version-Routen.

## Aufräumen offen

- T3-Worktrees der delegierten Threads unter `C:/Users/Stephan/.t3/worktrees/nsgfw/` (verwaltet von T3, nicht von Hand gelöscht, damit die Threads lesbar bleiben): `t3-36fbe5e8…` (val1), `t3-41675ee0…` (val3), `t3-5cd72a6d…` (Runde 6b), `t3-2c69d081…` (val4), `t3-ebf1fa5a…` (Runde 9b), `t3-831dca3f…` (val5) sowie die Baseline- und val2-Worktrees. Die Threads haben ihre Container, Images, Volumes und Temp-Verzeichnisse selbst entfernt.
- Container `nsgfw-bughunt-20261202-pg` und `nsgfw-bughunt-20261202-runner` aus der Session vom 02.12. laufen weiter (nicht von dieser Session, nicht angefasst).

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

`apps/server/test/approval-abuse.db.test.ts`, Tests 1 und 2 (H39/H40, Gruppen-Membership veraltet; scheitern auf main und auf dem Branch):

```ts
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import {
  claimExpiryProposal,
  claimInventoryProposal,
  publishScheduledCommits,
  runRuleExpiry,
} from "@nsgfw/db";
import {
  app,
  approvalKey,
  db,
  edit,
  options,
  origin,
  post,
  session,
  tenantId,
  type Cookies,
} from "./publication-fixture.js";

const call = (
  who: Cookies,
  url: string,
  payload?: object,
  method: "GET" | "POST" | "PUT" | "DELETE" = payload ? "POST" : "GET",
) =>
  app.inject({
    cookies: who,
    url,
    method,
    headers: { origin },
    ...(payload && { payload }),
  });
async function assign(
  admin: Cookies,
  kind: "user" | "group" | "servicePrincipal",
  principalId: string,
  role: string,
) {
  const response = await call(
    admin,
    "/api/access/assignments",
    { scope: "instance", kind, principalId, role },
    "PUT",
  );
  expect(response.statusCode, response.body).toBe(204);
}
async function describe(owner: Cookies, setId: string) {
  const { token } = (await call(owner, "/api/change-sets")).json<{
    token: string;
  }>();
  const details = await call(
    owner,
    "/api/change-sets/" + setId + "/details",
    { token, description: "Reviewed change", ticket: "" },
    "PUT",
  );
  expect(details.statusCode, details.body).toBe(204);
}
// The person stays in the group. Only the tool's last directory check ages,
// as it does when the person closes the browser.
async function goIdle(id: string) {
  await sql`update auth_session set group_checked_at=clock_timestamp()-interval '20 minutes',
    idle_until=clock_timestamp()-interval '1 minute' where object_id=${id}`.execute(
    db,
  );
  await sql`update bearer_membership set checked_at=clock_timestamp()-interval '20 minutes'
    where object_id=${id}::uuid`.execute(db);
}

it("counts a group approver's Approval at a later Commit while the approver is still in the group", async () => {
  const owner = await session(randomUUID());
  const group = randomUUID(),
    reviewerId = randomUUID();
  await assign(owner, "group", group, "approver");
  const reviewer = await session(reviewerId, false, [group]);
  const draft = await edit(owner, "idle-approver", "Idle approver", "create");
  const path = "/api/change-sets/" + draft.setId;
  await describe(owner, draft.setId);
  const submitted = await call(owner, path + "/decision", {
    decision: "submit",
    revision: draft.revision,
  });
  expect(submitted.statusCode, submitted.body).toBe(204);
  const approved = await call(reviewer, path + "/decision", {
    decision: "approve",
    revision: draft.revision,
    approvalKey: await approvalKey(reviewer, path, draft.revision),
  });
  expect(approved.statusCode, approved.body).toBe(204);
  await goIdle(reviewerId);
  const { token } = (
    await call(owner, "/api/change-sets/current/preview")
  ).json<{ token: string }>();
  const published = await post(app, owner, { ...draft, token });
  expect(published.statusCode, published.body).toBe(201);
}, 30000);

it("runs a scheduled Commit of a group editor who is still in the group", async () => {
  const admin = await session(randomUUID());
  const put = await call(
    admin,
    "/api/instance/approval",
    { level: "none" },
    "PUT",
  );
  expect(put.statusCode, put.body).toBe(204);
  const group = randomUUID(),
    schedulerId = randomUUID();
  await assign(admin, "group", group, "editor");
  const scheduler = await session(schedulerId, false, [group]);
  const draft = await edit(scheduler, "night", "Maintenance window", "create");
  await describe(scheduler, draft.setId);
  const { token } = (
    await call(scheduler, "/api/change-sets/current/preview")
  ).json<{ token: string }>();
  const scheduled = await call(scheduler, "/api/versions/schedule", {
    ...draft,
    token,
    schedule: { at: new Date(Date.now() + 3600000).toISOString() },
  });
  expect(scheduled.statusCode, scheduled.body).toBe(202);
  // The maintenance window arrives; the scheduler has long closed the console.
  await goIdle(schedulerId);
  await sql`update scheduled_commit set due_at=clock_timestamp() where set_id=${draft.setId}`.execute(
    db,
  );
  await publishScheduledCommits(
    db,
    { tenantId, paths: options.paths },
    options.commitPrecheck,
  );
  const notices = await sql<{
    reason: string;
  }>`select reason from scheduled_commit_notice where set_id=${draft.setId}`.execute(
    db,
  );
  expect(notices.rows).toEqual([]);
  const committed = await sql<{
    actor_id: string;
  }>`select actor_id from version_commit where set_id=${draft.setId}`.execute(
    db,
  );
  expect(committed.rows).toEqual([{ actor_id: schedulerId }]);
}, 30000);
```

Ergänzung in `packages/db/test/audit-verification.db.test.ts` (H46, Hash-Chain-Alert; Import `sql` aus kysely und die Helfer `fixture`, `health`, `owner` der Datei):

```ts
it("reports a broken hash chain to the configured alert channel", async () => {
  // architecture.md, Audit chain verify: "reports a broken hash chain to the
  // alert channel and the health view".
  await sql`insert into instance_settings(tenant_id,overrides)
    values(${tenantId},${JSON.stringify({ alertChannel: { kind: "email", address: "ops@example.test" } })}::jsonb)
    on conflict(tenant_id) do update set overrides=excluded.overrides`.execute(
    owner,
  );
  const first = fixture("1", null);
  const tampered = { ...fixture("3", first.hash), reason: "edited later" };
  await owner.insertInto("audit_entry").values([first, tampered]).execute();
  await verifyAuditIfDue(owner);
  expect(await health()).toMatchObject({ status: "broken" });
  const queued = (
    await sql<{
      tenant_id: string;
    }>`select tenant_id from alert_delivery where tenant_id=${tenantId}`.execute(
      owner,
    )
  ).rows;
  expect(queued).toHaveLength(1);
});
```

`apps/server/test/time-boundaries.db.test.ts` (H50, Ablauftag; scheitert, solange Validierung und Worker verschieden zählen):

```ts
import { expect, it } from "vitest";
import { sql } from "kysely";
import { runRuleExpiry } from "@nsgfw/db";
import { anyAddress } from "@nsgfw/model";
import {
  app,
  db,
  tenantId,
  options,
  zone,
  session,
  edit,
  post,
  allowCommit,
  origin,
} from "./publication-fixture.js";

async function latestVersion() {
  return (
    await sql<{
      number: number;
      actor: string | null;
    }>`select v.number,c.actor_id as actor from rule_base_version v left join version_commit c on c.number=v.number order by v.number desc limit 1`.execute(
      db,
    )
  ).rows[0];
}

it("does not treat an expiry date that the Commit accepted as not past as expired on that same day", async () => {
  const admin = await session("expiry-boundary-admin");
  await allowCommit(admin);
  // The validation and the Version trigger call only dates before today past.
  const today = new Date().toISOString().slice(0, 10);
  const request = await edit(admin, "today", "Expires today", "create", {
    action: "allow",
    source: [anyAddress.id],
    destination: [zone.id],
    expiryDate: today,
  });
  const committed = await post(app, admin, request);
  expect(committed.statusCode, committed.body).toBe(201);
  const human = await latestVersion();
  // The same UTC day, one second after the Commit's own clock reading.
  await runRuleExpiry(
    db,
    { tenantId, paths: options.paths },
    new Date(Date.now() + 1000),
  );
  // Either the Commit refuses today's date, or the Rule stays enabled for it.
  expect(await latestVersion()).toEqual(human);
});
```

`packages/engine/test/flow-space-scale.unit.test.ts` (H57, `policyDeltas` ~n⁴; 12,5 s bei 500 Inbound-Rows statt < 3 s):

```ts
import {
  anyAddress,
  anyService,
  ruleBaseSchema,
  type Rule,
} from "@nsgfw/model";
import { expect, test } from "vitest";
import { policyDeltas, translate } from "../src/index.js";
import { example, inventory, present, rule } from "./preview-fixture.js";

// Round 9a: a Rule base far below the 1,994 NSG rule limit. k host Rules allow
// one port each, then k deny Rules from any close the neighbouring odd port.
// The Change set edits one Rule: the last deny Rule becomes "any service allow".
function base(k: number, edited: boolean) {
  const fixture = example();
  const rules: Rule[] = [];
  const addresses = [...fixture.addresses];
  const services = [...fixture.services];
  for (let i = 0; i < k; i++) {
    addresses.push({
      kind: "ip",
      id: `host-${String(i)}`,
      name: `host-${String(i)}`,
      address: `192.0.${String(i >> 8)}.${String(i & 255)}`,
    });
    const port = 1000 + 2 * i;
    services.push({
      kind: "service",
      id: `allow-${String(i)}`,
      name: `allow-${String(i)}`,
      protocol: "tcp",
      ports: { from: port, to: port },
    });
    rules.push(
      rule(`a${String(i)}`, `host-${String(i)}`, "web", `allow-${String(i)}`),
    );
  }
  for (let j = 0; j < k; j++) {
    services.push({
      kind: "service",
      id: `deny-${String(j)}`,
      name: `deny-${String(j)}`,
      protocol: "tcp",
      ports: { from: 1001 + 2 * j, to: 1001 + 2 * j },
    });
    const last = edited && j === k - 1;
    rules.push({
      ...rule(
        `b${String(j)}`,
        anyAddress.id,
        "web",
        last ? anyService.id : `deny-${String(j)}`,
      ),
      action: last ? "allow" : "deny",
    });
  }
  return ruleBaseSchema.parse({ ...fixture, rules, addresses, services });
}

function web(k: number, edited: boolean) {
  const b = base(k, edited);
  return present(
    translate(b, inventory(b.zones)).find((n) => n.managedNsgId === "nsg-web"),
  );
}

test("policy deltas of a one-Rule change stay fast for a 500-row NSG", () => {
  const k = 250;
  const before = web(k, false);
  const after = web(k, true);
  expect(before.inbound.length).toBeGreaterThan(2 * k);
  expect(before.inbound.length).toBeLessThan(1994);
  const started = performance.now();
  const deltas = policyDeltas(
    before,
    after,
    "inbound",
    ["0.0.0.0/0", "::/0"],
    { local: [], includeLoadBalancer: true },
    [],
  );
  const elapsed = performance.now() - started;
  expect(deltas.some((d) => d.access === "allow")).toBe(true);
  // A quadratic pass over the first-match decisions needs well under a
  // second here. The design (translation-engine.md, "At the design target")
  // says the Crossing-flow cost grows with the size of the change.
  expect(elapsed).toBeLessThan(3_000);
}, 180_000);
```

`packages/engine/test/packing-limit.unit.test.ts` (H58, Limit erst nach dem Packen; 200 000 statt ≤ 39 880 gepackte Rows):

```ts
import { anyAddress, ruleBaseSchema, type Rule } from "@nsgfw/model";
import { expect, test, vi } from "vitest";
import { TranslationValidationError, translate } from "../src/index.js";
import * as packing from "../src/packing.js";
import { compact, example, present, rule, zone } from "./preview-fixture.js";

// Round 9a: one Rule from 2,000 service tag Objects over five protocols to
// any lands 10,000 NSG rules on each of 20 Zones, five times the 1,994 limit.
test("the NSG rule limit stops packing before every Zone holds 10,000 rows", () => {
  const fixture = example();
  const zones = Array.from({ length: 20 }, (_, i) =>
    zone(`z${String(i)}`, `10.2.${String(i)}.0/24`),
  );
  const tags = Array.from({ length: 2000 }, (_, i) => ({
    kind: "serviceTag" as const,
    id: `tag-${String(i)}`,
    name: `tag-${String(i)}`,
    tag: `Tag${String(i)}`,
  }));
  const protocols = ["tcp", "udp", "icmp", "esp", "ah"] as const;
  const services = protocols.map((protocol) =>
    protocol === "tcp" || protocol === "udp"
      ? {
          kind: "service" as const,
          id: protocol,
          name: protocol,
          protocol,
          ports: { from: 80, to: 80 },
        }
      : { kind: "service" as const, id: protocol, name: protocol, protocol },
  );
  const wide: Rule = {
    ...rule("wide", present(tags[0]).id, anyAddress.id),
    source: tags.map((t) => t.id),
    service: services.map((s) => s.id),
  };
  const base = ruleBaseSchema.parse({
    ...fixture,
    zones,
    addresses: [...fixture.addresses, ...tags],
    services,
    serviceGroups: [],
    rules: [wide],
  });
  const packed = vi.spyOn(packing, "packRule");
  try {
    expect(() => translate(base, compact)).toThrow(TranslationValidationError);
    const rows = packed.mock.results.reduce(
      (n, r) => n + (r.type === "return" ? (r.value as unknown[]).length : 0),
      0,
    );
    // 200,000 rows are built and hashed before the first limit check. The
    // engine already knows after one Zone that the Change set is blocked.
    expect(rows).toBeLessThanOrEqual(zones.length * 1994);
  } finally {
    packed.mockRestore();
  }
});
```

H61, zusätzlicher Test für `apps/server/test/folder-edit-pending-preview.db.test.ts` (nutzt dessen Helfer `people`, `createRule`, `folder`, `call`, `workspace`):

```ts
it("commits a Change set without Approval when its only net edits are Folder edits", async () => {
  const [a] = await people();
  const setId = await folder(a, "Layout");
  await createRule(a, "temporary");
  const { token } = await workspace(a);
  const removed = await call(a, "POST", "/api/rules/actions", {
    token,
    verb: "delete",
    ids: ["temporary"],
  });
  expect(removed.statusCode, removed.body).toBe(200);
  expect(
    removed.json<{ changeSet: { changedRuleIds: string[] } }>().changeSet
      .changedRuleIds,
  ).toEqual([]);
  let summary: { status?: string; layoutOnly?: boolean } | null = null;
  await expect
    .poll(
      async () => {
        const r = await call(a, "GET", "/api/change-sets/current/preview");
        summary = r.json<{ summary: typeof summary }>().summary;
        return summary?.status;
      },
      { timeout: 10000 },
    )
    .toBe("ready");
  const cur = (await call(a, "GET", "/api/change-sets/current/preview")).json<{
    token: string;
    revision: number;
    affectedZoneIds: string[];
  }>();
  expect(cur.affectedZoneIds).toEqual([]);
  // ADR 0021: a Change set that holds only Folder edits needs no Approval.
  const committed = await call(a, "POST", "/api/versions", {
    setId,
    revision: cur.revision,
    token: cur.token,
    description: "Layout only",
  });
  expect(committed.statusCode, committed.body).toBe(201);
}, 60000);
```
