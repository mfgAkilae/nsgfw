---
title: Ausgestellte ARM-Permits an der Publication-Grenze berücksichtigen
author: MfgAkilae
date: 2026-11-30
branch: scratch/121-managed-asg-permit-drain
id: l-ae5ef403
scope: repo
status: active
src: agent
touches:
  - packages/db/src/migrations/managed-asg-execution-fence.ts
  - apps/server/test/deployment-managed-asg.db.test.ts
---

## Decided
Bei einer Membership-Publication darf ein aktiver ARM-Holder mit ausgestelltem Permit seinen Write abschließen. Bei Lease-Verlust begrenzt die letzte mögliche Permit-Ausgabe die Wartezeit. Danach prüft die Publication, ob noch ein Send läuft.

## Tried and ruled out
Ein exklusiver Recovery-Lock allein erfasst einen Holder erst beim Eintritt in den Dispatch-Callback. Der Versuch, eine volle Permit-Laufzeit innerhalb des Publication-Commits abzuwarten, traf im PG17-Test auf das produktive Statement-Timeout. Ein retriable Conflict gibt dem Worker seine Checkpoint-Locks sofort zurück.

## Watch out
Eine regionale Reservation kann lange auf Audit-Delivery warten. Ein Takeover kann sie bereits schließen, während der alte Transport noch arbeitet. Für die Prüfung sind Lease-Expiry bzw. Takeover sowie der laufende Recovery-Callback maßgeblich.

In the code: `packages/db/src/arm-deployments.ts`, `packages/db/src/write-budget.ts`, `packages/db/src/migrations/managed-asg-execution-fence.ts` und `apps/server/test/deployment-managed-asg.db.test.ts`.
