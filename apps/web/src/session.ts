import {
  accessRoles,
  type AccessRole,
  type AccessGrant,
} from "@nsgfw/model/access";
export interface Preferences {
  language: "en" | "de";
  theme: "light" | "dark";
}

export type Session =
  | { status: "signed-out"; signInAvailable: boolean }
  | { status: "no-access"; displayName: string; accessContact: string }
  | {
      status: "signed-in";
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
      return { status: data.status, signInAvailable: data.signInAvailable };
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
