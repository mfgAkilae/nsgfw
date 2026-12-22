import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type JSONColumnType } from "kysely";
import {
  validateRuleBase,
  ruleBaseSchema,
  type Rule,
  type RuleBase,
  type Zone,
} from "@nsgfw/model";
import type { ObservedNsg, ZoneOnboardingInput } from "@nsgfw/model/inventory";
import type {
  ImportDecision,
  InventorySubnet,
  InventoryVnet,
  PlacementInventory,
} from "@nsgfw/engine";
import type { Database } from "./index.js";
import {
  filtersPrivateEndpoints,
  importNsgs,
  snapshotRules,
  snapshotPolicyRules,
} from "@nsgfw/engine";
import { canReuseRetiredNsg, retiredZones } from "./retired-zones.js";

export type RetainedNsg = Pick<
  Zone,
  "environmentId" | "subnetId" | "managedNsgId"
>;
export function sameRetainedNsg(a: RetainedNsg, b: RetainedNsg) {
  return (
    a.environmentId === b.environmentId &&
    a.subnetId.toLowerCase() === b.subnetId.toLowerCase() &&
    a.managedNsgId.toLowerCase() === b.managedNsgId.toLowerCase()
  );
}

export type Pins = {
  resolution?: import("./inventory-flags.js").FlagResolution;
  retainedNsg?: RetainedNsg;
  recoveryImport?: {
    owner: string;
    resourceId: string;
    since: string;
    revision: string;
  };
  import?: ImportDecision;
  subnet?: InventorySubnet;
  vnet?: InventoryVnet;
  applicationGatewayV2?: boolean;
};
export interface OnboardingTables {
  zone_operation: {
    set_id: string;
    revision: number;
    zone_id: string;
    verb: "onboard" | "reinstate" | "edit" | "remove";
    author_tenant: string;
    author_id: string;
    value: JSONColumnType<Zone>;
    pins: JSONColumnType<Pins>;
  };
  zone_pin_revision: {
    set_id: string;
    zone_id: string;
    revision: number;
    pins: JSONColumnType<Pins>;
  };
}

import { operationsAt } from "./effective-operations.js";
export async function zoneOperations(
  db: Kysely<Database>,
  setId: string,
  revision?: number,
) {
  const ops =
    revision === undefined
      ? sql`zone_operation`
      : operationsAt("zone_operation", setId, revision);
  const pins =
    revision === undefined
      ? sql`zone_pin_revision`
      : operationsAt("zone_pin_revision", setId, revision);
  const { rows } = await sql<{
    value: Zone;
    verb: OnboardingTables["zone_operation"]["verb"];
    pins: Pins;
    revision: number;
    author_id: string;
    author_tenant: string;
  }>`select o.verb,o.value,o.author_id,o.author_tenant,coalesce(p.pins,o.pins) pins,o.revision
    from ${ops} o left join lateral(select pins from ${pins} z where set_id=o.set_id and zone_id=o.zone_id
      order by revision desc limit 1) p on true where o.set_id=${setId} order by o.revision`.execute(
    db,
  );
  return rows.map((op) => {
    const { subnet, import: decision } = op.pins;
    // A refreshed Import derives the flags again from the changed NSG. No edit
    // is lost: settings open to an Author only once the Zone is committed.
    const inheritedDefaults = decision?.inheritedDefaults;
    return {
      ...op,
      value: {
        ...op.value,
        ...(subnet && { prefixes: [...subnet.prefixes] }),
        ...(inheritedDefaults && {
          settings: { ...op.value.settings, inheritedDefaults },
        }),
      },
    };
  });
}

export function pinnedInventory(
  base: PlacementInventory | undefined,
  zones: readonly Zone[],
  pins: Pins[],
): PlacementInventory {
  const inventory = base ?? {
    outsideZonePrefixes: [],
    applicationGatewayV2SubnetIds: [],
  };
  // Genesis may only have prefixes in its committed Zones. Preserve them when adding the first inventory subnet.
  const subnets =
    inventory.subnets ??
    zones.map((z) => ({
      id: z.subnetId,
      vnetId: z.vnetId,
      prefixes: z.prefixes,
    }));
  return {
    ...inventory,
    applicationGatewayV2SubnetIds: [
      ...new Set([
        ...inventory.applicationGatewayV2SubnetIds,
        ...pins.flatMap((p) =>
          p.applicationGatewayV2 && p.subnet ? [p.subnet.id] : [],
        ),
      ]),
    ],
    subnets: [
      ...new Map(
        [...subnets, ...pins.flatMap((p) => (p.subnet ? [p.subnet] : []))].map(
          (s) => [s.id.toLowerCase(), s],
        ),
      ).values(),
    ],
    vnets: [
      ...new Map(
        [
          ...(inventory.vnets ?? []),
          ...pins.flatMap((p) => (p.vnet ? [p.vnet] : [])),
        ].map((v) => [v.id.toLowerCase(), v]),
      ).values(),
    ],
  };
}

export function replayZones(
  committed: Zone[],
  operations: {
    verb: OnboardingTables["zone_operation"]["verb"];
    value: Zone;
  }[],
) {
  const zones = new Map(committed.map((z) => [z.id, z]));
  for (const op of operations) {
    if (op.verb === "remove") zones.delete(op.value.id);
    else zones.set(op.value.id, op.value);
  }
  return [...zones.values()];
}

/** Verify the exact selected recovery observation again inside the #74 draft transaction. */
export async function recoveryImportSource(
  db: Kysely<Database>,
  tenant: string,
  sessionHash: string,
  edit: Pick<
    ZoneOnboardingInput,
    | "environmentId"
    | "subnetId"
    | "recoverySince"
    | "recoveryResourceId"
    | "recoveryRevision"
  >,
) {
  const {
    environmentId,
    subnetId,
    recoverySince: since,
    recoveryResourceId: resourceId,
    recoveryRevision: revision,
  } = edit;
  if (!since || !resourceId || !revision) return;
  const {
    rows: [row],
  } = await sql<{
    owner: string;
    azure: {
      tags: Record<string, string>;
      properties: {
        securityRules: ObservedNsg["rules"];
        subnets: { id: string }[];
        networkInterfaces?: { id: string }[];
      };
    };
  }>`
    select i.id owner,d->'azure' azure from instance_recovery r
    join recovery_difference_snapshot s on s.recovery_since=r.since
    cross join nsgfw_instance i cross join lateral jsonb_array_elements(s.differences) d
    join auth_session a on a.session_hash=${sessionHash} and a.tenant_id=${tenant} and a.instance_admin and least(a.expires_at,a.idle_until)>statement_timestamp()
    where date_trunc('milliseconds',r.since)=${since}::timestamptz and not r.identity_pending and not r.check_pending and r.checked_at>now()-interval '24 hours'
    and d->>'environmentId'=${environmentId} and d->>'resourceId'=${resourceId} and d->>'revision'=${revision}
    and d->>'group'='unknown' and d->>'present'='true' and d->>'resolved'='false'
    and exists(select from environment_member m where m.environment_id=${environmentId} and lower(m.resource)=('/subscriptions/'||split_part(${resourceId},'/',3)))
    and lower(d#>>'{azure,type}')='microsoft.network/networksecuritygroups'
    and exists(select from jsonb_each_text(d#>'{azure,tags}') tag where lower(tag.key)='nsgfw-managed-by' and tag.value=i.id::text)
    and exists(select from jsonb_array_elements(d#>'{azure,properties,subnets}') sub where lower(sub->>'id')=lower(${subnetId}))
    and not exists(select from deployed_state where environment_id=${environmentId} and lower(resource_id)=${resourceId})
    and not exists(select from recovery_handover where environment_id=${environmentId} and confirmed_at is null)
    and not exists(select from recovery_difference_decision where environment_id=${environmentId} and recovery_since=r.since and revision=${revision})
    for share of r,s,a`.execute(db);
  if (!row || !Array.isArray(row.azure.properties.securityRules)) return;
  const properties = row.azure.properties;
  const expected = {
    recoveryMarkers: Object.fromEntries(
      Object.entries(row.azure.tags)
        .filter(([k]) =>
          ["nsgfw-managed-by", "nsgfw-zone", "nsgfw-version"].includes(
            k.toLowerCase(),
          ),
        )
        .map(([k, v]) => [k.toLowerCase(), v]),
    ),
    subnetIds: properties.subnets.map((s) => s.id.toLowerCase()).sort(),
    nicIds: (properties.networkInterfaces ?? [])
      .map((n) => n.id.toLowerCase())
      .sort(),
    rules: properties.securityRules
      .map(({ id, name, properties }) => ({ id, name, properties }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  return {
    pin: { owner: row.owner, resourceId, since, revision },
    matches: (snapshot: ObservedNsg | undefined) =>
      snapshot &&
      isDeepStrictEqual(expected, {
        recoveryMarkers: snapshot.recoveryMarkers,
        subnetIds: snapshot.subnetIds.map((s) => s.toLowerCase()).sort(),
        nicIds: snapshot.nicIds.map((n) => n.toLowerCase()).sort(),
        rules: [...snapshot.rules].sort((a, b) => a.id.localeCompare(b.id)),
      }),
  };
}

type Base = Omit<RuleBase, "internalAddressSpace">;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export async function onboardingCandidate(
  db: Kysely<Database>,
  tenant: string,
  environmentId: string,
  subnetId: string,
  inventory: PlacementInventory,
  retired: readonly Zone[],
  ownSubnets: readonly string[] = [],
  recoveryImport?: Pins["recoveryImport"],
) {
  if (ownSubnets.some((id) => same(id, subnetId))) return;
  const state = await db
    .selectFrom("environment")
    .innerJoin("network_observation", "environment_id", "environment.id")
    .where("environment.id", "=", environmentId)
    .where("tenant_id", "=", tenant)
    .where("complete", "=", true)
    .$if(!!recoveryImport, (q) =>
      q.where("next_read_at", ">", sql<Date>`statement_timestamp()`),
    )
    .select(["snapshot", "nsg_pattern", "resource_group_pattern"])
    .forShare("network_observation")
    .executeTakeFirst();
  const network = state?.snapshot,
    naming = network?.naming;
  const subnet = network?.subnets.find((s) => same(s.id, subnetId));
  const vnet = network?.vnets.find((v) => subnet && same(v.id, subnet.vnetId));
  if (
    !state ||
    !naming ||
    !subnet ||
    !vnet?.dnsServers ||
    subnet.reasons.length
  )
    return;
  // Resolve managed ownership before considering any observed NSG for import.
  const previous = retired.find((z) => same(z.subnetId, subnetId));
  if (
    recoveryImport &&
    (previous ||
      !subnet.nsgId ||
      !same(recoveryImport.resourceId, subnet.nsgId))
  )
    return;
  if (previous) {
    if (
      previous.environmentId !== environmentId ||
      !canReuseRetiredNsg(previous, subnet, network)
    )
      return;
  }
  if (
    subnet.nsgId &&
    !previous &&
    retired.some(
      (zone) => zone.managedNsgId.toLowerCase() === subnet.nsgId?.toLowerCase(),
    )
  )
    return;
  const instance =
    subnet.nsgId && !previous && !recoveryImport
      ? await db
          .selectFrom("nsgfw_instance")
          .select("id")
          .executeTakeFirstOrThrow()
      : undefined;
  const snapshot = previous
    ? undefined
    : recoveryImport
      ? network.managedNsgs?.find(
          (n) =>
            n.owner === recoveryImport.owner &&
            same(n.snapshot.id, recoveryImport.resourceId),
        )?.snapshot
      : (network.nsgs?.find((n) => subnet.nsgId && same(n.id, subnet.nsgId)) ??
        network.managedNsgs?.find(
          (n) =>
            instance &&
            !same(n.owner, instance.id) &&
            subnet.nsgId &&
            same(n.snapshot.id, subnet.nsgId),
        )?.snapshot);
  if (
    !previous &&
    subnet.nsgId &&
    (!snapshot || !snapshot.subnetIds.some((s) => same(s, subnet.id)))
  )
    return;
  const adopt =
    snapshot && snapshot.subnetIds.length === 1 && !snapshot.nicIds.length;
  const existingSubnet = inventory.subnets?.find((s) => same(s.id, subnet.id));
  const existingVnet = inventory.vnets?.find((v) => same(v.id, vnet.id));
  const recordedGateway = inventory.applicationGatewayV2SubnetIds.some((id) =>
    same(id, subnet.id),
  );
  // The Version owns existing facts. An observed gateway change makes this subnet
  // unsuitable for onboarding until the Version's platform requirements agree.
  if (
    existingSubnet &&
    recordedGateway !== Boolean(subnet.applicationGatewayV2)
  )
    return;
  const pins: Pins = recoveryImport ? { recoveryImport } : {};
  if (previous)
    pins.retainedNsg = {
      environmentId,
      subnetId: subnet.id,
      managedNsgId: previous.managedNsgId,
    };
  if (!existingSubnet) {
    if (subnet.applicationGatewayV2) pins.applicationGatewayV2 = true;
    const {
      id,
      vnetId,
      region,
      prefixes,
      privateEndpointNetworkPolicies,
      privateEndpointIps,
      asgUnsupported,
    } = subnet;
    pins.subnet = {
      id,
      vnetId,
      region,
      prefixes,
      privateEndpointNetworkPolicies,
      privateEndpointIps,
      ...(asgUnsupported !== undefined && { asgUnsupported }),
    };
  }
  if (!existingVnet?.dnsServers) {
    const { id, addressSpaces, peerings } = vnet;
    pins.vnet = {
      ...(existingVnet ?? { id, addressSpaces, peerings }),
      dnsServers: vnet.dnsServers,
    };
  }
  const scope = subnet.id.split("/").slice(0, 3).join("/");
  const sourceGroup = subnet.id.split("/").slice(0, 5).join("/");
  const group = naming.resourceGroups.find((g) => same(g, sourceGroup));
  if (!group) return;
  const subscriptionName = naming.subscriptions[scope.toLowerCase()];
  if (
    !adopt &&
    !previous &&
    state.resource_group_pattern.includes("{subscriptionName}") &&
    !subscriptionName
  )
    return;
  const substitutions: Record<string, string> = {
    vnet: vnet.name,
    subnet: subnet.name,
    region: subnet.region,
    vnetResourceGroup: group.split("/").at(-1) ?? "",
    subscriptionName: subscriptionName ?? "",
  };
  const expand = (pattern: string) =>
    pattern.replace(/\{(\w+)\}/g, (_, key: string) => substitutions[key] ?? "");
  const resourceGroup = previous
    ? previous.managedNsgId.split("/")[4]
    : adopt
      ? snapshot.id.split("/")[4]
      : expand(state.resource_group_pattern);
  if (!resourceGroup) return;
  const targetGroup = naming.resourceGroups.find((g) =>
    same(g, scope + "/resourceGroups/" + resourceGroup),
  );
  return {
    pins,
    subnet,
    gateway: recordedGateway || Boolean(pins.applicationGatewayV2),
    unfilteredEndpoints:
      Boolean(
        (existingSubnet ?? subnet).privateEndpointIps?.length ||
        inventory.privateEndpointSubnetIds?.some((id) => same(id, subnet.id)),
      ) && !filtersPrivateEndpoints(existingSubnet ?? subnet),
    prefixes: existingSubnet?.prefixes ?? subnet.prefixes,
    vnetName: vnet.name,
    dnsServers: existingVnet?.dnsServers ?? vnet.dnsServers,
    snapshot,
    disposition: adopt ? ("adopt" as const) : ("swap" as const),
    retainedNsgId: previous?.managedNsgId,
    nsgName: previous
      ? (previous.managedNsgId.split("/").at(-1) ?? "")
      : adopt
        ? snapshot.name
        : expand(state.nsg_pattern),
    resourceGroup,
    targetGroup,
    nsgIds: [
      ...naming.nsgIds,
      ...retired.map((resource) => resource.managedNsgId),
    ],
  };
}

type Candidate = NonNullable<Awaited<ReturnType<typeof onboardingCandidate>>>;
export function availableNsgId(
  candidate: Candidate,
  zones: readonly Zone[],
  name: string,
) {
  const { snapshot } = candidate;
  if (snapshot && candidate.disposition === "adopt")
    return name === snapshot.name &&
      !zones.some((z) => same(z.managedNsgId, snapshot.id))
      ? snapshot.id
      : undefined;
  if (!candidate.targetGroup) return;
  const id =
    candidate.targetGroup +
    "/providers/Microsoft.Network/networkSecurityGroups/" +
    name;
  if (candidate.retainedNsgId) {
    return same(candidate.retainedNsgId, id) &&
      !zones.some((z) => same(z.managedNsgId, id))
      ? candidate.retainedNsgId
      : undefined;
  }
  if (
    name.length > 80 ||
    /\s/.test(name) ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_])?$/i.test(name) ||
    candidate.nsgIds.some((n) => same(n, id)) ||
    zones.some((z) => same(z.managedNsgId, id))
  )
    return;
  return id;
}
export function proposalKey(candidate: Candidate, needsNsgName: boolean) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        candidate.subnet.id,
        candidate.pins,
        candidate.prefixes,
        candidate.dnsServers,
        candidate.retainedNsgId,
        candidate.nsgName,
        needsNsgName,
        candidate.targetGroup,
        candidate.snapshot,
        candidate.gateway,
        candidate.unfilteredEndpoints,
      ]),
    )
    .digest("base64url");
}

/** A historical Zone can retain its NSG. Only the Tool subnet exclusion applies
 * to reinstatement independently of the ordinary candidate association checks. */
export async function excludedToolSubnets(
  db: Kysely<Database>,
  tenant: string,
  zones: readonly Zone[],
  deployment: readonly string[],
) {
  const excluded = new Set(deployment.map((id) => id.toLowerCase()));
  if (!zones.length) return excluded;
  const observations = await db
    .selectFrom("network_observation")
    .innerJoin(
      "environment",
      "environment.id",
      "network_observation.environment_id",
    )
    .select("snapshot")
    .where("environment.tenant_id", "=", tenant)
    .where("environment.id", "in", [
      ...new Set(zones.map((z) => z.environmentId)),
    ])
    .orderBy("environment.id")
    .forShare("network_observation")
    .execute();
  for (const row of observations)
    for (const subnet of row.snapshot?.subnets ?? [])
      if (subnet.reasons.some((reason) => reason.code === "toolSubnet"))
        excluded.add(subnet.id.toLowerCase());
  return excluded;
}
/** The reviewed revision keeps its pins. A changed observation requires a new Preview before Commit. */
export async function refreshOnboardingPins(
  db: Kysely<Database>,
  tenant: string,
  version: number,
  source: {
    zones: Awaited<ReturnType<typeof zoneOperations>>;
    base: { zones: Zone[] };
    stored: { inventory: PlacementInventory } | null;
    imports: { zoneId: string; snapshot: NonNullable<Candidate["snapshot"]> }[];
  },
  ownSubnets: readonly string[] = [],
) {
  const pins: Pins[] = [];
  const updates: { zone_id: string; pins: string }[] = [];
  const reinstated = source.zones
    .filter((op) => op.verb === "reinstate")
    .map((op) => op.value);
  const excluded = await excludedToolSubnets(
    db,
    tenant,
    reinstated,
    ownSubnets,
  );
  if (reinstated.some((z) => excluded.has(z.subnetId.toLowerCase())))
    return "candidateUnavailable";
  if (!source.zones.some((op) => op.verb === "onboard")) return [];
  const retired = await retiredZones(db, tenant, version);
  for (const op of source.zones) {
    if (op.verb !== "onboard") continue;
    if (
      retired.some((z) => z.id === op.value.id) ||
      source.base.zones.some((z) => same(z.subnetId, op.value.subnetId))
    )
      return "candidateUnavailable";
    const candidate = await onboardingCandidate(
      db,
      tenant,
      op.value.environmentId,
      op.value.subnetId,
      pinnedInventory(source.stored?.inventory, source.base.zones, pins),
      retired,
      ownSubnets,
      op.pins.recoveryImport,
    );
    if (
      !candidate ||
      (op.pins.retainedNsg &&
        (!candidate.pins.retainedNsg ||
          !sameRetainedNsg(op.pins.retainedNsg, candidate.pins.retainedNsg))) ||
      availableNsgId(
        candidate,
        source.base.zones,
        op.value.managedNsgId.split("/").at(-1) ?? "",
      )?.toLowerCase() !== op.value.managedNsgId.toLowerCase() ||
      !isDeepStrictEqual(
        candidate.snapshot,
        source.imports.find((i) => i.zoneId === op.value.id)?.snapshot,
      ) ||
      (op.pins.import &&
        (op.pins.import.disposition !== candidate.disposition ||
          !isDeepStrictEqual(candidate.prefixes, op.value.prefixes)))
    )
      return "candidateUnavailable";
    if (op.pins.import) candidate.pins.import = op.pins.import;
    pins.push(candidate.pins);
    if (!isDeepStrictEqual(candidate.pins, op.pins))
      updates.push({
        zone_id: op.value.id,
        pins: JSON.stringify(candidate.pins),
      });
  }
  return updates;
}
/** Concurrent proposals for one subnet address the same Zone. A later onboarding
 * after removal gets a new identity. Only the stable ID is shared between drafts. */
export async function onboardingZoneId(
  db: Kysely<Database>,
  tenant: string,
  subnet: string,
) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([tenant, subnet.toLowerCase()])},0))`.execute(
    db,
  );
  const row = (
    await sql<{
      zone_id: string;
    }>`select o.zone_id from zone_operation o join change_set s on s.id=o.set_id
    where s.tenant_id=${tenant} and not s.discarded and lower(o.value->>\'subnetId\')=lower(${subnet}) and o.verb=\'onboard\'
      and not exists(select 1 from version_commit c where c.set_id=s.id)
      and not exists(select 1 from rule_base_value z where z.kind='zone' and z.id=o.zone_id)
    order by o.zone_id limit 1`.execute(db)
  ).rows[0];
  return row?.zone_id ?? randomUUID();
}

export function planOnboarding(
  candidate: Candidate,
  base: Base,
  input: ZoneOnboardingInput,
  author: string,
  zoneId: string,
  inventory: PlacementInventory,
  internalAddressSpace?: readonly string[],
  folderMembership?: Readonly<Record<string, string>>,
) {
  const { subnet, pins, resourceGroup, targetGroup } = candidate;
  if (!targetGroup)
    return {
      status: 422,
      body: { reason: "missingResourceGroup", resourceGroup },
    } as const;
  const patternId = availableNsgId(candidate, base.zones, candidate.nsgName);
  const managedNsgId = input.nsgName
    ? availableNsgId(candidate, base.zones, input.nsgName)
    : patternId;
  if (!managedNsgId || (patternId && !same(managedNsgId, patternId)))
    return { status: 422, body: { reason: "invalidNsgName" } } as const;
  if (base.zones.some((z) => same(z.name, input.name.trim())))
    return { status: 422, body: { reason: "zoneNameTaken" } } as const;
  const zone: Zone = {
    id: zoneId,
    name: input.name.trim(),
    subnetId: subnet.id,
    environmentId: input.environmentId,
    vnetId: subnet.vnetId,
    managedNsgId,
    prefixes: [...candidate.prefixes],
    settings: {
      egressPosture: input.egressPosture,
      extraPrefixes: [],
      inheritedDefaults: {
        inboundFromVirtualNetwork: false,
        outboundToVirtualNetwork: false,
        outboundToInternet: false,
      },
    },
  };
  const addresses: Base["addresses"] = [],
    services: Base["services"] = [];
  let rule: Rule | undefined;
  if (input.includeDns && candidate.dnsServers.length) {
    const destination = [...new Set(candidate.dnsServers)].map((address) => {
      const existing = base.addresses.find(
        (a) => a.kind === "ip" && !a.vnetBinding && a.address === address,
      );
      if (existing) return existing.id;
      const id = randomUUID();
      addresses.push({ kind: "ip", id, name: "DNS " + address, address });
      return id;
    });
    const service = (["udp", "tcp"] as const).map((protocol) => {
      const existing = base.services.find(
        (s) =>
          s.protocol === protocol && s.ports.from === 53 && s.ports.to === 53,
      );
      if (existing) return existing.id;
      const id = randomUUID();
      services.push({
        kind: "service",
        id,
        name: "DNS " + protocol.toUpperCase() + "/53",
        protocol,
        ports: { from: 53, to: 53 },
      });
      return id;
    });
    rule = {
      id: randomUUID(),
      name: zone.name + " DNS",
      source: [zone.id],
      destination,
      service,
      action: "allow",
      enabled: true,
      comment: "",
      ticketReference: "",
      owner: { kind: "user", id: author },
    };
  }
  const checked = validateRuleBase({
    ...base,
    zones: [...base.zones, zone],
    addresses: [...base.addresses, ...addresses],
    services: [...base.services, ...services],
    rules: rule ? [...base.rules, rule] : base.rules,
  });
  if (!checked.ok)
    return {
      status: 422,
      body: { reason: "zoneValidation", errors: checked.errors },
    } as const;
  let result = checked.data;
  const snapshot = candidate.snapshot;
  if (snapshot) {
    const rows = snapshotRules(snapshot);
    const effectiveRules = snapshot.asgMembers && snapshotPolicyRules(snapshot);
    const preserveBehaviour = input.preserveBehaviour ?? true;
    const mode = input.importMode ?? "import";
    const original = ruleBaseSchema.parse({
      ...checked.data,
      internalAddressSpace,
    });
    const run = (omitRuleIds: string[]) =>
      importNsgs(
        original,
        inventory,
        [
          {
            zoneId,
            nsg: { id: snapshot.id, rules: rows },
            ...(effectiveRules && { effectiveRules }),
            preserveDefaults: preserveBehaviour,
            omitRuleIds,
          },
        ],
        {
          owner: { kind: "user", id: author },
          ruleIds: randomUUID,
          objectIds: randomUUID,
          folders: new Map(Object.entries(folderMembership ?? {})),
        },
      );
    let mapped = run(mode === "import" ? [] : rows.map((r) => r.id));
    const blockers = mapped.notes.filter((n) => n.severity === "blocking");
    if (!mapped.ruleBase) {
      // Stage all supported rows. Review must explicitly resolve each omission.
      mapped = run(blockers.map((n) => n.origin.nsgRuleId));
    }
    if (!mapped.ruleBase) throw new Error("Unresolved Import mapping");
    result = mapped.ruleBase;
    const [defaults] = mapped.proposedDefaults;
    if (!defaults) throw new Error("Missing Import defaults");
    zone.settings.inheritedDefaults = defaults.flags;
    pins.import = {
      nsgId: snapshot.id,
      disposition: candidate.disposition,
      preserveBehaviour,
      mode,
      inheritedDefaults: defaults.flags,
      provenance: mapped.provenance,
      notes: [...blockers, ...mapped.notes],
      acknowledgments: [],
    };
  }
  return {
    status: 200,
    zone,
    pins,
    addresses: result.addresses.slice(base.addresses.length),
    services: result.services.slice(base.services.length),
    rules: result.rules,
    importedFolders: new Map(
      pins.import?.notes.flatMap((note) =>
        note.code === "insideFolder"
          ? [[note.ruleId, note.folderId] as const]
          : [],
      ),
    ),
  } as const;
}
