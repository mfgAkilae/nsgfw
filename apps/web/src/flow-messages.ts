export const flowMessages = {
  en: {
    flowImpactIfDisabled: "If switched off.",
    flowImpactSelection: "Effect of the selected settings",
    flowImpactNoConfirmed: "No confirmed stops in the last 30 days.",
    flowImpactCount:
      "{count, plural, one {# observed flow would stop} other {# observed flows would stop}} in the last 30 days.",
    flowImpactRules:
      "{count, plural, one {# additional allow Rule applies} other {# additional allow Rules apply}} on this Managed NSG.",
    flowImpactUncertain:
      "{count, plural, one {# observed flow could not be evaluated} other {# observed flows could not be evaluated}}.",
    flowImpactNoAccess: "Flow observations are inaccessible.",
    flowImpactUnconfigured: "Traffic Analytics is unconfigured for this Zone.",

    flows: "Flows",
    flowLatest: "Newest flow {age}",
    flowLast: "Last seen",
    flowCount: "Flows",
    flowDecider: "Decided by",
    flowHere: "This Zone",
    flowWindow: "Time window",
    flowDay: "24 hours",
    flowWeek: "7 days",
    flowMonth: "30 days",
    flowFind: "Address, Zone or port",
    flowAll: "All flows",
    flowAllowed: "Allowed",
    flowDenied: "Denied",
    flowRule: "By a Rule",
    flowLayer: "Security layer",
    flowEmpty: "No flows in this window and direction.",
    flowFilteredEmpty: "No flows match these filters.",
    flowNone:
      "No VNet flow log with Traffic Analytics covers this Zone in {vnet}.",
    flowDocs: "Configure Traffic Analytics",
    flowAccess:
      "No access to flow data. Check Network Watcher read access and the nsgfw Flow Reader assignment on the workspace (workspaces/read, workspaces/query/read and tables/data/read for NTANetAnalytics).",
    flowFailed: "Flow data could not be read.",
    flowBusy:
      "The query is already running or the query service is busy. Try again shortly.",
    flowInterval:
      "Traffic Analytics processes flows every {minutes} minutes. Ingestion can take another hour.",
    flowIncomplete: "Flow logs omit ICMP.",
    flowFiltered:
      "Coverage or flow-log filters can omit traffic, including denied flows.",
    flowLimited: "Showing the 500 most recent aggregates.",
    flowUnknown: "Unidentified decision",
    flowFilter: "Show",
    flowOutside: "Outside the tool",
  },
  de: {
    flowImpactIfDisabled: "Wenn ausgeschaltet.",
    flowImpactSelection: "Auswirkung der gewählten Einstellungen",
    flowImpactNoConfirmed:
      "Keine bestätigten Unterbrechungen in den letzten 30 Tagen.",
    flowImpactCount:
      "{count, plural, one {# beobachteter Flow würde gestoppt} other {# beobachtete Flows würden gestoppt}} (letzte 30 Tage).",
    flowImpactRules:
      "{count, plural, one {# zusätzliche Allow-Regel gilt} other {# zusätzliche Allow-Regeln gelten}} auf diesem verwalteten NSG.",
    flowImpactUncertain:
      "{count, plural, one {# beobachteter Flow ließ sich nicht auswerten} other {# beobachtete Flows ließen sich nicht auswerten}}.",
    flowImpactNoAccess: "Kein Zugriff auf Flow-Beobachtungen.",
    flowImpactUnconfigured:
      "Traffic Analytics ist für diese Zone nicht konfiguriert.",

    flows: "Flows",
    flowLatest: "Neuester Flow {age}",
    flowLast: "Zuletzt gesehen",
    flowCount: "Flows",
    flowDecider: "Entschieden durch",
    flowHere: "Diese Zone",
    flowWindow: "Zeitfenster",
    flowDay: "24 Stunden",
    flowWeek: "7 Tage",
    flowMonth: "30 Tage",
    flowFind: "Adresse, Zone oder Port",
    flowAll: "Alle Flows",
    flowAllowed: "Erlaubt",
    flowDenied: "Abgelehnt",
    flowRule: "Durch eine Rule",
    flowLayer: "Security Layer",
    flowEmpty: "Keine Flows in diesem Zeitfenster und dieser Richtung.",
    flowFilteredEmpty: "Keine Flows entsprechen diesen Filtern.",
    flowNone:
      "Kein VNet Flow Log mit Traffic Analytics deckt diese Zone in {vnet} ab.",
    flowDocs: "Traffic Analytics konfigurieren",
    flowAccess:
      "Kein Zugriff auf Flow-Daten. Prüfe den Read Access für Network Watcher und das nsgfw Flow Reader Assignment am Workspace (workspaces/read, workspaces/query/read und tables/data/read für NTANetAnalytics).",
    flowFailed: "Flow-Daten konnten nicht gelesen werden.",
    flowBusy:
      "Die Query läuft bereits oder der Query Service ist ausgelastet. Versuche es in Kürze erneut.",
    flowInterval:
      "Traffic Analytics verarbeitet Flows alle {minutes} Minuten. Die Ingestion kann eine weitere Stunde dauern.",
    flowIncomplete: "Flow Logs erfassen kein ICMP.",
    flowFiltered:
      "Coverage oder Flow-Log-Filter können Traffic einschließlich abgelehnter Flows ausblenden.",
    flowLimited: "Die 500 neuesten Aggregate werden angezeigt.",
    flowUnknown: "Entscheidung nicht zugeordnet",
    flowFilter: "Anzeigen",
    flowOutside: "Außerhalb des Tools",
  },
};
