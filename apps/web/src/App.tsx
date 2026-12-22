import { ArrowRight20Regular } from "@fluentui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { IntlProvider } from "react-intl";
import { BrandMark, ConsoleShell, useText } from "./Console.js";
import { messages } from "./messages.js";
import {
  isAccessFailure,
  readSession,
  savePreferences,
  signOut,
  sessionKey,
  shownData,
  type Preferences,
  type Session,
} from "./session.js";

export function App() {
  const client = useQueryClient();
  const session = useQuery({
    queryKey: sessionKey,
    queryFn: ({ signal }) => readSession(signal),
    refetchInterval: 30000,
  });
  const refresh = () => client.invalidateQueries({ queryKey: sessionKey });
  const onAccessFailure = async (error: Error) => {
    if (isAccessFailure(error)) await refresh();
  };
  const save = useMutation({
    mutationFn: savePreferences,
    onSuccess: refresh,
    onError: onAccessFailure,
  });
  const logout = useMutation({
    mutationFn: signOut,
    // A failed read keeps the last Session, so drop it here.
    onSuccess: () => client.resetQueries({ queryKey: sessionKey }),
    onError: onAccessFailure,
  });
  const [guestLanguage, setGuestLanguage] = useState<Preferences["language"]>(
    () => (navigator.language.toLowerCase().startsWith("de") ? "de" : "en"),
  );
  const [guestTheme] = useState<Preferences["theme"]>(() =>
    matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  );
  const shown = shownData(session);
  const signedIn = shown?.status === "signed-in" ? shown : undefined;
  const language = signedIn?.preferences.language ?? guestLanguage;
  const theme = signedIn?.preferences.theme ?? guestTheme;
  useLayoutEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dataset.theme = theme;
  }, [language, theme]);
  const busy = save.isPending || logout.isPending;
  function requestLogout() {
    save.reset();
    logout.mutate();
  }
  return (
    <IntlProvider
      locale={language}
      messages={messages[language]}
      defaultLocale="en"
    >
      {signedIn ? (
        <ConsoleShell
          key={JSON.stringify(
            signedIn.grants.map((g) => [g.scope, g.role]).sort(),
          )}
          session={signedIn}
          busy={busy}
          onSave={(prefs) => {
            logout.reset();
            save.mutate(prefs);
          }}
          onLogout={requestLogout}
          feedback={
            <Feedback saveError={save.isError} logoutError={logout.isError} />
          }
        />
      ) : (
        <Gate
          session={shown}
          failed={session.isError && !shown}
          busy={busy || session.isFetching}
          logoutError={logout.isError}
          retry={() => {
            void session.refetch();
          }}
          onLogout={requestLogout}
          language={language}
          onLanguage={() => {
            setGuestLanguage(language === "en" ? "de" : "en");
          }}
        />
      )}
    </IntlProvider>
  );
}

function Feedback({
  saveError,
  logoutError,
}: {
  saveError: boolean;
  logoutError: boolean;
}) {
  const t = useText();
  if (!saveError && !logoutError) return null;
  return (
    <p className="feedback" role="alert">
      {t(logoutError ? "logoutFailure" : "saveFailure")}
    </p>
  );
}

function Gate({
  session,
  failed,
  retry,
  busy,
  logoutError,
  onLogout,
  language,
  onLanguage,
}: {
  session: Session | undefined;
  failed: boolean;
  retry: () => void;
  busy: boolean;
  logoutError: boolean;
  onLogout: () => void;
  language: Preferences["language"];
  onLanguage: () => void;
}) {
  const t = useText();
  const denied =
    !failed && session?.status === "no-access" ? session : undefined;
  return (
    <main className="gate">
      <header className="gate-header">
        <div className="gate-brand">
          <BrandMark />
          <span>nsgfw</span>
        </div>
        <button
          className="basic-button"
          type="button"
          disabled={busy}
          onClick={onLanguage}
        >
          {language === "en" ? "Deutsch" : "English"}
        </button>
      </header>
      <div className="gate-body">
        <div className="gate-panel">
          <h1>{denied ? t("accessRequired") : "nsgfw"}</h1>
          {failed ? (
            <>
              <p role="alert">{t("loadFailure")}</p>
              <button
                className="primary-button"
                type="button"
                onClick={retry}
                disabled={busy}
              >
                {t("retry")}
              </button>
            </>
          ) : denied ? (
            <>
              <p>{t("noRole", { name: denied.displayName })}</p>
              {denied.accessContact && (
                <dl className="contact">
                  <dt>{t("accessContact")}</dt>
                  <dd>{denied.accessContact}</dd>
                </dl>
              )}
              <button
                type="button"
                className="basic-button"
                disabled={busy}
                onClick={onLogout}
              >
                {t("signOut")}
              </button>
              <Feedback saveError={false} logoutError={logoutError} />
            </>
          ) : session?.status === "signed-out" ? (
            <>
              {session.recovery && (
                <p role="status">
                  {t(
                    session.recovery.since
                      ? "recoveryTitle"
                      : "recoveryChecking",
                  )}{" "}
                  {session.recovery.since && (
                    <time>
                      {new Date(session.recovery.since).toLocaleString(
                        language,
                      )}
                    </time>
                  )}{" "}
                  {session.recovery.reason} {t("recoveryAccess")}{" "}
                  {session.accessContact}
                </p>
              )}
              <p>
                {t(session.signInAvailable ? "signInPrompt" : "unconfigured")}
              </p>
              {session.signInAvailable && (
                <a className="primary-button" href="/auth/login">
                  {t("signIn")}
                  <ArrowRight20Regular aria-hidden="true" />
                </a>
              )}
            </>
          ) : (
            <p role="status">{t("loading")}</p>
          )}
        </div>
      </div>
    </main>
  );
}
