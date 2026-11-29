export const versionMessages = {
  en: {
    emergencyReviewChanged:
      "The findings or required Approvals changed. Review the current Policy check.",
    rejectedReview: "Rejected",
    emergencyCommit: "Emergency Commit",
    emergencyReason: "Emergency reason",
    waiveFinding: "Waive this finding",
    waiverReason: "Waiver reason",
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
    historyActive:
      "Commit or discard your current Change set before starting this one.",
    historyConflict:
      "A later Commit changed the same entity. Review the conflicting edits before reverting.",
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
    emergencyReviewChanged:
      "Die Findings oder erforderlichen Approvals haben sich geändert. Prüfe den aktuellen Policy-Check.",
    rejectedReview: "Abgelehnt",
    emergencyCommit: "Emergency Commit",
    emergencyReason: "Begründung für den Emergency Commit",
    waiveFinding: "Waiver für dieses Finding erteilen",
    waiverReason: "Begründung für den Waiver",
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
    historyActive:
      "Bitte das aktuelle Change set vor dem Start committen oder verwerfen.",
    historyConflict:
      "Ein späterer Commit hat denselben Eintrag geändert. Bitte die Änderungen vor dem Revert prüfen.",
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
