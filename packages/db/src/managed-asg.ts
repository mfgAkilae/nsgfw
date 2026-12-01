import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely } from "kysely";
import type { RuleBase, Workload, Zone } from "@nsgfw/model";
import type {
  NetworkObservation,
  ObservedExternalAsg,
} from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import type { CoverageAccess } from "./coverage-access.js";
import { asgAutoAdoptEnabled } from "./member-adopt.js";

type Base = Pick<RuleBase, "addresses" | "zones">;
const key = (value: string) => value.toLowerCase();
const scope = (id: string) => id.split("/").slice(0, 3).join("/").toLowerCase();
type Candidate = {
  workload: Workload;
  namePattern: string;
  groupId: string;
  zones: string[];
};

/** Subscriptions where the tool can write Managed ASG membership: the nsgfw
 * ASG Writer role in ARM mode. In Terraform mode the repository pipeline
 * writes it, so a bootstrapped root of the subscription is the evidence
 * (ADR 0010), as for the pull request of any step. */
export async function readManagedAsgWriterScopes(
  db: Kysely<Database>,
  tenant: string,
) {
  const { rows } = await sql<{ id: string; scope: string }>`select e.id,p.scope
    from permission_check p join environment e on e.id=p.environment_id
    join environment_member m on m.environment_id=e.id and m.resource=lower(p.scope)
    where e.tenant_id=${tenant} and e.inventory='verified' and e.checked_at between clock_timestamp()-interval '24 hours' and clock_timestamp() and p.role='Writer'
      and p.asg_writer='{"missing":[],"unverified":[]}'::jsonb
    union select e.id,m.resource from environment e join environment_member m on m.environment_id=e.id
    where e.tenant_id=${tenant} and e.deployment_mode='Terraform' and e.inventory='verified' and e.checked_at between clock_timestamp()-interval '24 hours' and clock_timestamp()
      and m.resource like '/subscriptions/%' and coalesce((e.terraform_bootstrap_state->'completed') ? split_part(m.resource,'/',3),false)
    order by 1,2`.execute(db);
  return rows.map((row) => row.id + "|" + row.scope.toLowerCase());
}

/** Whether the access reads every address of a workload. Each call indexes
 * the Zones as they are then. */
export function workloadReader(zones: readonly Zone[], access: CoverageAccess) {
  let bySubnet: Map<string, Zone> | undefined;
  return (w: Workload) => {
    if (access.instance) return true;
    if (!bySubnet) {
      bySubnet = new Map();
      for (const z of zones)
        if (!bySubnet.has(key(z.subnetId))) bySubnet.set(key(z.subnetId), z);
    }
    const index = bySubnet;
    return w.addresses.every((c) =>
      access.canReadZone(
        index.get(key(c.subnetId)) ?? {
          id: "",
          environmentId: w.environmentId,
          vnetId: w.vnetId,
        },
      ),
    );
  };
}

export interface CatalogEnvironment {
  id: string;
  asg_pattern: string;
  resource_group_pattern: string;
  /** Terraform Environments refuse adoption in place (#201). */
  deployment_mode?: string;
  snapshot: NetworkObservation;
  subscriptions: string[];
}

export async function workloadCatalog(
  db: Kysely<Database>,
  tenant: string,
  zones: readonly Zone[],
) {
  const { rows } = await sql<CatalogEnvironment>`
    select e.id,e.asg_pattern,e.resource_group_pattern,e.deployment_mode,n.snapshot,
      array(select resource from environment_member where environment_id=e.id) as subscriptions
    from environment e join network_observation n on n.environment_id=e.id
    join inventory_poll p on p.environment_id=e.id and p.revision=e.revision and p.available
    where e.tenant_id=${tenant} and e.inventory='verified' and n.complete
      and n.snapshot->>'workloadCatalogComplete'='true' order by e.id`.execute(
    db,
  );
  return catalogOf(rows, zones);
}

/** The workload catalog of the observed Environments, in Environment order. */
export function catalogOf(
  rows: readonly CatalogEnvironment[],
  zones: readonly Zone[],
) {
  const zonesBySubnet = new Map<string, { index: number; name: string }[]>();
  zones.forEach((z, index) => {
    const zone = { index, name: z.name };
    const matched = zonesBySubnet.get(key(z.subnetId));
    if (matched) matched.push(zone);
    else zonesBySubnet.set(key(z.subnetId), [zone]);
  });
  const candidates = new Map<string, Candidate>();
  const occupied = new Set<string>();
  // An observation made before the reader recorded dual-stack members
  // cannot show that an ASG has none.
  const asgs = new Map<
    string,
    ObservedExternalAsg & { dualStackMemberIds?: string[]; terraform?: true }
  >();
  for (const row of rows) {
    const network = row.snapshot;
    const subscriptions = new Set(row.subscriptions);
    for (const asg of network.externalAsgs ?? []) {
      occupied.add(key(asg.id));
      if (subscriptions.has(scope(asg.id)))
        asgs.set(key(asg.id), {
          ...asg,
          ...(network.dualStackAsgMembers && {
            dualStackMemberIds: network.dualStackAsgMembers[asg.id] ?? [],
          }),
          ...(row.deployment_mode === "Terraform" && {
            terraform: true as const,
          }),
        });
    }
    const memberCounts = new Map<string, number>();
    for (const group of network.externalAsgs ?? [])
      for (const m of group.members)
        memberCounts.set(key(m.id), (memberCounts.get(key(m.id)) ?? 0) + 1);
    const nics = new Map(network.networkInterfaces.map((n) => [key(n.id), n]));
    const endpointNics = new Set(
      network.privateEndpoints.flatMap((e) => e.networkInterfaceIds.map(key)),
    );
    const subnetIndex = new Map(network.subnets.map((s) => [key(s.id), s]));
    const vnets = new Map(network.vnets.map((v) => [key(v.id), v]));
    function add(
      id: string,
      name: string,
      kind: Workload["kind"],
      ips: { subnetId: string; address: string }[],
      vmId?: string,
    ) {
      if (!ips.length || !subscriptions.has(scope(id))) return;
      const addresses = ips
        .map((c) => ({ subnetId: key(c.subnetId), address: c.address }))
        .sort(
          (a, b) =>
            a.subnetId.localeCompare(b.subnetId) ||
            a.address.localeCompare(b.address),
        );
      const subnets = addresses.map((c) => subnetIndex.get(c.subnetId));
      const subnet = subnets[0],
        vnet = subnet && vnets.get(key(subnet.vnetId));
      if (
        !subnet ||
        !vnet ||
        subnets.some((s) => !s || key(s.vnetId) !== key(vnet.id)) ||
        !subscriptions.has(scope(vnet.id))
      )
        return;
      const first = addresses[0];
      if (!first) return;
      const existingIpv4Asgs = memberCounts.get(key(id));
      const workload: Workload = {
        id: key(id),
        kind,
        name,
        environmentId: row.id,
        vnetId: key(vnet.id),
        ...(existingIpv4Asgs && { existingIpv4Asgs }),
        addresses: [first, ...addresses.slice(1)],
        ...(vmId && { vmId: key(vmId) }),
      };

      const names: Record<string, string> = {
        vnet: vnet.name,
        region: subnet.region,
        vnetResourceGroup: vnet.id.split("/")[4] ?? "",
        subscriptionName: network.naming?.subscriptions[scope(vnet.id)] ?? "",
      };
      const expand = (s: string) =>
        s.replace(/\{(\w+)\}/g, (token, k: string) => names[k] ?? token);
      const group = expand(row.resource_group_pattern);
      if (
        kind === "nic" &&
        (!group ||
          (row.resource_group_pattern.includes("{subscriptionName}") &&
            !names.subscriptionName))
      )
        return;
      candidates.set(workload.id, {
        workload,
        namePattern: expand(row.asg_pattern),
        groupId: scope(vnet.id) + "/resourceGroups/" + group,
        zones: [
          ...new Set(
            addresses.flatMap((c) => zonesBySubnet.get(c.subnetId) ?? []),
          ),
        ]
          .sort((a, b) => a.index - b.index)
          .map((z) => z.name),
      });
    }
    for (const n of nics.values()) {
      if (
        !n.scaleSet &&
        !n.privateEndpointId &&
        !endpointNics.has(key(n.id)) &&
        !key(n.id).includes("/virtualmachinescalesets/")
      )
        add(n.id, n.name, "nic", n.ipConfigurations, n.vmId);
    }
    for (const e of network.privateEndpoints) {
      const interfaces = e.networkInterfaceIds.map((id) => nics.get(key(id)));
      if (interfaces.every((n) => n !== undefined))
        add(
          e.id,
          e.id.split("/").at(-1) ?? e.id,
          "privateEndpoint",
          interfaces.flatMap((n) => n.ipConfigurations),
        );
    }
  }
  return { candidates, occupied, asgs };
}

// Resolve only identifiers from the request. Retained members keep their reviewed pins.
export async function bindWorkloads(
  db: Kysely<Database>,
  tenant: string,
  access: CoverageAccess,
  base: Base,
  id: string,
  input: unknown,
  retainedMembers: readonly Workload[] = [],
) {
  const old = base.addresses.find((o) => o.id === id);
  const previous = old?.kind === "managedAsg" ? old.workloads : [];
  if (!previous.every(workloadReader(base.zones, access)))
    return { status: 403 } as const;
  const switching =
    !!input &&
    typeof input === "object" &&
    (("adoptMemberChanges" in input &&
      input.adoptMemberChanges !== undefined &&
      !(old && "adoptMemberChanges" in old && old.adoptMemberChanges)) ||
      ("adoptAsgId" in input && input.adoptAsgId !== undefined));
  if (switching && !(await asgAutoAdoptEnabled(db)))
    return { status: 409, body: { code: "asgAutoAdoptDisabled" } } as const;
  if (
    !input ||
    typeof input !== "object" ||
    !("kind" in input) ||
    input.kind !== "managedAsg"
  )
    return { value: input } as const;
  const invalid = {
    status: 422,
    body: {
      errors: [{ code: "invalidField", params: { path: ["workloads"] } }],
    },
  } as const;
  if (
    !("workloads" in input) ||
    !Array.isArray(input.workloads) ||
    !("name" in input) ||
    typeof input.name !== "string"
  )
    return invalid;
  const retained = new Map(
    [...retainedMembers, ...previous].map((w) => [key(w.id), w]),
  );
  // The Object and Conflict editors may echo a previously displayed value.
  // Only a pin retained for this Object can select an alternate configuration.
  const variants = new Map<string, Workload[]>();
  for (const w of retainedMembers) {
    const matched = variants.get(key(w.id)) ?? [];
    matched.push(w);
    variants.set(key(w.id), matched);
  }
  for (const item of input.workloads as unknown[]) {
    if (
      !item ||
      typeof item !== "object" ||
      !("id" in item) ||
      typeof item.id !== "string"
    )
      continue;
    const trusted = variants
      .get(key(item.id))
      ?.find((w) => isDeepStrictEqual(item, w));
    if (trusted) retained.set(key(trusted.id), trusted);
  }
  const groups = new Map(
    [...retained.values()].flatMap((w) =>
      w.managedAsgId ? [[key(w.vnetId), w.managedAsgId] as const] : [],
    ),
  );
  // Only a reviewed pin marks an ASG as adopted in place. A member that
  // joins it later carries the mark too.
  const adoptedInPlace = new Set(
    [...retained.values()].flatMap((w) =>
      w.managedAsgId && w.adoptedInPlace ? [key(w.managedAsgId)] : [],
    ),
  );
  const used = new Set(
    base.addresses.flatMap((o) =>
      o.kind === "managedAsg" && o.id !== id
        ? o.workloads.flatMap((w) =>
            w.managedAsgId ? [key(w.managedAsgId)] : [],
          )
        : [],
    ),
  );
  let catalog: Awaited<ReturnType<typeof workloadCatalog>> | undefined;
  const selected = new Map<string, Workload>();
  const { adoptAsgId, ...value } = input as typeof input & {
    adoptAsgId?: unknown;
  };
  if (adoptAsgId !== undefined) {
    const refused = (code: string) =>
      ({
        status: 422,
        body: { errors: [{ code, params: { path: ["adoptAsgId"] } }] },
      }) as const;
    if (typeof adoptAsgId !== "string") return refused("invalidField");
    const asgId = key(adoptAsgId);
    catalog ??= await workloadCatalog(db, tenant, base.zones);
    const asg = catalog.asgs.get(asgId);
    if (!asg) return refused("unknownReference");
    // The repository pipeline only creates Managed ASGs (ADR 0010).
    if (asg.terraform) return refused("asgAdoptTerraform");
    // ADR 0006: the tool could never take a private endpoint or an IPv6 IP
    // configuration out again. A tagged ASG needs a Handover first.
    if (asg.owner !== undefined) return refused("asgTagged");
    if (asg.members.some((m) => m.privateEndpoint))
      return refused("asgPrivateEndpoint");
    if (!asg.dualStackMemberIds) return refused("asgIpv6Unverified");
    if (asg.ipv6OnlyMemberIds.length || asg.dualStackMemberIds.length)
      return refused("asgIpv6Configuration");
    if (!asg.members.length) return refused("asgWithoutMembers");
    if (used.has(asgId)) return invalid;
    for (const member of asg.members) {
      const candidate = catalog.candidates.get(key(member.id));
      if (candidate?.workload.kind !== "nic")
        return refused("asgMemberUnsupported");
      const { existingIpv4Asgs, ...w } = candidate.workload;
      if (groups.has(w.vnetId) && groups.get(w.vnetId) !== asgId)
        return invalid;
      groups.set(w.vnetId, asgId);
      // The ASG being adopted is one of the ASGs the interface already holds.
      const others = (existingIpv4Asgs ?? 1) - 1;
      selected.set(w.id, {
        ...w,
        ...(others > 0 && { existingIpv4Asgs: others }),
        managedAsgId: asgId,
        adoptedInPlace: true,
      });
    }
    adoptedInPlace.add(asgId);
  }
  const adopted = new Set(selected.keys());
  for (const item of input.workloads) {
    const memberId =
      typeof item === "string" ? item : (item as { id?: unknown } | null)?.id;
    if (typeof memberId === "string" && adopted.has(key(memberId))) continue;
    if (typeof memberId !== "string" || selected.has(key(memberId)))
      return invalid;
    const pinned = retained.get(key(memberId));
    if (pinned) {
      selected.set(pinned.id, pinned);
      continue;
    }
    catalog ??= await workloadCatalog(db, tenant, base.zones);
    const candidate = catalog.candidates.get(key(memberId));
    if (!candidate) return invalid;
    const w = candidate.workload;
    let managedAsgId = groups.get(w.vnetId);
    if (w.kind === "nic" && !managedAsgId) {
      const name = candidate.namePattern.replaceAll("{object}", () =>
        (input.name as string).replace(/[^a-z0-9._-]+/gi, "-"),
      );
      if (
        name.length > 80 ||
        !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_])?$/i.test(name)
      )
        return invalid;
      managedAsgId = key(
        candidate.groupId +
          "/providers/Microsoft.Network/applicationSecurityGroups/" +
          name,
      );
      if (
        catalog.occupied.has(managedAsgId) ||
        used.has(managedAsgId) ||
        [...groups.values()].includes(managedAsgId)
      )
        return invalid;
      groups.set(w.vnetId, managedAsgId);
    }
    selected.set(
      w.id,
      w.kind === "nic"
        ? {
            ...w,
            managedAsgId,
            ...(managedAsgId &&
              adoptedInPlace.has(key(managedAsgId)) && {
                adoptedInPlace: true as const,
              }),
          }
        : w,
    );
  }
  const groupOfVnet = new Map<string, string>();
  for (const w of selected.values()) {
    if (!w.managedAsgId) continue;
    const id = key(w.managedAsgId),
      vnet = key(w.vnetId),
      existing = groupOfVnet.get(vnet);
    if (used.has(id) || (existing && existing !== id)) return invalid;
    groupOfVnet.set(vnet, id);
  }
  return {
    value: {
      ...value,
      workloads: [...selected.values()].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    },
  } as const;
}
