export const accessRoles = ["viewer", "editor", "approver", "admin"] as const;
export type AccessRole = (typeof accessRoles)[number];
export interface AccessGrant {
  scope: string;
  role: AccessRole;
}
export function atLeast(role: AccessRole, required: AccessRole) {
  return accessRoles.indexOf(role) >= accessRoles.indexOf(required);
}
export function hasRole(
  grants: readonly AccessGrant[],
  required: AccessRole,
  path?: readonly string[],
) {
  return grants.some(
    (g) => atLeast(g.role, required) && (!path || path.includes(g.scope)),
  );
}
