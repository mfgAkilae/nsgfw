import {
  RecoveryDifferences,
  useRecoveryDifferences,
} from "./RecoveryDifferences.js";
import {
  ArrowExit20Regular,
  Branch24Regular,
  Cube24Regular,
  ArrowUpload24Regular,
  Globe24Regular,
  Layer24Regular,
  List24Regular,
  Alert24Regular,
  Settings24Regular,
  WeatherMoon24Regular,
  WeatherSunny24Regular,
} from "@fluentui/react-icons";
import {
  lazy,
  Suspense,
  useEffect,
  useCallback,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Admin, AdminIndicator } from "./Admin.js";
import { ChangeSets, useChangeSets } from "./ChangeSets.js";
import { RecoveryPanel } from "./RecoveryPanel.js";
import { useInbox } from "./Inbox.js";
import { DraftBar } from "./DraftBar.js";
import { Versions } from "./Versions.js";
import { useDeploymentRead, useDeploymentOverview } from "./deployment-api.js";
import { Deployments, DeploymentIndicator } from "./Deployments.js";
import { useText } from "./messages.js";
export { useText } from "./messages.js";
import { Zones } from "./Zones.js";
import { ZoneRules, zoneRulesPath } from "./ZoneRules.js";
import { rulesQuery } from "./rule-api.js";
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
  { id: "inbox", title: "inbox", Icon: Alert24Regular },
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
  if (window.location.hash.startsWith("#/rules?"))
    return sections.find((s) => s.id === "rules") ?? sections[0];
  if (window.location.hash.startsWith("#/deployments/"))
    return sections.find((s) => s.id === "deployments") ?? sections[0];
  if (
    window.location.hash === "#/admin" ||
    window.location.hash.startsWith("#/admin/")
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
  return id === "adminArea" ? "#/admin" : "#/" + id;
}

function ScheduleInbox() {
  const t = useText();
  const result = useDeploymentRead("/api/change-sets/schedule-notices");
  return (
    <section className="sheet">
      <h2>{t("inbox")}</h2>
      {result?.failed ? (
        <p role="alert">{t("workspaceFailure")}</p>
      ) : (
        result?.data &&
        (result.data.length ? (
          <ul>
            {result.data.map((n) => (
              <li key={n.at + n.setId}>
                <strong>{t("scheduleFailed")}</strong> · {n.setId} ·{" "}
                {n.reason === "terraformConfirmationChanged"
                  ? t("scheduleTerraform", { roots: n.detail ?? "" })
                  : n.reason === "terraformConfirmationForbidden"
                    ? t("scheduleTerraformForbidden", {
                        roots: n.detail ?? "",
                      })
                    : t(
                        n.reason === "precheckFailed"
                          ? "schedulePrecheck"
                          : n.reason === "approvalRequired"
                            ? "commitApproval"
                            : n.reason === "editorRequired"
                              ? "scheduleRole"
                              : "commitStale",
                      )}{" "}
                · <time dateTime={n.at}>{new Date(n.at).toLocaleString()}</time>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("noScheduleFailures")}</p>
        ))
      )}
    </section>
  );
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
  const overview = useDeploymentOverview();
  const requested = useSyncExternalStore(observeSection, currentSection);
  const canEdit = hasRole(session.grants, "editor");
  const section = requested;
  const page = useSyncExternalStore(observeSection, () => window.location.hash);
  const differences = useRecoveryDifferences(session.recovery?.since);
  const recoveryPage = !!session.recovery && (page === "#/recovery" || !page);
  const zoneId = zoneRulesPath.exec(page)?.[1];
  const [reset, setReset] = useState(0);
  const refreshWorkspace = useCallback(() => {
    setReset((n) => n + 1);
  }, []);
  const management = useChangeSets(refreshWorkspace);
  const inbox = useInbox(page);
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
          {session.recovery && (
            <a
              className="rail-item recovery-link"
              href="#/recovery"
              aria-current={recoveryPage ? "page" : undefined}
            >
              {t("recoveryTitle")}
            </a>
          )}
          {sections.map(({ id, Icon }) => (
            <a
              key={id}
              className="rail-item"
              aria-label={
                id === "inbox" && inbox.rows
                  ? t("inboxCount", { count: inbox.rows.length })
                  : t(id)
              }
              href={sectionLink(id)}
              aria-current={
                !recoveryPage && section.id === id ? "page" : undefined
              }
            >
              <Icon aria-hidden="true" />
              <span>{t(id)}</span>
              {id === "inbox" && inbox.rows && (
                <span className="inbox-count" aria-hidden="true">
                  {inbox.rows.length}
                </span>
              )}
              {id === "deployments" && (
                <DeploymentIndicator environments={overview?.data} />
              )}
              {id === "adminArea" && <AdminIndicator grants={session.grants} />}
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
          <h1>
            {t(
              recoveryPage
                ? "recoveryTitle"
                : section.id === "inbox"
                  ? "changes"
                  : section.title,
            )}
          </h1>
          {session.recovery && !recoveryPage && (
            <p className="recovery-band" role="status">
              {t("recoveryTitle")} · {session.recovery.reason} ·{" "}
              {session.recovery.since &&
                new Date(session.recovery.since).toLocaleString()}{" "}
              · {t("recoveryBand")}{" "}
              {differences.data && (
                <>
                  {t("recoveryDifferences")}:{" "}
                  {differences.data.rows.filter((d) => !d.resolved).length}{" "}
                  ·{" "}
                </>
              )}
              <a href="#/recovery">{t("recoveryTitle")}</a>
            </p>
          )}
          {feedback}
          {management.error && <p role="alert">{t("setFailure")}</p>}
          {recoveryPage ? (
            <section className="sheet recovery-screen">
              <p className="recovery-notice" role="status">
                {t("recoveryBand")}
              </p>
              <RecoveryPanel canStart />
              {session.recovery?.since && (
                <RecoveryDifferences
                  since={session.recovery.since}
                  locked={
                    session.recovery.identityDecisionRequired ||
                    !session.recovery.checkComplete
                  }
                />
              )}
            </section>
          ) : section.id === "changes" || section.id === "inbox" ? (
            <>
              <ChangeSets
                management={management}
                canEdit={canEdit}
                inbox={inbox}
                showAll={section.id === "changes"}
              />
              {section.id === "inbox" && <ScheduleInbox />}
            </>
          ) : section.id === "rules" ? (
            <Suspense fallback={<p role="status">{t("loadingRules")}</p>}>
              <RuleWorkspace
                key={section.id + String(reset) + ":" + rulesQuery(page)}
                readOnly={!canEdit}
                query={rulesQuery(page)}
              />
            </Suspense>
          ) : section.id === "objects" ? (
            <Suspense fallback={<p role="status">{t("loading")}</p>}>
              <ObjectLibrary key={reset} readOnly={!canEdit} />
            </Suspense>
          ) : section.id === "zones" ? (
            zoneId ? (
              <ZoneRules
                key={zoneId + String(reset)}
                encodedId={zoneId}
                activeTab={
                  page.endsWith("/settings")
                    ? "settings"
                    : page.endsWith("/flows")
                      ? "flows"
                      : "rules"
                }
                canEdit={canEdit}
              />
            ) : (
              <Zones key={String(canEdit) + String(reset)} canEdit={canEdit} />
            )
          ) : section.id === "adminArea" ? (
            <Admin
              key={JSON.stringify(session.grants)}
              page={page}
              grants={session.grants}
              fresh={fresh}
              freshUntil={freshUntil}
              reset={reset}
            />
          ) : section.id === "deployments" ? (
            <Deployments path={page} overview={overview} />
          ) : (
            <Versions
              key={String(reset) + ":" + String(canEdit)}
              canEdit={canEdit}
              environments={overview?.data ?? []}
              canExport={hasRole(session.grants, "viewer", ["instance"])}
            />
          )}
        </main>
        {canEdit && (
          <DraftBar
            canEmergency={hasRole(session.grants, "admin")}
            management={management}
            onDiscard={() => {
              setReset((n) => n + 1);
            }}
          />
        )}
      </div>
    </div>
  );
}
