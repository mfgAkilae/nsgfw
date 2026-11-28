export const zoneMessages = {
  en: {
    formerZoneAssignments:
      "The new Zone starts without its former Role assignments and Approval level.",
    retired: "Retired NSG",
    removeZone: "Remove Zone",
    stageRemoval: "Add removal to Change set",
    removeFromAll: "Remove from all Rules and add removal to Change set",
    removalReferences: "Rules and Address groups using this Zone",
    removesRule: "Delete Rule (empty source or destination)",
    retirementEffect:
      "At Commit the subnet keeps its NSG with only Platform exceptions and Deny-all rules.",
    removalUnavailable:
      "Removal is unavailable for this Change set. Review the current draft.",
    zoneSettingsTab: "Settings",
    spaceTitle: "Internal address space",
    extraTitle: "Extra prefixes",
    settingsStaged: "In your Change set",
    settingsCommitted: "committed",
    settingsFlowCountsUnavailable:
      "Flow counts for the last 30 days are unavailable.",
    settingsSave: "Save to Change set",
    settingsReload: "Reload settings",
    settingsLoadError: "Could not load these settings.",
    settingsStale:
      "The Change set has changed. Reload the current values before saving.",
    settingsConflict:
      "Resolve the Rebase conflict in the Change set before saving.",
    settingsOwnSubnet: "An Extra prefix is already inside this Zone’s subnet.",
    settingsInvalidValue:
      "Enter valid network prefixes with a CIDR length and no host bits.",
    spaceEffect:
      "This instance-wide list applies to the egress allow of every destination-enforced Zone.",
    strictEffect: "The source Zone must explicitly allow outbound traffic.",
    destinationEffect:
      "Outbound traffic to the Internal address space is allowed unless a Rule denies it. The destination enforces inbound traffic.",
    opensEgress:
      "Opening this Zone’s egress is subject to its Approval policy.",
    inboundFromVirtualNetwork: "Inbound from VirtualNetwork",
    outboundToVirtualNetwork: "Outbound to VirtualNetwork",
    outboundToInternet: "Outbound to Internet",
    prefixFormat:
      "One CIDR prefix per line. Remove a line to remove its prefix.",
    subnetOverlap:
      "{prefix} overlaps subnet prefix {other} in Zone {zone}. Matching Address objects cover both Zones, and the Intra-zone default treats the Extra prefix as local.",
    sharedExtra:
      "{prefix} is also an Extra prefix in Zone {zone}. A Rule between these Zones can allow each Zone’s own copy of the range.",

    zoneGatewayException:
      "Azure requires open outbound access for Application Gateway v2. The managed NSG omits outbound deny rules.",
    zoneGatewayUnknown:
      "This Version does not record whether the Application Gateway v2 exception applies.",
    zoneEndpointsUnknown:
      "This Version does not establish whether private endpoints bypass NSG filtering.",
    zoneTabs: "Zone detail",
    zoneDirection: "Traffic direction",
    zoneInbound: "Inbound",
    zoneOutbound: "Outbound",
    zoneRuleError: "This Zone could not be opened.",
    zoneNoTranslation:
      "This Version has no recorded translation for this Zone.",
    zonePlatform: "Platform exceptions",
    zoneIntra: "Intra-zone default",
    zoneInherited: "Inherited defaults",
    zoneDenyAll: "Deny-all rules",
    zoneAzure: "Azure default rules",
    zoneNoRows: "No NSG rules in this direction.",
    zoneNsgRule: "NSG rule",
    zonePriority: "Priority",
    zonePorts: "Destination ports",
    zoneVersion: "Committed Version {version}",
    gatewayEgress:
      "Outbound access stays open as required by Application Gateway v2.",
    unknownGatewaySku: "The Application Gateway SKU could not be verified.",
    unfilteredEndpoints:
      "NSGs do not filter this subnet’s private endpoints. Only source Zones can enforce deny Rules for them.",
    onboardZone: "Add Zone to Change set",
    zoneName: "Zone name",
    zoneNsgName: "Managed NSG name",
    targetGroup: "Target resource group",
    zoneEgress: "Egress posture",
    destinationDecides: "Destination decides",
    strictZone: "Strict",
    proposeDns: "Allow custom DNS",
    outboundWarning:
      "Outbound traffic to the Internet and Azure services will need explicit allow Rules.",
    candidateUnavailable:
      "This subnet is unavailable for onboarding in the current Change set.",
    staleZoneProposal:
      "The Change set or subnet changed. Review the current proposal.",
    zoneNameTaken: "A Zone already uses this name.",
    invalidNsgName: "Choose a valid, available NSG name.",
    missingResourceGroup: "The target resource group does not exist.",
    zoneValidation: "This Zone conflicts with the Rule base.",
    zonePins: "Pinned Azure facts",
    managedZones: "Managed Zones",
    zoneCandidates: "Candidates",
    inventoryLoading: "Loading the Zone overview…",
    inventoryError: "Could not load the Zone overview.",
    noEnvironments: "No Environments have been onboarded.",
    inventoryPending: "Waiting for the first network inventory.",
    inventoryIncomplete: "The latest network inventory is incomplete.",
    lastObservation: "Last complete observation",
    noManagedZones: "No managed Zones to show.",
    noCandidates: "No candidates in this observation.",
    noObservation: "No complete observation is available yet.",
    subnetName: "Subnet",
    vnetName: "VNet",
    subnetPrefixes: "Prefixes",
    classification: "Status",
    zone: "Zone",
    notZone: "Not a Zone",
    notOnboardable: "Not onboardable",
    evidence: "Evidence",
    reservedSubnet: "Azure reserves this subnet for its infrastructure.",
    serviceDelegation: "The delegated service maintains NSG rules.",
    forwardingNic: "This network interface has IP forwarding enabled.",
    aksManagedNsg: "The subnet NSG is in the AKS-managed resource group.",
    toolSubnet: "This subnet hosts nsgfw infrastructure.",
    usableSubnet: "This subnet remains available as a subnet Address object.",
  },
  de: {
    formerZoneAssignments:
      "Die neue Zone beginnt ohne ihre früheren Rollenzuweisungen und ihre frühere Freigabestufe.",
    retired: "Retired NSG",
    removeZone: "Zone entfernen",
    stageRemoval: "Entfernung zum Change set hinzufügen",
    removeFromAll:
      "Aus allen Rules entfernen und Entfernung zum Change set hinzufügen",
    removalReferences: "Rules und Address Groups mit dieser Zone",
    removesRule: "Rule löschen (Source oder Destination leer)",
    retirementEffect:
      "Beim Commit behält das Subnet seine NSG mit den Platform Exceptions und Deny-all Rules.",
    removalUnavailable:
      "Entfernung für dieses Change set nicht verfügbar. Aktuellen Entwurf prüfen.",
    zoneSettingsTab: "Einstellungen",
    spaceTitle: "Interner Adressraum",
    extraTitle: "Zusätzliche Präfixe",
    settingsStaged: "In deinem Change set",
    settingsCommitted: "committed",
    settingsFlowCountsUnavailable:
      "Flow Counts für die letzten 30 Tage sind nicht verfügbar.",
    settingsSave: "Im Change set speichern",
    settingsReload: "Settings neu laden",
    settingsLoadError: "Diese Settings konnten nicht geladen werden.",
    settingsStale:
      "Das Change set hat sich geändert. Lade die aktuellen Werte vor dem Speichern neu.",
    settingsConflict: "Löse zuerst den Rebase-Konflikt im Change set.",
    settingsOwnSubnet: "Ein Extra prefix liegt bereits im Subnet dieser Zone.",
    settingsInvalidValue:
      "Gib gültige Network Prefixes mit CIDR-Länge und ohne gesetzte Host-Bits ein.",
    spaceEffect:
      "Diese Liste gilt für die gesamte Instance. Jede destination-enforced Zone verwendet sie für ihren Egress Allow.",
    strictEffect: "Die Source Zone muss Outbound Traffic explizit erlauben.",
    destinationEffect:
      "Outbound Traffic zum Internal address space ist erlaubt, sofern keine Rule ihn blockiert. Die Destination entscheidet über Inbound Traffic.",
    opensEgress: "Für das Öffnen des Egress gilt die Approval Policy der Zone.",
    inboundFromVirtualNetwork: "Inbound von VirtualNetwork",
    outboundToVirtualNetwork: "Outbound zu VirtualNetwork",
    outboundToInternet: "Outbound zum Internet",
    prefixFormat:
      "Ein CIDR-Prefix pro Zeile. Entferne die Zeile, um den Prefix zu löschen.",
    subnetOverlap:
      "{prefix} überlappt den Subnet-Prefix {other} in Zone {zone}. Passende Address Objects decken beide Zones ab. Der Intra-zone default behandelt den Extra prefix als lokal.",
    sharedExtra:
      "{prefix} ist auch in Zone {zone} ein Extra prefix. Eine Rule zwischen diesen Zones kann jeweils die eigene Kopie des Bereichs erlauben.",

    zoneGatewayException:
      "Azure verlangt offenen ausgehenden Zugriff für Application Gateway v2. Die Managed NSG lässt ausgehende Deny-Regeln weg.",
    zoneGatewayUnknown:
      "Diese Version enthält keine Angabe dazu, ob die Ausnahme für Application Gateway v2 gilt.",
    zoneEndpointsUnknown:
      "Aus dieser Version geht nicht hervor, ob Private Endpoints die NSG-Filterung umgehen.",
    zoneTabs: "Zone-Details",
    zoneDirection: "Traffic-Richtung",
    zoneInbound: "Inbound",
    zoneOutbound: "Outbound",
    zoneRuleError: "Diese Zone konnte nicht geöffnet werden.",
    zoneNoTranslation:
      "Für diese Zone ist in dieser Version keine Translation gespeichert.",
    zonePlatform: "Platform Exceptions",
    zoneIntra: "Intra-Zone Default",
    zoneInherited: "Geerbte Defaults",
    zoneDenyAll: "Deny-all Rules",
    zoneAzure: "Azure Default Rules",
    zoneNoRows: "Keine NSG Rules in dieser Richtung.",
    zoneNsgRule: "NSG Rule",
    zonePriority: "Priority",
    zonePorts: "Destination Ports",
    zoneVersion: "Stand nach Commit · Version {version}",
    gatewayEgress: "Outbound Access bleibt für Application Gateway v2 offen.",
    unknownGatewaySku:
      "Die Application Gateway SKU konnte nicht verifiziert werden.",
    unfilteredEndpoints:
      "NSGs filtern die Private Endpoints dieses Subnets nicht. Nur Source Zones können Deny Rules für sie durchsetzen.",
    onboardZone: "Zone zum Change set hinzufügen",
    zoneName: "Zone-Name",
    zoneNsgName: "Name der Managed NSG",
    targetGroup: "Target Resource Group",
    zoneEgress: "Egress posture",
    destinationDecides: "Destination entscheidet",
    strictZone: "Strict",
    proposeDns: "Custom DNS erlauben",
    outboundWarning:
      "Outbound Traffic zum Internet und zu Azure Services braucht danach explizite Allow Rules.",
    candidateUnavailable:
      "Dieses Subnet ist im aktuellen Change set für das Onboarding nicht verfügbar.",
    staleZoneProposal:
      "Das Change set oder Subnet hat sich geändert. Prüfe den aktuellen Vorschlag.",
    zoneNameTaken: "Eine Zone verwendet diesen Namen bereits.",
    invalidNsgName: "Wähle einen gültigen, verfügbaren NSG-Namen.",
    missingResourceGroup: "Die Target Resource Group fehlt.",
    zoneValidation: "Diese Zone steht im Konflikt mit der Rule base.",
    zonePins: "Gepinnte Azure Facts",
    managedZones: "Verwaltete Zones",
    zoneCandidates: "Kandidaten",
    inventoryLoading: "Zone-Übersicht wird geladen…",
    inventoryError: "Die Zone-Übersicht konnte nicht geladen werden.",
    noEnvironments: "Es wurden noch keine Environments eingerichtet.",
    inventoryPending: "Der erste Inventory-Read steht aus.",
    inventoryIncomplete: "Der letzte Inventory-Read ist unvollständig.",
    lastObservation: "Letzter vollständiger Snapshot",
    noManagedZones: "Keine verwalteten Zones zur Anzeige.",
    noCandidates: "Keine Kandidaten in diesem Snapshot.",
    noObservation: "Es liegt noch kein vollständiger Snapshot vor.",
    subnetName: "Subnet",
    vnetName: "VNet",
    subnetPrefixes: "Prefixes",
    classification: "Status",
    zone: "Zone",
    notZone: "Keine Zone",
    notOnboardable: "Onboarding ausgeschlossen",
    evidence: "Nachweis",
    reservedSubnet: "Dieses Subnet ist für einen Azure-Service reserviert.",
    serviceDelegation: "Der delegierte Service verwaltet NSG Rules.",
    forwardingNic: "Dieses Network Interface hat IP Forwarding aktiviert.",
    aksManagedNsg:
      "Die Subnet-NSG liegt in der von AKS verwalteten Resource Group.",
    toolSubnet: "Dieses Subnet hostet nsgfw.",
    usableSubnet: "Dieses Subnet bleibt als Subnet Address Object verfügbar.",
  },
} as const;
