export const versionMessages = {
  en: {
    schedulePrecheck: "Stage 1 pre-check failed.",
    scheduleRole: "The committer no longer has the required Role.",
    seenPreview: "Approved Preview",
    freshPreview: "Current Preview",
    legacyPreviewOnly:
      "Only the recorded Preview changes can be compared for this earlier approval.",
    scheduleCommit: "Schedule Commit",
    scheduleTime: "Commit time (UTC)",
    saveSchedule: "Save schedule",
    scheduledAt: "Scheduled Commit · {at}",
    moveSchedule: "Move schedule",
    cancelSchedule: "Cancel schedule",
    scheduleFailed: "Scheduled Commit failed",
    noScheduleFailures: "No scheduled Commit failures.",

    emergencyReviewChanged:
      "The findings or required Approvals changed. Review the current Policy check.",
    rejectedReview: "Rejected",
    emergencyCommit: "Emergency Commit",
    emergencyReason: "Emergency reason",
    waiveFinding: "Waive this finding",
    waiverReason: "Waiver reason",
    waiversInForce: "Pre-check waivers in force",
    waiversNoLongerApply: "Pre-check waivers that no longer apply",
    approveAfterwards: "Approve afterwards",
    emergencyUnavailable:
      "Emergency Commit requires Admin in every Scope missing Approval and a current Policy check.",
    historyHandover:
      "The subnet is associated with a different NSG. A Handover is required.",
    historyRemoveGateway:
      "Remove Zone {name}. Subnet {subnet} keeps its Retired NSG. Inbound falls to deny-all after Platform exceptions. Outbound stays open for Application Gateway v2.",
    historyMissingSubnet:
      "The latest Version has no inventory for this subnet. Check the subnet before onboarding the Zone.",
    historyActions: "Actions",
    historyRestore: "Restore to V{version}",
    historyRevert: "Revert Commit V{version}",
    historyBase:
      "The Change set starts at V{version} and uses its Azure inventory.",
    historyRemove: "Remove Zone {name}. Subnet {subnet} falls to deny-all.",
    historyOnboard:
      "Onboard Zone {name} again. Its former Role assignments and Approval level are gone. A Handover is required if other IaC manages its NSG.",
    historyCreate: "Create Change set",
    historyRestoreFolder:
      "Restore Folder with {count, plural, one {# Rule} other {# Rules}}",
    historyLeaveFolder: "Leave Folder removed",
    historyActive:
      "Commit or discard your current Change set before starting this one.",
    historyConflict:
      "A later Commit changed the same entity. Review the conflicting edits before reverting.",
    historyHidden:
      "This would change Rules, Objects, Zones, Folders or settings outside your Scopes. An editor who can read all of them can prepare this Change set.",
    historyEmpty: "There are no changes to apply.",
    versions: "Versions",
    commitAction: "Commit",
    commitDialog: "Commit Change set",
    commitDescription: "Description",
    commitTicket: "Ticket reference (optional)",
    publishVersion: "Create Version",
    publishingVersion: "Creating Version…",
    commitBusy: "Another Commit is running. Try again shortly.",
    commitStale:
      "The Change set or Preview changed. Reload and review it before committing.",
    commitRebase:
      "A newer Version exists. Your Change set is preserved and needs a Rebase.",
    commitApproval: "This Change set requires Approval.",
    commitWaiversChanged:
      "A Pre-check waiver was granted or withdrawn during the pre-check. Commit again.",
    versionFailure: "Could not load or save the Version data.",
    versionCompare: "Compare Versions",
    versionFrom: "From Version",
    versionTo: "To Version",
    versionActor: "Committed by",
    versionTime: "Time",
    versionReason: "Description",
    versionGenesis: "Initial state",
    versionLegacy: "Earlier Version",
    versionSame: "These Versions have the same stored values.",
    versionBefore: "Before",
    versionAfter: "After",
    versionPolicy: "Instance Approval level",
    versionPolicySaved: "Approval level saved.",
    versionPolicyApply: "Save Approval level",
    versionNone: "None",
    versionApprover: "Approver",
    versionFourEyes: "Four-eyes",
    versionEngine: "Engine",
    versionExport: "Export",
    downloadVersion: "Export V{version} as JSON",
    versionCompareLoading: "Loading comparison…",
  },
  de: {
    schedulePrecheck: "Stage 1 Pre-check fehlgeschlagen.",
    scheduleRole: "Dem Committer fehlt die erforderliche Role.",
    seenPreview: "Genehmigte Preview",
    freshPreview: "Aktuelle Preview",
    legacyPreviewOnly:
      "Für diese frühere Freigabe lassen sich nur die aufgezeichneten Preview-Änderungen vergleichen.",
    scheduleCommit: "Commit planen",
    scheduleTime: "Commit-Zeitpunkt (UTC)",
    saveSchedule: "Zeitplan speichern",
    scheduledAt: "Geplanter Commit · {at}",
    moveSchedule: "Zeitpunkt ändern",
    cancelSchedule: "Zeitplan aufheben",
    scheduleFailed: "Geplanter Commit fehlgeschlagen",
    noScheduleFailures: "Keine fehlgeschlagenen geplanten Commits.",

    emergencyReviewChanged:
      "Die Findings oder erforderlichen Approvals haben sich geändert. Prüfe den aktuellen Policy-Check.",
    rejectedReview: "Abgelehnt",
    emergencyCommit: "Emergency Commit",
    emergencyReason: "Begründung für den Emergency Commit",
    waiveFinding: "Waiver für dieses Finding erteilen",
    waiverReason: "Begründung für den Waiver",
    waiversInForce: "Gültige Pre-Check Waivers",
    waiversNoLongerApply: "Pre-Check Waivers, die nicht mehr gelten",
    approveAfterwards: "Nachträglich freigeben",
    emergencyUnavailable:
      "Der Emergency Commit erfordert Admin in jedem Scope mit fehlender Approval und einen aktuellen Policy-Check.",
    historyHandover:
      "Das Subnet ist mit einer anderen NSG verbunden. Ein Handover ist erforderlich.",
    historyRemoveGateway:
      "Zone {name} entfernen. Subnet {subnet} behält das Retired NSG. Inbound gilt nach den Platform Exceptions Deny-all. Outbound bleibt für Application Gateway v2 offen.",
    historyMissingSubnet:
      "Der aktuellen Version fehlen Inventory-Daten für dieses Subnet. Bitte das Subnet vor dem Onboarding prüfen.",
    historyActions: "Aktionen",
    historyRestore: "Restore auf V{version}",
    historyRevert: "Revert für Commit V{version}",
    historyBase:
      "Das Change set basiert auf V{version} und verwendet deren Azure Inventory.",
    historyRemove:
      "Zone {name} entfernen. Für Subnet {subnet} gilt dann Deny-all.",
    historyOnboard:
      "Zone {name} erneut onboarden. Frühere Role Assignments und das Approval Level sind entfallen. Wenn andere IaC das NSG verwaltet, ist ein Handover erforderlich.",
    historyCreate: "Change set erstellen",
    historyRestoreFolder:
      "Folder mit {count, plural, one {# Rule} other {# Rules}} wiederherstellen",
    historyLeaveFolder: "Folder entfernt lassen",
    historyActive:
      "Bitte das aktuelle Change set vor dem Start committen oder verwerfen.",
    historyConflict:
      "Ein späterer Commit hat denselben Eintrag geändert. Bitte die Änderungen vor dem Revert prüfen.",
    historyHidden:
      "Das würde Rules, Objects, Zones, Folder oder Einstellungen außerhalb deiner Scopes ändern. Ein Editor, der sie alle lesen darf, kann dieses Change set erstellen.",
    historyEmpty: "Es liegen keine Änderungen vor.",
    versions: "Versions",
    commitAction: "Commit",
    commitDialog: "Change set committen",
    commitDescription: "Beschreibung",
    commitTicket: "Ticket-Referenz (optional)",
    publishVersion: "Version erstellen",
    publishingVersion: "Version wird erstellt…",
    commitBusy: "Ein anderer Commit läuft. Bitte in Kürze erneut versuchen.",
    commitStale:
      "Change set oder Preview haben sich geändert. Bitte neu laden und vor dem Commit prüfen.",
    commitRebase:
      "Eine neuere Version liegt vor. Das Change set bleibt erhalten und braucht einen Rebase.",
    commitApproval: "Dieses Change set braucht ein Approval.",
    commitWaiversChanged:
      "Während des Pre-Checks wurde ein Pre-Check Waiver erteilt oder zurückgezogen. Bitte erneut committen.",
    versionFailure:
      "Die Version-Daten konnten nicht geladen oder gespeichert werden.",
    versionCompare: "Versions vergleichen",
    versionFrom: "Von Version",
    versionTo: "Bis Version",
    versionActor: "Commit von",
    versionTime: "Zeitpunkt",
    versionReason: "Beschreibung",
    versionGenesis: "Anfangsstand",
    versionLegacy: "Frühere Version",
    versionSame: "Beide Versions enthalten dieselben gespeicherten Werte.",
    versionBefore: "Vorher",
    versionAfter: "Nachher",
    versionPolicy: "Approval Level der Instance",
    versionPolicySaved: "Approval Level gespeichert.",
    versionPolicyApply: "Approval Level speichern",
    versionNone: "None",
    versionApprover: "Approver",
    versionFourEyes: "Four-eyes",
    versionEngine: "Engine",
    versionExport: "Export",
    downloadVersion: "V{version} als JSON exportieren",
    versionCompareLoading: "Vergleich wird geladen…",
  },
};
