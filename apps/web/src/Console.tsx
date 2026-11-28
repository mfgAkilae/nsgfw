import { ToolPaths } from "./ToolPaths.js";
import {
  ArrowExit20Regular,
  Branch24Regular,
  Cube24Regular,
  ArrowUpload24Regular,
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
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AuditLog } from "./AuditLog.js";
import { AuditChain } from "./AuditChain.js";
import { useDeploymentOverview } from "./deployment-api.js";
import { DraftBar } from "./DraftBar.js";
import { Deployments, DeploymentIndicator } from "./Deployments.js";
import { Versions, ApprovalSetting } from "./Versions.js";
import { useText } from "./messages.js";
export { useText } from "./messages.js";
import { Zones } from "./Zones.js";
import { ZoneRules, zoneRulesPath } from "./ZoneRules.js";
import { Environments } from "./Environments.js";
import { Access } from "./Access.js";
import { hasRole } from "@nsgfw/model/access";
import { roleLabel } from "./access-messages.js";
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
  { id: "deployments", title: "deployments", Icon: ArrowUpload24Regular },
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
  if (window.location.hash.startsWith("#/deployments/"))
    return sections.find((s) => s.id === "deployments") ?? sections[0];
  if (
    [
      "#/admin/access",
      "#/admin/audit-log",
      "#/admin/health",
      "#/admin/tool-paths",
    ].includes(window.location.hash)
  )
    return sections.find((s) => s.id === "adminArea") ?? sections[0];
  return (
    sections.find(
      (section) =>
        sectionLink(section.id) === window.location.hash ||
        (section.id === "zones" && zoneRulesPath.test(window.location.hash)),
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
  const { freshUntil } = session;
  const [fresh, setFresh] = useState(
    () => freshUntil !== null && Date.now() <= freshUntil,
  );
  useEffect(() => {
    const remaining = (freshUntil ?? 0) - Date.now();
    setFresh(remaining >= 0);
    if (remaining >= 0) {
      const timer = window.setTimeout(() => {
        setFresh(false);
      }, remaining + 1);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [freshUntil]);
  const section = useSyncExternalStore(observeSection, currentSection);
  const overview = useDeploymentOverview();
  const canEdit = hasRole(session.grants, "editor"),
    canAdmin = hasRole(session.grants, "admin"),
    instanceViewer = hasRole(session.grants, "viewer", ["instance"]),
    instanceAdmin = hasRole(session.grants, "admin", ["instance"]);
  const page = useSyncExternalStore(observeSection, () => window.location.hash);
  const zoneId = zoneRulesPath.exec(page)?.[1];
  const audit = page === "#/admin/audit-log" && instanceAdmin;
  const health = page === "#/admin/health" || !canAdmin;
  const accessTab = page === "#/admin/access" || !instanceAdmin;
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
              href={
                id === "adminArea" && !canAdmin
                  ? "#/admin/health"
                  : sectionLink(id)
              }
              aria-current={section.id === id ? "page" : undefined}
            >
              <Icon aria-hidden="true" />
              <span>{t(id)}</span>
              {id === "deployments" && (
                <DeploymentIndicator environments={overview?.data} />
              )}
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
              <small>
                {t(
                  session.role === "InstanceAdmin"
                    ? "admin"
                    : roleLabel[session.role],
                )}
                {!canEdit && " · " + t("accessReadOnly")}
              </small>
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
                readOnly={!canEdit}
              />
            </Suspense>
          ) : section.id === "objects" ? (
            <Suspense fallback={<p role="status">{t("loading")}</p>}>
              <ObjectLibrary key={reset} readOnly={!canEdit} />
            </Suspense>
          ) : section.id === "zones" ? (
            zoneId ? (
              <ZoneRules key={zoneId} encodedId={zoneId} />
            ) : (
              <Zones key={String(canEdit)} canEdit={canEdit} />
            )
          ) : section.id === "adminArea" ? (
            <>
              <nav className="admin-links" aria-label={t("adminArea")}>
                {instanceAdmin && (
                  <a
                    href="#/admin/environments"
                    aria-current={
                      page === "#/admin/environments" ? "page" : undefined
                    }
                  >
                    {t("environments")}
                  </a>
                )}
                {instanceAdmin && (
                  <a
                    href="#/admin/audit-log"
                    aria-current={
                      page === "#/admin/audit-log" ? "page" : undefined
                    }
                  >
                    {t("auditLog")}
                  </a>
                )}
                {instanceAdmin && (
                  <a
                    href="#/admin/tool-paths"
                    aria-current={
                      page === "#/admin/tool-paths" ? "page" : undefined
                    }
                  >
                    {t("toolPathsTitle")}
                  </a>
                )}
                {canAdmin && (
                  <a
                    href="#/admin/access"
                    aria-current={accessTab && !health ? "page" : undefined}
                  >
                    {t("accessView")}
                  </a>
                )}
                <a
                  href="#/admin/health"
                  aria-current={health ? "page" : undefined}
                >
                  {t("stepUpHealth")}
                </a>
              </nav>
              {instanceAdmin && page === "#/admin/tool-paths" ? (
                <ToolPaths />
              ) : health ? (
                <section className="sheet">
                  <h2>{t("stepUpHealth")}</h2>
                  {instanceViewer && <AuditChain />}
                  <p role="status">
                    {t(
                      freshUntil === null
                        ? "stepUpUnavailable"
                        : fresh
                          ? "stepUpHealthy"
                          : "stepUpExpired",
                    )}
                  </p>
                </section>
              ) : audit ? (
                <AuditLog />
              ) : accessTab ? (
                <Access fresh={fresh} />
              ) : (
                <>
                  <Environments />
                  <ApprovalSetting fresh={fresh} />
                </>
              )}
            </>
          ) : section.id === "deployments" ? (
            <Deployments path={page} overview={overview} />
          ) : section.id === "versions" ? (
            <Versions
              key={String(reset) + ":" + String(canEdit)}
              canEdit={canEdit}
              environments={overview?.data ?? []}
              canExport={hasRole(session.grants, "viewer", ["instance"])}
            />
          ) : (
            <section className="sheet" aria-label={t(section.title)}>
              <div className="empty-state">
                <section.Icon aria-hidden="true" />
                <p>{t(section.notice)}</p>
              </div>
            </section>
          )}
        </main>
        {canEdit && (
          <DraftBar
            onDiscard={() => {
              setReset((n) => n + 1);
            }}
          />
        )}
      </div>
    </div>
  );
}
