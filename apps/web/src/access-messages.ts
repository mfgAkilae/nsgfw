export const accessMessages = {
  en: {
    stepUpTitle: "Confirm sign-in",
    stepUpReason:
      "This change requires a sign-in within the last 15 minutes. Sign in with the same account to continue.",
    stepUpWaiting: "Complete sign-in in the Microsoft window.",
    stepUpFailed:
      "Could not confirm this change. Check the current setting before trying again.",
    stepUpClaimFailed:
      "Microsoft did not confirm a fresh sign-in. Check sign-in status in Health.",
    stepUpHealth: "Health",
    stepUpExpired:
      "Your last sign-in was over 15 minutes ago. Confirm sign-in before changing Role assignments or the Approval level.",
    stepUpHealthy: "Microsoft supplied a valid sign-in time for this Session.",
    stepUpUnavailable:
      "This Session has no verified sign-in time. Role assignments and Approval changes require a fresh sign-in with the auth_time ID token claim.",
    accessView: "Access",
    accessScopes: "Scopes",
    accessAssignments: "Role assignments",
    accessSearch: "Find a Scope",
    accessUser: "User",
    accessGroup: "Group",
    accessServicePrincipal: "Service principal",
    accessID: "Entra object ID",
    accessLookup: "Search Entra by name",
    accessLookupFailed:
      "Directory search unavailable. Enter the Entra object ID.",
    accessRole: "Role",
    accessAdd: "Assign Role",
    accessRemove: "Remove",
    accessInherited: "Inherited",
    accessDirect: "Assigned here",
    accessEmpty: "No assignments",
    accessFailure:
      "Access could not be updated. Refresh to check your current Role.",
    accessReadOnly: "Read only",
    accessViewer: "Viewer",
    accessEditor: "Editor",
    accessApprover: "Approver",
    accessAdmin: "Admin",
    accessInstance: "Instance",
    accessEditorMissing: "Editor Role required in {scopes}",
    accessDirectoryAdmin: "InstanceAdmin is maintained in Entra",
  },
  de: {
    stepUpTitle: "Anmeldung bestätigen",
    stepUpReason:
      "Diese Änderung erfordert eine Anmeldung innerhalb der letzten 15 Minuten. Melden Sie sich mit demselben Konto an, um fortzufahren.",
    stepUpWaiting: "Schließen Sie die Anmeldung im Microsoft-Fenster ab.",
    stepUpFailed:
      "Die Änderung konnte nicht bestätigt werden. Prüfen Sie den aktuellen Wert vor einem neuen Versuch.",
    stepUpClaimFailed:
      "Microsoft hat keine aktuelle Anmeldung bestätigt. Prüfen Sie den Anmeldestatus unter Zustand.",
    stepUpHealth: "Zustand",
    stepUpExpired:
      "Ihre letzte Anmeldung liegt mehr als 15 Minuten zurück. Bestätigen Sie die Anmeldung, um Role Assignments oder das Approval Level zu ändern.",
    stepUpHealthy:
      "Microsoft hat einen gültigen Anmeldezeitpunkt für diese Session übermittelt.",
    stepUpUnavailable:
      "Für diese Session fehlt ein bestätigter Anmeldezeitpunkt. Role Assignments und Approval-Änderungen erfordern eine aktuelle Anmeldung mit dem ID Token Claim auth_time.",
    accessView: "Zugriff",
    accessScopes: "Scopes",
    accessAssignments: "Rollenzuweisungen",
    accessSearch: "Scope suchen",
    accessUser: "Benutzer",
    accessGroup: "Gruppe",
    accessServicePrincipal: "Dienstprinzipal",
    accessID: "Entra Object ID",
    accessLookup: "In Entra nach Namen suchen",
    accessLookupFailed:
      "Directory-Suche nicht verfügbar. Entra Object ID eingeben.",
    accessRole: "Rolle",
    accessAdd: "Rolle zuweisen",
    accessRemove: "Entfernen",
    accessInherited: "Geerbt",
    accessDirect: "Hier zugewiesen",
    accessEmpty: "Keine Zuweisungen",
    accessFailure:
      "Zugriff konnte nicht aktualisiert werden. Aktuelle Rolle durch Neuladen prüfen.",
    accessReadOnly: "Nur lesen",
    accessViewer: "Leser",
    accessEditor: "Bearbeiter",
    accessApprover: "Freigebender",
    accessAdmin: "Admin",
    accessInstance: "Instanz",
    accessEditorMissing: "Rolle Bearbeiter erforderlich in {scopes}",
    accessDirectoryAdmin: "InstanceAdmin wird in Entra verwaltet",
  },
} as const;
export const roleLabel = {
  viewer: "accessViewer",
  editor: "accessEditor",
  approver: "accessApprover",
  admin: "accessAdmin",
} as const;
