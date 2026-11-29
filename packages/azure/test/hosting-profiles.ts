export function hostingArmBases(
  subscription: string,
  privateGroup: string,
  publicGroup: string,
) {
  if (
    privateGroup === publicGroup ||
    ![privateGroup, publicGroup].every((group) =>
      /^nsgfw-nightly-[a-z0-9-]+$/.test(group),
    )
  )
    throw new Error(
      "Hosting profiles require distinct protected resource groups",
    );
  const base = (group: string) =>
    `https://management.azure.com/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.App`;
  return { private: base(privateGroup), public: base(publicGroup) };
}
