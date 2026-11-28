import { ToolPaths } from "./ToolPaths.js";
import {
  ArrowExit20Regular,
  Branch24Regular,
  Cube24Regular,
  Globe24Regular,
  Layer24Regular,
  List24Regular,
  Mail24Regular,
  Settings24Regular,
  WeatherMoon24Regular,
  WeatherSunny24Regular,
} from "@fluentui/react-icons";
import {
  lazy,
  Suspense,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AuditLog } from "./AuditLog.js";
import { DraftBar } from "./DraftBar.js";
import { Versions, ApprovalSetting } from "./Versions.js";
import { useText } from "./messages.js";
export { useText } from "./messages.js";
import { Zones } from "./Zones.js";
import { Environments } from "./Environments.js";
import type { Preferences, Session } from "./session.js";

const RuleWorkspace = lazy(async () => ({
  default: (await import("./RuleWorkspace.js")).RuleWorkspace,
}));

const ObjectLibrary = lazy(async () => ({
  default: (await import("./ObjectLibrary.js")).ObjectLibrary,
}));

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

const sections = [
  {
    id: "rules",
    title: "ruleBase",

    Icon: List24Regular,
  },
  { id: "zones", title: "zones", Icon: Layer24Regular },
  {
    id: "objects",
    title: "objects",
    Icon: Cube24Regular,
  },
  {
    id: "changes",
    title: "changes",

    Icon: Branch24Regular,
  },
  { id: "inbox", title: "inbox", notice: "inboxPending", Icon: Mail24Regular },
  { id: "versions", title: "versions", Icon: Branch24Regular },
  {
    id: "adminArea",
    title: "adminArea",
    notice: "environments",
    Icon: Settings24Regular,
  },
] as const;

function observeSection(notify: () => void) {
  window.addEventListener("hashchange", notify);
  return () => {
    window.removeEventListener("hashchange", notify);
  };
}

function currentSection() {
  if (
    ["#/admin/audit-log", "#/admin/tool-paths"].includes(window.location.hash)
  )
    return sections.find((s) => s.id === "adminArea") ?? sections[0];
  return (
    sections.find(
      (section) => sectionLink(section.id) === window.location.hash,
    ) ?? sections[0]
  );
}

function sectionLink(id: string) {
  return id === "adminArea" ? "#/admin/environments" : "#/" + id;
}

export function ConsoleShell({
  session,
  busy,
  onSave,
  onLogout,
  feedback,
}: {
  session: Extract<Session, { status: "signed-in" }>;
  busy: boolean;
  onSave: (value: Preferences) => void;
  onLogout: () => void;
  feedback: ReactNode;
}) {
  const t = useText();
  const section = useSyncExternalStore(observeSection, currentSection);
  const adminPage = useSyncExternalStore(
    observeSection,
    () => window.location.hash,
  );
  const [reset, setReset] = useState(0);
  const { preferences } = session;
  const dark = preferences.theme === "dark";
  const nextLanguage = preferences.language === "en" ? "de" : "en";
  const languageName = nextLanguage === "de" ? "Deutsch" : "English";
  return (
    <div className="console-frame">
      <a
        className="skip"
        href="#content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        {t("skip")}
      </a>
      <aside className="rail">
        <a className="rail-brand" href="#/rules" aria-label="nsgfw">
          <BrandMark />
        </a>
        <nav aria-label={t("primary")} className="rail-sections">
          {sections.map(({ id, Icon }) => (
            <a
              key={id}
              className="rail-item"
              href={sectionLink(id)}
              aria-current={section.id === id ? "page" : undefined}
            >
              <Icon aria-hidden="true" />
              <span>{t(id)}</span>
            </a>
          ))}
        </nav>
        <div className="rail-settings">
          <button
            type="button"
            className="rail-item utility"
            disabled={busy}
            aria-label={t(dark ? "useLight" : "useDark")}
            title={t(dark ? "useLight" : "useDark")}
            onClick={() => {
              onSave({ ...preferences, theme: dark ? "light" : "dark" });
            }}
          >
            {dark ? (
              <WeatherSunny24Regular aria-hidden="true" />
            ) : (
              <WeatherMoon24Regular aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="rail-item utility language"
            aria-label={languageName}
            title={languageName}
            disabled={busy}
            onClick={() => {
              onSave({ ...preferences, language: nextLanguage });
            }}
          >
            <Globe24Regular aria-hidden="true" />
            <span>{nextLanguage.toUpperCase()}</span>
          </button>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="wordmark">
            nsgfw<span>{t("console")}</span>
          </div>
          <div className="account">
            <div className="account-name">
              <strong>{session.displayName}</strong>
              <small>{t("admin")}</small>
            </div>
            <button
              className="icon-button"
              type="button"
              aria-label={t("signOut")}
              title={t("signOut")}
              disabled={busy}
              onClick={onLogout}
            >
              <ArrowExit20Regular aria-hidden="true" />
            </button>
          </div>
        </header>
        <main className="page" id="content" tabIndex={-1}>
          <h1>{t(section.title)}</h1>
          {feedback}
          {section.id === "rules" || section.id === "changes" ? (
            <Suspense fallback={<p role="status">{t("loadingRules")}</p>}>
              <RuleWorkspace
                key={section.id + String(reset)}
                changes={section.id === "changes"}
              />
            </Suspense>
          ) : section.id === "objects" ? (
            <Suspense fallback={<p role="status">{t("loading")}</p>}>
              <ObjectLibrary key={reset} />
            </Suspense>
          ) : section.id === "zones" ? (
            <Zones />
          ) : section.id === "adminArea" ? (
            <>
              <nav className="admin-links" aria-label={t("adminArea")}>
                <a
                  href="#/admin/environments"
                  aria-current={
                    adminPage === "#/admin/environments" ? "page" : undefined
                  }
                >
                  {t("environments")}
                </a>
                <a
                  href="#/admin/audit-log"
                  aria-current={
                    adminPage === "#/admin/audit-log" ? "page" : undefined
                  }
                >
                  {t("auditLog")}
                </a>
                <a
                  href="#/admin/tool-paths"
                  aria-current={
                    adminPage === "#/admin/tool-paths" ? "page" : undefined
                  }
                >
                  {t("toolPathsTitle")}
                </a>
              </nav>
              {adminPage === "#/admin/tool-paths" ? (
                <ToolPaths />
              ) : adminPage === "#/admin/audit-log" ? (
                <AuditLog />
              ) : (
                <>
                  <Environments />
                  <ApprovalSetting />
                </>
              )}
            </>
          ) : section.id === "versions" ? (
            <Versions key={reset} />
          ) : (
            <section className="sheet" aria-label={t(section.title)}>
              <div className="empty-state">
                <section.Icon aria-hidden="true" />
                <p>{t(section.notice)}</p>
              </div>
            </section>
          )}
        </main>
        <DraftBar
          onDiscard={() => {
            setReset((n) => n + 1);
          }}
        />
      </div>
    </div>
  );
}
