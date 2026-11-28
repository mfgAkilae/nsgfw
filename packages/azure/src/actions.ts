import roles from "./roles.json" with { type: "json" };

export type AzureRole = keyof typeof roles;
export const flowReaderCondition = roles["Flow Reader"].condition;

// Preserve the published control-plane lists used by Environment onboarding.
export const requiredActions = {
  Reader: Object.keys(roles.Reader.actions),
  Writer: Object.keys(roles.Writer.actions),
  "ASG Writer": Object.keys(roles["ASG Writer"].actions),
  "Flow Reader": Object.keys(roles["Flow Reader"].actions),
};

export function requiredDataActions(role: AzureRole) {
  return Object.keys(roles[role].dataActions);
}
