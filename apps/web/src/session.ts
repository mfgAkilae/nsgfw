import {
  accessRoles,
  type AccessRole,
  type AccessGrant,
} from "@nsgfw/model/access";
import { QueryCache, QueryClient } from "@tanstack/react-query";
export const sessionKey = ["session"] as const;

export interface Preferences {
  language: "en" | "de";
  theme: "light" | "dark";
}

export interface RecoveryStatus {
  mode: "checking" | "recovery" | "normal";
  since: string | null;
  reason: string | null;
  checkedAt: string | null;
  checkComplete?: boolean;
  identityDecisionRequired?: boolean;
}
export type Session =
  | {
      status: "signed-out";
      signInAvailable: boolean;
      recovery?: RecoveryStatus;
      accessContact?: string;
    }
  | { status: "no-access"; displayName: string; accessContact: string }
  | {
      status: "signed-in";
      recovery?: RecoveryStatus;
      displayName: string;
      role: "InstanceAdmin" | AccessRole;
      grants: AccessGrant[];
      freshUntil: number | null;
      preferences: Preferences;
    };

export class SessionRequestError extends Error {
  constructor(readonly status: number) {
    super("Session request failed");
  }
}

export function isAccessFailure(error: Error) {
  return (
    error instanceof SessionRequestError && [401, 403].includes(error.status)
  );
}

/** What a view may show. A failed refetch keeps the last data on screen with
 * its unsaved input and open dialogs; only a lost access removes it. */
export function shownData<T>(query: {
  data: T | undefined;
  error: Error | null;
}) {
  return query.error && isAccessFailure(query.error) ? undefined : query.data;
}

/** A lost access drops the cached data, so that a later failure of another
 * kind cannot bring it back. Only a successful read does. */
export function createQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (isAccessFailure(error)) query.setState({ data: undefined });
      },
    }),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

export async function request(path: string, init: RequestInit) {
  const response = await fetch(path, {
    cache: "no-store",
    credentials: "same-origin",
    ...init,
  });
  if (!response.ok) throw new SessionRequestError(response.status);
  return response;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRecoveryStatus(value: unknown): value is RecoveryStatus {
  return (
    isRecord(value) &&
    (value.mode === "normal" ||
      value.mode === "checking" ||
      value.mode === "recovery") &&
    (value.checkComplete === undefined ||
      typeof value.checkComplete === "boolean") &&
    (value.identityDecisionRequired === undefined ||
      typeof value.identityDecisionRequired === "boolean") &&
    (value.since === null || typeof value.since === "string") &&
    (value.reason === null || typeof value.reason === "string") &&
    (value.checkedAt === null || typeof value.checkedAt === "string")
  );
}

function isPreferences(value: unknown): value is Preferences {
  return (
    isRecord(value) &&
    (value.language === "en" || value.language === "de") &&
    (value.theme === "light" || value.theme === "dark")
  );
}

export async function readSession(signal: AbortSignal): Promise<Session> {
  const response = await request("/api/session", { signal });
  const data: unknown = await response.json();
  if (isRecord(data)) {
    if (
      data.status === "signed-out" &&
      typeof data.signInAvailable === "boolean"
    )
      return {
        status: data.status,
        signInAvailable: data.signInAvailable,
        ...(typeof data.accessContact === "string" && {
          accessContact: data.accessContact,
        }),
        ...(isRecoveryStatus(data.recovery) && {
          recovery: data.recovery,
        }),
      };
    if (typeof data.displayName === "string") {
      if (data.status === "no-access" && typeof data.accessContact === "string")
        return {
          status: data.status,
          displayName: data.displayName,
          accessContact: data.accessContact,
        };
      if (
        data.status === "signed-in" &&
        (data.role === "InstanceAdmin" ||
          accessRoles.includes(data.role as AccessRole)) &&
        isPreferences(data.preferences)
      )
        return {
          status: data.status,
          displayName: data.displayName,
          ...(isRecoveryStatus(data.recovery) && {
            recovery: data.recovery,
          }),
          freshUntil:
            typeof data.freshUntil === "number" ? data.freshUntil : null,
          role: data.role as AccessRole | "InstanceAdmin",
          grants:
            data.role === "InstanceAdmin"
              ? [{ scope: "instance", role: "admin" }]
              : Array.isArray(data.grants)
                ? data.grants.filter(
                    (g: unknown): g is AccessGrant =>
                      isRecord(g) &&
                      typeof g.scope === "string" &&
                      accessRoles.includes(g.role as AccessRole),
                  )
                : [],
          preferences: data.preferences,
        };
    }
  }
  throw new Error("Invalid session response");
}

export async function savePreferences(preferences: Preferences) {
  await request("/api/preferences", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(preferences),
  });
}

export async function signOut() {
  await request("/auth/logout", { method: "POST" });
}
