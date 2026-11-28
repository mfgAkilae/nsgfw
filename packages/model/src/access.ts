export const accessRoles = ["viewer", "editor", "approver", "admin"] as const;
export type AccessRole = (typeof accessRoles)[number];
export type PrincipalKind = "user" | "group" | "servicePrincipal";
export type ScopeKind =
  "instance" | "environment" | "subscription" | "vnet" | "zone";
export interface ScopeNode {
  key: string;
  kind: ScopeKind;
  name: string;
  parent: string | null;
}
export interface AccessGrant {
  scope: string;
  role: AccessRole;
}
export interface Assignment extends AccessGrant {
  principalId: string;
  kind: PrincipalKind;
  assignedBy: string;
  assignedAt: string;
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
export function scopePath(nodes: ReadonlyMap<string, ScopeNode>, key: string) {
  const path: string[] = [];
  let node = nodes.get(key);
  while (node) {
    path.push(node.key);
    node = node.parent ? nodes.get(node.parent) : undefined;
  }
  return path;
}
export interface DirectoryPrincipal {
  id: string;
  name: string;
  kind: PrincipalKind;
}
