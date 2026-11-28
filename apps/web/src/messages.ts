import { useIntl } from "react-intl";
import { environmentMessages } from "./environment-messages.js";
const en = {
  ...environmentMessages.en,
  console: "Firewall console",
  primary: "Primary navigation",
  skip: "Skip to content",
  rules: "Rules",
  ruleBase: "Rule base",
  zones: "Zones",
  objects: "Objects",
  changes: "Change sets",
  inbox: "Inbox",
  ruleEditorPending: "Rule editing is not available yet.",
  zonePending: "Zone onboarding is not available yet.",
  objectPending: "The Object library is not available yet.",
  changePending: "Change set management is not available yet.",
  inboxPending: "Notifications are not available yet.",
  source: "Source",
  destination: "Destination",
  service: "Service",
  action: "Action",
  signIn: "Sign in with Microsoft",
  signOut: "Sign out",
  unconfigured:
    "Microsoft Entra sign-in has not been configured for this instance.",
  signInPrompt: "Use your work account to open the firewall console.",
  accessRequired: "Access required",
  noRole: "{name} does not have a role in this instance.",
  accessContact: "Access contact",
  admin: "Instance admin",
  loadFailure: "The console could not load your session.",
  saveFailure: "Your settings could not be saved. Try again.",
  logoutFailure: "Sign-out failed. Try again.",
  loading: "Loading your session…",
  retry: "Try again",
  useDark: "Use dark mode",
  useLight: "Use light mode",
};

const de: Record<keyof typeof en, string> = {
  ...environmentMessages.de,
  console: "Firewall-Console",
  primary: "Hauptnavigation",
  skip: "Zum Inhalt springen",
  rules: "Rules",
  ruleBase: "Rule base",
  zones: "Zones",
  objects: "Objects",
  changes: "Change sets",
  inbox: "Inbox",
  ruleEditorPending: "Rules lassen sich hier noch nicht bearbeiten.",
  zonePending: "Zone-Onboarding ist noch nicht verfügbar.",
  objectPending: "Die Object Library ist noch nicht verfügbar.",
  changePending: "Change sets lassen sich hier noch nicht verwalten.",
  inboxPending: "Notifications sind noch nicht verfügbar.",
  source: "Source",
  destination: "Destination",
  service: "Service",
  action: "Action",
  signIn: "Mit Microsoft anmelden",
  signOut: "Abmelden",
  unconfigured:
    "Der Microsoft-Entra-Sign-in ist für diese Instance noch nicht konfiguriert.",
  signInPrompt:
    "Melde dich mit deinem Arbeitskonto an, um die Firewall-Console zu öffnen.",
  accessRequired: "Zugriff erforderlich",
  noRole: "{name} hat keine Role in dieser Instance.",
  accessContact: "Kontakt für den Zugriff",
  admin: "Instance-Admin",
  loadFailure: "Die Console konnte deine Session nicht laden.",
  saveFailure:
    "Deine Settings konnten nicht gespeichert werden. Versuche es erneut.",
  logoutFailure: "Das Abmelden ist fehlgeschlagen. Versuche es erneut.",
  loading: "Session wird geladen…",
  retry: "Erneut versuchen",
  useDark: "Dark Mode aktivieren",
  useLight: "Light Mode aktivieren",
};

export const messages = { en, de };
export type MessageId = keyof typeof en;

export function useText() {
  const intl = useIntl();
  return (id: MessageId, values?: Record<string, string>) =>
    intl.formatMessage({ id }, values);
}
