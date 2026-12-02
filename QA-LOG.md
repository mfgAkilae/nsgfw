# nsgfw QA

- Start am 2. Dezember 2026 um 20:30:24 CET.
- Arbeits-Branch `fix/qa-2026-12-02-2`. Der Branch ohne Suffix existierte bereits.
- Baseline `5ddc7ac6fb6626a17b3ce722c56d5980b6b22d0b` von `origin/main`.
- Remote `https://github.com/mfgAkilae/nsgfw.git`.

## Rechner

| Hostname | environmentId | Zweck                                                                                                                     | Letzter Thread             | Aufräumstatus                                                                                                      |
| -------- | ------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Endorian | lokal         | Windows 11 (Build 26300), Linux-Docker 29.5.3, Node 24.22.3, pnpm 10.32.1, PostgreSQL 17.10 und Bash 5.2.15 in Containern | Main und QA Linux-Baseline | Eigene Runner, PostgreSQL, Volumes, Images und temporäre Dateien entfernt. Delegate hat seine Ressourcen entfernt. |

## CI-Checkliste

Mit Node.js 24, pnpm 10.32.1 und `postgres:17-alpine` (Trust, Port an Loopback gebunden):

1. `pnpm install --frozen-lockfile`
2. `pnpm build`, `pnpm lint`, `pnpm format:check`, `pnpm run licenses`
3. `pnpm test:unit`, `pnpm test:db`
4. `pnpm exec playwright install chromium` (CI verwendet zusätzlich `--with-deps`), `pnpm --filter @nsgfw/model test:browser`
5. In einer eigenen leeren Datenbank `pnpm test:e2e`
6. `docker build --tag nsgfw:qa-ci .`, `bash scripts/test-image.sh nsgfw:qa-ci`
7. Baseline-Smoke auf eigener leerer Datenbank: `node apps/server/dist/index.js --role migrate`, `node apps/server/dist/index.js --role all`, `GET /livez`, `GET /readyz` und Console.

Contract-Mocks aus `.github/workflows/contract-mocks.yml`, alle Kombinationen Terraform 1.15.7 / OpenTofu 1.13.10 und AzureRM 4 / 5:

```bash
pnpm install --frozen-lockfile
pnpm exec tsc -b packages/contract
"$CLI" fmt -check -recursive packages/contract
node packages/contract/test/terraform-mocks.mjs "$CLI" "$AZURERM_MAJOR"
```

Infra-Mocks aus `.github/workflows/infra-mocks.yml`, jeweils Terraform 1.15.7 und OpenTofu 1.13.10:

```bash
export TF_PLUGIN_CACHE_DIR="$RUNNER_TEMP/terraform-providers"
mkdir -p "$TF_PLUGIN_CACHE_DIR"
"$CLI" fmt -check -recursive infra
bash infra/instance/modules/migration/tests/wait.sh
bash infra/instance/modules/migration/tests/update.sh "$CLI"
bash infra/installation/tests/scripts.sh
for module in infra/installation infra/installation/access infra/instance infra/environment-access infra/tests/linked-access; do
  options=(-input=false -backend=false)
  if [[ "$CLI" == terraform ]]; then options+=(-lockfile=readonly); fi
  "$CLI" -chdir="$module" init "${options[@]}"
  "$CLI" -chdir="$module" validate
  "$CLI" -chdir="$module" test
done
```

## Baseline

- Windows hat Node 25.4.0, kein pnpm oder PostgreSQL im PATH. Verfügbar sind Docker mit `postgres:17-alpine` und eine separate, vorbestehende PostgreSQL-18-Installation unter WSL. Die bestehende Installation bleibt unberührt.
- Linux-Runner aus bereits vorhandenem `node:24-bookworm-slim` erstellt. Baseline-Archive enthält ausschließlich getrackte Dateien des Baseline-Commits.
- Offene Issues #48, #103, #104 und #224. #48 verweist auf Design-Dokumente und ADRs. #224 hält die bekannte Lücke zum Preview-Ziel unter Last fest.
- Spezifikationslektüre mit den Read-only-Lanes abgeschlossen. Abgedeckt sind README, AGENTS, Glossary, alle fünf Design-Dokumente, Operations reference, ADRs 0001–0030 und Design Review.
- Ein bereits vorhandenes, ungetracktes QA-Log für einen anderen Branch wurde vor dem Überschreiben separat gesichert. Dessen Container gehören zu einem anderen Lauf.
- CI und Mock-Workflows aus `.github/workflows/` geprüft. Die Image-Publikation ist an einen Push auf `main` gebunden.
- `pnpm install --frozen-lockfile` 7,7 s, `pnpm build` grün, `pnpm lint` 67 s, `pnpm format:check` 11 s, `pnpm run licenses` 0,9 s. Beim ersten Build fehlte der pnpm-Shim für Child-Prozesse. Ein Shim im temporären Container-PATH behob den Setup-Fehler.
- `pnpm test:unit` 553/553 in 19 s im Linux-Browser-Runner. Das Slim-Image hatte zuvor zwei umgebungsbedingte Fehler durch fehlendes OpenSSL.
- `pnpm exec playwright install chromium` grün, 28 s im Slim-Runner. `pnpm --filter @nsgfw/model test:browser` grün im Linux-Browser-Runner mit vorhandenen Systembibliotheken.
- `CI=1 pnpm test:e2e --workers=2` gegen eine eigene leere Datenbank grün, 86/86 in 3:56 min. Zwei Playwright-Worker halten die Parallelität nahe am CI-Runner.
- Delegierte Baseline auf Endorian. `docker build` und `bash scripts/test-image.sh` auf Linux-Containern grün (55 s und 134 s). Vier Terraform-Module unter Windows grün (10 Mock-Tests). `infra/installation` hatte bei `validate` einen Windows-Checksum-Fehler bei zwei Providern. Linux-Host-Toolchain und OpenTofu fehlten dort.
- `node apps/server/dist/index.js --role migrate` auf Wegwerf-DB grün (1,0 s). Der Start mit dem Schema Owner und danach ohne Recovery-Probe wurde wie dokumentiert abgelehnt. Mit separatem Runtime-Login, den Image-Test-Grants und `node scripts/test-recovery-probe.ts --role all` antworteten `/livez`, `/readyz` und die Console mit HTTP 200.
- Der bereits laufende Baseline-Build in einer früheren QA-Session verwendete laut Git-Archive-Header exakt denselben Commit. Dessen `pnpm test:db` war grün in 41:03 min: 691 bestanden und 17 durch die Suite bedingt übersprungen (61 Test-Files bestanden, 4 bedingt übersprungen). Die Fixed-Port-Suites wurden bis zu seinem Abschluss serialisiert. Der fokussierte Takeover-Test verwendet Fastify Injection und Mock ARM in einer separaten Wegwerf-DB.
- Linux-Mock-Matrizen: Terraform 1.15.7 und OpenTofu 1.13.10 jeweils mit AzureRM 4 und 5. Alle vier Data contract Tests sowie je 21 Infra-Mock-Tests, `fmt`, `init -backend=false` und `validate` grün. `wait.sh` und `scripts.sh` grün. `update.sh` siehe Beobachtungen.

## Reihenfolge

1. Translation engine und Preview.
2. Write order und Deployments.
3. Scoped Roles und Approval.
4. Audit Log.
5. Migrations, Grants, Recovery mode und Version history.
6. Drift und Terraform mode.
7. Import und Onboarding.
8. Parallele Change sets und Rebase.
9. API, Console und Runtime.
10. Kosmetik.

## Kandidaten und Fixes

- Runde 1, Translation engine. Vier reproduzierbare Dual-Stack-Fälle mit je 24 generierten Rules prüfen Priority-Band, Eindeutigkeit, stabile Rule-Identität nach Umsortierung und den First-match-Verdict in beiden Richtungen. `placement.unit.test.ts`: 47/47 grün. Kein bestätigter Fund in diesen Fällen.
- Runde 2, ARM Deployment, mittel. Beim Lease-Takeover lieferte der erste GET den alten Stand. Der Mock ARM schloss die Operation beim folgenden Poll ab. Der Worker benutzte vor dem Fix trotzdem den alten Stand und versuchte erneut PUT. Regressionstest `rechecks the NSG after an ARM operation completes during takeover`: rot, `GET → Poll → PUT` statt `GET → Poll → GET`. Der Fix prüft den Resource-Stand nach dem Poll erneut. Engine-Ausgabe, Migrations und API bleiben kompatibel. Status **Linux-Validierung offen**.
- Gezielt nach dem Fix sechs Deployment-Fälle grün in 28 s, darunter der neue Takeover-Fall, drei Fälle für ausstehende Bestätigung, HTTP 500 nach akzeptiertem PUT und Import-Takeover nach verlorenem ACK. Der Regressionstest prüft `confirmed` und genau einen Write Attempt.
- Runde 3, Audit Log. Der Built-in Verifier bestätigt die Chain einer früheren Migration nach acht parallelen REST-Mutations und nach abgebrochenen und nachfolgenden erfolgreichen Mutations. Beide erweiterten DB-Tests grün in 5 s. Kein bestätigter Verhaltensfehler.
- Runde 4, Approval und Schedule. Gleichbleibende Schedule-ID und UTC-Zeit nach der ersten Withdrawal geprüft. Nach der letzten Withdrawal folgt `submitted` ohne Schedule. Neuer Test und drei bestehende Schedule-Tests grün. Kein bestätigter Verhaltensfehler.
- Runde 5, Schema-Upgrades. PostgreSQL-17-Fixtures prüfen Additive Readiness, Instance-ID und Migration aus 029 und 030 mit vorhandenen Grants. Zusätzlich sechs Recovery-mode-Fälle grün. Zusammen mit den Schedule-Tests 13/13 in 25 s. Kein bestätigter Verhaltensfehler.

Drei aufeinanderfolgende Runden ohne bestätigten Verhaltensfehler. Die Suche endet hier, die vollständige Delivery-Validierung läuft weiter.

## Validierung der Änderungen

- Build, Lint, Format, Lizenzprüfung und 557/557 Unit-Tests im Linux-Runner grün. Die geänderten DB-Test-Files bestanden danach auch den fokussierten Lint- und Format-Check. Model-Browservergleich und lokaler Docker-Build grün.
- `CI=1 pnpm test:db` in PostgreSQL 17 auf eigener Datenbank grün in 40:58 min: 693 bestanden und dieselben 17 bedingt übersprungen (61 Test-Files bestanden, 4 bedingt übersprungen). Die fünf geänderten TypeScript-Files stimmen per SHA-256 mit dem Stand im Runner überein.
- `CI=1 pnpm test:e2e --workers=2` gegen eine neue leere Datenbank grün, 86/86 in 3:51 min. `bash scripts/test-image.sh` auf dem gebauten Image grün in 2:14 min, mit kombinierten und getrennten Runtime-Roles, PostgreSQL-Grants, Recovery-Probe, Readiness und zwei Workern.
- Die Terraform- und OpenTofu-Mock-Matrizen bestanden auf dem für den Commit vorgemerkten Code-Stand erneut. `update.sh` bleibt wie in der Baseline offen.

## Manuell prüfen

- #103 und #104 benötigen die dedizierte Test-Subscription aus `docs/runbooks/nightly-azure.md`. Offen bleiben ARM- und Azure Policy-Verhalten, Settle times über Regionen und Private Endpoints, Entra Step-up und die Data contract Matrix mit echtem Apply.

## Beobachtungen

- `infra/instance/modules/migration/tests/update.sh` nutzt `init` ohne `-backend=false` und `apply` für lokales `terraform_data`. Der Lauf bleibt entsprechend den Einschränkungen offen.
- Die Open points in `docs/design/translation-engine.md` führen die Felder und die Version des Data contract noch als offen auf. Der Abschnitt zum Data contract und `packages/contract` beschreiben Format 1.
- Die Zusammenfassung in `docs/design/architecture.md` nennt das frühere Preview-Ziel mit 50 geänderten Rules weiter. Der Ablaufabschnitt nennt bis zu 200 betroffene NSGs. Der bekannte Abstand zum Zeit-Ziel bleibt in #224 erfasst.
- `trail check` meldete die abgelaufene ARM-Lease im Test als Konflikt zur Recovery-Regel über Terraform Auto-merge Withdrawal. Der Regressionstest setzt die Lease einer Wegwerf-Fixture, um den Prozessabbruch zu modellieren.
- Eigene Untersuchungen zu Drift, Terraform mode, Import, parallelem Rebase, API-Randwerten und Console-Fehlerszenarien liegen außerhalb der fünf Runden. Die regulären Suites prüfen ihre vorhandenen Fixtures.

## Aufräumen offen

Keine Ressourcen aus der lokalen Wartungsrunde. Die vorbestehenden Container und die gesicherte frühere QA-Datei gehören zum früheren Lauf.
