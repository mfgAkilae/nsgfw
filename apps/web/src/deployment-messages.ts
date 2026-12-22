export const deploymentMessages = {
  en: {
    depPreviousError: "Previous failure",
    depRetry: "Retry failed writes",
    depRetryWrite: "Retry this write",
    depRetryFailure:
      "Retry could not be queued. Check the latest write status.",
    depRetryQueued: "Retry queued",
    depPullRequest: "Pull request #{number}",
    depPullAutoMerge: "Waiting for GitHub branch protection",
    depPullAutoComplete: "Waiting for Azure DevOps branch policies",
    depPullRejectedByPolicy:
      "An Azure DevOps branch policy rejected the merge. Fix the policy or abandon the pull request.",
    depPullManualMerge: "Waiting for a manual merge",
    depPullAwaitAzure: "Merged. Waiting for Azure observation.",
    depPullObserved: "Applied and observed in Azure",
    depPullApplyTimeout: "Merged. Apply timeout expired.",
    depPullClosed: "Closed",
    depPullForeignMerge:
      "Merged with changes this step did not publish. Review the repository.",
    depPullRecoveryMerge:
      "Merged during Recovery mode. The apply shows as Drift.",
    deployments: "Deployments",
    depHistory: "Deployment history",
    driftTab: "Drift",
    driftSchedule:
      "Drift checks run per Environment every five minutes by default. A full reconcile runs daily.",
    driftUnavailable:
      "Azure observations for {environment} are incomplete. Findings may be out of date.",
    driftFailure: "Drift data could not be loaded.",
    driftOverwrite: "Overwrite",
    driftRecoveryConfirm:
      "Authorize one Recovery Overwrite as InstanceAdmin for {resource}?",
    driftFlowLimited:
      "Flow comparison unavailable with the current scoped evidence.",
    driftFlowSame: "Subnet NSG traffic is unchanged.",
    driftFlowExamples: "Representative flows at the subnet NSG",
    driftFlowOpen: "Opens",
    driftFlowClose: "Closes",
    driftOverwriteConfirm:
      "Restore the Deployed state of {resource}? Review the Azure values and the values that will replace them.",
    driftQueued: "Overwrite queued",
    driftAdopt: "Prepare Adopt Change set",
    driftOverwriteFailure:
      "Overwrite could not be queued. Refresh the finding and check the Deployment status.",
    driftOverwriteVnetNsgBusy:
      "Membership Overwrite is locked: NSG Drift, unfinished writes or another membership Overwrite are open in this VNet. Resolve or wait for them, then refresh the finding.",
    driftOverwriteVnetMemberBusy:
      "NSG Overwrite is locked: membership Drift or unfinished membership writes are open in this VNet. Overwrite the membership first or wait for the writes, then refresh the finding.",
    driftOverwriteWorkerUpgrade:
      "Membership Overwrite waits for the upgrade: an older worker still holds this Environment. Try again once every worker runs the current release.",
    driftOverwriteAsgPair:
      "An External ASG object references a Managed ASG this Overwrite writes. The Overwrite pauses until one of the Objects changes; Health lists the pair.",
    driftOverwriteMembers:
      "The Overwrite restores the membership of every network interface with membership Drift in this VNet:",
    driftIpv6Leave:
      "Azure may apply the leave of a Managed ASG from an IPv6 IP configuration late.",
    driftNicDeleted:
      "The network interface is deleted in Azure. The newest Version still holds it in an ASG object; the adoption of member changes removes it there.",
    driftScaleSet:
      "This network interface belongs to a VM scale set or an AKS node pool. nsgfw never writes it, so it has no Overwrite. The owner removes the ASG in the scale set model or the node pool.",
    driftAsgHandover:
      "Someone else marked this ASG before nsgfw marked it after the adoption in place. An Overwrite would remove that marker, so only a Handover takes the ASG over.",
    driftAdoptFailure:
      "Could not prepare this change. Check the current Drift, your open Change set and the Rule placement.",
    driftEmpty: "No confirmed Drift in this view.",
    driftDetected: "Detected",
    driftConfirmed: "Confirmed by GET",
    driftPoll: "Poll",
    driftReconcile: "Full reconcile",
    driftField: "Field",
    driftDeployed: "Deployed state",
    driftContractTitle: "Data contract files",
    driftContractWritten: "nsgfw wrote revision {revision} · {time}",
    driftContractObserved: "Last seen in Azure {time}",
    driftContractChecked: "Base branch checked {time}",
    driftContractUnavailable:
      "The repository could not be read completely. Findings may be out of date.",
    driftContractResources: "Drift in this root module",
    driftHandEdit: "Hand edit in commit {commit} by {author}, {time}",
    driftHandEditMissing:
      "The Data contract file is missing on the base branch.",
    driftHandEditUnknown: "Hand edit found. Its commit is unknown.",
    driftTerraformOverwrite: "Overwrite through a pull request",
    driftTerraformRoot: "Overwrite the root module {path}",
    driftTerraformDialogTitle: "Overwrite {path}",
    driftTerraformDialogBody:
      "nsgfw opens one pull request that writes the Deployed state of this root module with a new revision value.",
    driftTerraformDialogRestores:
      "The pull request restores the hand-edited Data contract file.",
    driftTerraformDialogList:
      "The apply reverts every Drift in this root module:",
    driftTerraformZones: "Affected Zones: {zones}",
    driftTerraformDialogRules:
      "It needs no Approval. It needs the editor Role in every affected Zone and goes into the audit log.",
    driftTerraformConfirm: "Open pull request",
    driftOverwriteQueued: "Overwrite queued",
    driftOverwritePublishing: "Pull request is being prepared",
    driftOverwriteOpen: "Pull request #{number} is open",
    driftOverwriteMerged: "Pull request #{number} merged. Waiting for Azure.",
    driftOverwriteObserved:
      "Pull request #{number} applied and observed in Azure",
    driftOverwriteApplyTimeout:
      "Pull request #{number} merged. Apply timeout expired.",
    driftOverwriteClosed: "Pull request closed",
    driftOverwriteFailed: "Overwrite not opened",
    depEnvironments: "Status by Environment",
    depAll: "All Environments",
    depNoJob: "No Deployment",
    depEmpty: "No Deployments in this view.",
    depFailure: "Deployment data could not be loaded.",
    depLoading: "Loading Deployments…",
    depVersion: "Version {version}",
    depWrites: "Writes",
    depProgress: "{done} of {total} confirmed",
    depPlan: "Write plan",
    depNoWrites: "No writes recorded.",
    depAfter: "After {resource} · {state}",
    depUnseen: "Prerequisite outside this view",
    depWait: "Settle time: {seconds} s",
    depWaitingWrite: "Waiting write: {resource}",
    depHeldHandover: "held until the Handover of this Environment is confirmed",
    depHeldWrite:
      "held while a write to this resource is in flight or its outcome uncertain",
    depHeldDrift: "held by Drift on this resource",
    depHeldTarget:
      "held until this resource is confirmed with the content the boundary waits for",
    depWaitingFor: "Waiting for {resource}",
    depReadbackWait: "Waiting for confirmed readback",
    depTargetMoved:
      "confirmed by the other Environment with another target than planned here; the Deployment plans again",
    depPrivateSettle: "Private endpoint Settle time",
    depEarliest: "Earliest send {time}",
    depIndependent: "No prerequisite",
    depDependencies: "Prerequisites",
    depState: "State",
    depAttempts: "Attempts",
    depQueued: "Queued",
    depRunning: "Deploying",
    depReplanned: "Write order updated for V{version}",
    depMemberSteps:
      "A member step fails in some combination of its ASG membership changes. Split the Change set into two Commits.",
    depMemberLimit:
      "A member step has more than 4,096 combinations for one pair of endpoints. Split the Change set into two Commits.",
    depMemberStep: "Member step {step}",
    depWaiting: "Waiting for another Environment",
    depFailed: "Failed",
    depDeployed: "Deployed",
    depSuperseded: "Superseded",
    depSkipped: "Skipped",
    depPending: "Pending",
    depInflight: "Writing",
    depUncertain: "Outcome uncertain",
    depConfirmed: "Confirmed",
    depCreateNsg: "Create NSG",
    depUpdateNsg: "Update NSG",
    depDeleteNsg: "Delete NSG",
    depAssociate: "Associate subnet",
    depCreateAsg: "Create Managed ASG",
    depDeleteAsg: "Delete Managed ASG",
    depUpdateNic: "Update ASG membership",
    depMemberBarrier: "Member-step boundary",
    depUnknownWrite: "Resource write",
    depBack: "All Deployments",
    depOpen: "Open Deployment",
    depStatusFailed: "A Deployment failed",
    depStatusActive: "A Deployment is in progress",
    commitTerraformSteps:
      "{environment}: each step of the write order is a pull request.",
    commitTerraformRestore:
      "The next pull request restores the hand-edited Data contract file {path}.",
    commitTerraformOverwrite:
      "{count, plural, one {The apply overwrites the Drift on # resource in the root module of {path}.} other {The apply overwrites the Drift on # resources in the root module of {path}.}}",
    commitTerraformConfirm: "I confirm this for {path} in {environment}.",
    commitTerraformOutside:
      "{environment}: a touched root module has hand edits or Drift that reach Zones outside yours. The next pull request restores its Data contract file, and the apply overwrites its Drift.",
    commitTerraformConfirmOutside:
      "I confirm this for the root module {root} in {environment}.",
    commitTerraformForbidden:
      "The apply overwrites Drift in Zones where you are not an editor. An editor of the Zones with this Drift must confirm it in their Commit, or overwrite it first.",
    commitTerraformUnavailable:
      "The touched Terraform root modules could not be checked.",
    commitTerraformChanged:
      "The hand edits or Drift in a touched Terraform root module changed. Review them and confirm again.",
    scheduleTerraform:
      "The hand edits or Drift in {roots} changed after the confirmation. Commit again and confirm them.",
    scheduleTerraformForbidden:
      "The apply overwrites Drift in {roots} in Zones where you are no longer an editor. An editor of those Zones must confirm it or overwrite it first.",
    envContractFile: "File",
    envContractRevision: "Revision",
    envContractWritten: "Last write by nsgfw",
    envContractObserved: "Last seen in Azure",
    envContractHandEdit: "Hand edit",
    envContractNone: "No Data contract file compared yet.",
    envContractLoading: "Loading Data contract files…",
    envContractFailure: "Data contract files could not be loaded.",
    depTerraformOverwrite: "Terraform Overwrite",
    recoveryConfirm: "Confirm",
    recoveryConfirmHint:
      "Terraform has no single-resource Overwrite. Confirm records that the difference was seen and is wanted; it stays Drift. Recovery mode opens no pull requests. After the mode, the Commit dialog asks again before a pull request overwrites it.",
    recoveryConfirmed: "Confirmed",
    recoveryTerraformOpen:
      "{environment}: no pull requests while Recovery mode lasts. {count, plural, one {# difference is} other {# differences are}} neither adopted nor confirmed.",
  },
  de: {
    depPreviousError: "Vorheriger Fehler",
    depRetry: "Fehlgeschlagene Writes wiederholen",
    depRetryWrite: "Diesen Write wiederholen",
    depRetryFailure:
      "Retry konnte nicht gestartet werden. Aktuellen Write-Status prüfen.",
    depRetryQueued: "Retry vorgemerkt",
    depPullRequest: "Pull Request #{number}",
    depPullAutoMerge: "Wartet auf GitHub Branch Protection",
    depPullAutoComplete: "Wartet auf Azure DevOps Branch Policies",
    depPullRejectedByPolicy:
      "Eine Azure DevOps Branch Policy hat den Merge abgelehnt. Passe die Policy an oder verwirf den Pull Request.",
    depPullManualMerge: "Wartet auf einen manuellen Merge",
    depPullAwaitAzure: "Gemergt. Wartet auf die Azure-Beobachtung.",
    depPullObserved: "In Azure angewendet und beobachtet",
    depPullApplyTimeout: "Gemergt. Apply Timeout abgelaufen.",
    depPullClosed: "Geschlossen",
    depPullForeignMerge:
      "Mit Änderungen gemergt, die dieser Step nicht veröffentlicht hat. Prüfe das Repository.",
    depPullRecoveryMerge:
      "Im Recovery-Modus gemergt. Der Apply erscheint als Drift.",
    deployments: "Deployments",
    depHistory: "Deployment-Verlauf",
    driftTab: "Drift",
    driftSchedule:
      "Drift wird standardmäßig alle fünf Minuten pro Environment geprüft. Ein vollständiger Abgleich läuft täglich.",
    driftUnavailable:
      "Die Azure-Beobachtungen für {environment} sind unvollständig. Befunde können veraltet sein.",
    driftFailure: "Drift-Daten konnten nicht geladen werden.",
    driftOverwrite: "Overwrite",
    driftRecoveryConfirm:
      "Als InstanceAdmin einen einzelnen Recovery Overwrite für {resource} autorisieren?",
    driftFlowLimited:
      "Die verfügbaren Beobachtungen reichen für den Flow-Vergleich in diesem Scope nicht aus.",
    driftFlowSame: "Der Verkehr am Subnetz-NSG bleibt unverändert.",
    driftFlowExamples: "Beispielflows am Subnetz-NSG",
    driftFlowOpen: "Öffnet",
    driftFlowClose: "Schließt",
    driftOverwriteConfirm:
      "Deployed State von {resource} wiederherstellen? Prüfe die Azure-Werte und die Werte, die sie ersetzen.",
    driftQueued: "Overwrite in der Queue",
    driftAdopt: "Adopt Change set vorbereiten",
    driftOverwriteFailure:
      "Overwrite konnte nicht gestartet werden. Aktualisiere den Drift und prüfe den Deployment-Status.",
    driftOverwriteVnetNsgBusy:
      "Membership-Overwrite gesperrt: In dieser VNet sind NSG-Drift, offene Writes oder ein anderer Membership-Overwrite offen. Löse sie auf oder warte auf sie und aktualisiere dann den Drift.",
    driftOverwriteVnetMemberBusy:
      "NSG-Overwrite gesperrt: In dieser VNet sind Membership-Drift oder offene Membership-Writes offen. Überschreibe zuerst die Membership oder warte auf die Writes und aktualisiere dann den Drift.",
    driftOverwriteWorkerUpgrade:
      "Membership-Overwrite wartet auf das Upgrade: Ein älterer Worker hält dieses Environment noch. Versuche es erneut, sobald alle Worker das aktuelle Release ausführen.",
    driftOverwriteAsgPair:
      "Ein External-ASG-Object referenziert eine Managed ASG, die dieser Overwrite schreibt. Der Overwrite pausiert, bis sich eines der Objects ändert; Health listet das Paar.",
    driftOverwriteMembers:
      "Der Overwrite stellt die Membership aller Network Interfaces mit Membership-Drift in dieser VNet wieder her:",
    driftIpv6Leave:
      "Azure wendet das Entfernen einer Managed ASG aus einer IPv6 IP Configuration womöglich verzögert an.",
    driftNicDeleted:
      "Das Network Interface ist in Azure gelöscht. Die neueste Version hält es noch in einem ASG-Objekt; das Adopt der Member-Änderungen entfernt es dort.",
    driftScaleSet:
      "Dieses Network Interface gehört zu einem VM Scale Set oder einem AKS Node Pool. nsgfw schreibt es nie, darum gibt es kein Overwrite. Der Owner entfernt die ASG im Modell des Scale Set oder im Node Pool.",
    driftAsgHandover:
      "Jemand anderes hat diese ASG markiert, bevor nsgfw sie nach dem Adopt in place markiert hat. Ein Overwrite würde diesen Marker entfernen; nur ein Handover übernimmt die ASG.",
    driftAdoptFailure:
      "Change set konnte nicht vorbereitet werden. Prüfe den aktuellen Drift, dein offenes Change set und das Rule Placement.",
    driftEmpty: "Kein bestätigter Drift in dieser Ansicht.",
    driftDetected: "Erkannt",
    driftConfirmed: "Per GET bestätigt",
    driftPoll: "Poll",
    driftReconcile: "Vollständiger Abgleich",
    driftField: "Feld",
    driftDeployed: "Ausgerollter Zustand",
    driftContractTitle: "Datenvertrag-Dateien",
    driftContractWritten: "nsgfw schrieb Revision {revision} · {time}",
    driftContractObserved: "Zuletzt in Azure gesehen {time}",
    driftContractChecked: "Base Branch geprüft {time}",
    driftContractUnavailable:
      "Das Repository konnte nicht vollständig gelesen werden. Befunde können veraltet sein.",
    driftContractResources: "Drift in diesem Root-Modul",
    driftHandEdit: "Handänderung in Commit {commit} von {author}, {time}",
    driftHandEditMissing: "Die Datenvertrag-Datei fehlt im Base Branch.",
    driftHandEditUnknown: "Handänderung gefunden. Ihr Commit ist unbekannt.",
    driftTerraformOverwrite: "Overwrite per Pull Request",
    driftTerraformRoot: "Root-Modul {path} überschreiben",
    driftTerraformDialogTitle: "Overwrite {path}",
    driftTerraformDialogBody:
      "nsgfw öffnet einen Pull Request, der den Deployed State dieses Root-Moduls mit einem neuen Revision-Wert schreibt.",
    driftTerraformDialogRestores:
      "Der Pull Request stellt die von Hand geänderte Datenvertrag-Datei wieder her.",
    driftTerraformDialogList:
      "Der Apply setzt jeden Drift in diesem Root-Modul zurück:",
    driftTerraformZones: "Betroffene Zonen: {zones}",
    driftTerraformDialogRules:
      "Keine Freigabe nötig. Erforderlich ist die Editor-Role in jeder betroffenen Zone; der Overwrite kommt ins Audit-Log.",
    driftTerraformConfirm: "Pull Request öffnen",
    driftOverwriteQueued: "Overwrite in der Queue",
    driftOverwritePublishing: "Pull Request wird vorbereitet",
    driftOverwriteOpen: "Pull Request #{number} ist offen",
    driftOverwriteMerged: "Pull Request #{number} gemergt. Wartet auf Azure.",
    driftOverwriteObserved:
      "Pull Request #{number} angewendet und in Azure beobachtet",
    driftOverwriteApplyTimeout:
      "Pull Request #{number} gemergt. Apply Timeout abgelaufen.",
    driftOverwriteClosed: "Pull Request geschlossen",
    driftOverwriteFailed: "Overwrite nicht geöffnet",
    depEnvironments: "Status pro Environment",
    depAll: "Alle Environments",
    depNoJob: "Kein Deployment",
    depEmpty: "Keine Deployments in dieser Ansicht.",
    depFailure: "Deployment-Daten konnten nicht geladen werden.",
    depLoading: "Deployments werden geladen…",
    depVersion: "Version {version}",
    depWrites: "Schreibvorgänge",
    depProgress: "{done} von {total} bestätigt",
    depPlan: "Schreibplan",
    depNoWrites: "Keine Schreibvorgänge aufgezeichnet.",
    depAfter: "Nach {resource} · {state}",
    depUnseen: "Vorausgesetzter Schreibvorgang außerhalb dieser Ansicht",
    depWait: "Wartezeit: {seconds} s",
    depWaitingWrite: "Wartender Schreibvorgang: {resource}",
    depHeldHandover:
      "gehalten, bis der Handover dieses Environments bestätigt ist",
    depHeldWrite:
      "gehalten, solange ein Schreibvorgang auf diese Ressource läuft oder sein Ergebnis ungewiss ist",
    depHeldDrift: "gehalten durch Drift an dieser Ressource",
    depHeldTarget:
      "gehalten, bis diese Ressource mit dem Inhalt bestätigt ist, auf den die Grenze wartet",
    depWaitingFor: "Wartet auf {resource}",
    depReadbackWait: "Wartet auf bestätigten Readback",
    depTargetMoved:
      "vom anderen Environment mit einem anderen Target bestätigt als hier geplant; das Deployment plant neu",
    depPrivateSettle: "Settle time für Private Endpoint",
    depEarliest: "Frühester Send-Zeitpunkt {time}",
    depIndependent: "Keine Voraussetzung",
    depDependencies: "Voraussetzungen",
    depState: "Status",
    depAttempts: "Versuche",
    depQueued: "Eingereiht",
    depRunning: "In Ausführung",
    depReplanned: "Schreibreihenfolge für V{version} aktualisiert",
    depMemberSteps:
      "Ein Member Step scheitert in einer Kombination seiner ASG-Membership-Änderungen. Teile das Change set auf zwei Commits auf.",
    depMemberLimit:
      "Ein Member Step hat mehr als 4.096 Kombinationen für ein Endpoint-Paar. Teile das Change set auf zwei Commits auf.",
    depMemberStep: "Member Step {step}",
    depWaiting: "Wartet auf eine andere Umgebung",
    depFailed: "Fehlgeschlagen",
    depDeployed: "Ausgerollt",
    depSuperseded: "Abgelöst",
    depSkipped: "Übersprungen",
    depPending: "Ausstehend",
    depInflight: "Wird geschrieben",
    depUncertain: "Ergebnis ungewiss",
    depConfirmed: "Bestätigt",
    depCreateNsg: "NSG erstellen",
    depUpdateNsg: "NSG aktualisieren",
    depDeleteNsg: "NSG löschen",
    depAssociate: "Subnetz zuordnen",
    depCreateAsg: "Managed ASG erstellen",
    depDeleteAsg: "Managed ASG löschen",
    depUpdateNic: "ASG Membership aktualisieren",
    depMemberBarrier: "Member-Step-Grenze",
    depUnknownWrite: "Ressourcen-Schreibvorgang",
    depBack: "Alle Deployments",
    depOpen: "Deployment öffnen",
    depStatusFailed: "Ein Deployment ist fehlgeschlagen",
    depStatusActive: "Ein Deployment läuft",
    commitTerraformSteps:
      "{environment}: Jeder Schritt der Schreibreihenfolge ist ein Pull Request.",
    commitTerraformRestore:
      "Der nächste Pull Request stellt die von Hand geänderte Datenvertrag-Datei {path} wieder her.",
    commitTerraformOverwrite:
      "{count, plural, one {Das Apply überschreibt die Drift an # Ressource im Root-Modul von {path}.} other {Das Apply überschreibt die Drift an # Ressourcen im Root-Modul von {path}.}}",
    commitTerraformConfirm: "Ich bestätige das für {path} in {environment}.",
    commitTerraformOutside:
      "{environment}: Ein berührtes Root-Modul hat Handänderungen oder Drift, die Zonen außerhalb Ihrer erreichen. Der nächste Pull Request stellt seine Datenvertrag-Datei wieder her, und das Apply überschreibt seine Drift.",
    commitTerraformConfirmOutside:
      "Ich bestätige das für das Root-Modul {root} in {environment}.",
    commitTerraformForbidden:
      "Das Apply überschreibt Drift in Zonen, in denen Sie nicht Editor sind. Ein Editor der Zonen mit dieser Drift muss sie in seinem Commit bestätigen oder vorher überschreiben.",
    commitTerraformUnavailable:
      "Die berührten Terraform-Root-Module konnten nicht geprüft werden.",
    commitTerraformChanged:
      "Handänderungen oder Drift in einem berührten Terraform-Root-Modul haben sich geändert. Bitte erneut prüfen und bestätigen.",
    scheduleTerraform:
      "Handänderungen oder Drift in {roots} haben sich nach der Bestätigung geändert. Bitte erneut committen und bestätigen.",
    scheduleTerraformForbidden:
      "Das Apply überschreibt Drift in {roots} in Zonen, in denen Sie nicht mehr Editor sind. Ein Editor dieser Zonen muss sie bestätigen oder vorher überschreiben.",
    envContractFile: "Datei",
    envContractRevision: "Revision",
    envContractWritten: "Zuletzt von nsgfw geschrieben",
    envContractObserved: "Zuletzt in Azure gesehen",
    envContractHandEdit: "Handänderung",
    envContractNone: "Noch keine Datenvertrag-Datei verglichen.",
    envContractLoading: "Datenvertrag-Dateien werden geladen…",
    envContractFailure:
      "Die Datenvertrag-Dateien konnten nicht geladen werden.",
    depTerraformOverwrite: "Terraform-Überschreiben",
    recoveryConfirm: "Bestätigen",
    recoveryConfirmHint:
      "Terraform kennt kein Überschreiben einzelner Ressourcen. Bestätigen hält fest, dass die Abweichung gesehen wurde und gewollt ist; sie bleibt Drift. Im Recovery-Modus gibt es keine Pull Requests. Nach dem Modus fragt der Commit-Dialog erneut, bevor ein Pull Request sie überschreibt.",
    recoveryConfirmed: "Bestätigt",
    recoveryTerraformOpen:
      "{environment}: keine Pull Requests, solange der Recovery-Modus dauert. {count, plural, one {# Abweichung ist} other {# Abweichungen sind}} weder übernommen noch bestätigt.",
  },
};
