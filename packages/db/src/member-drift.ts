import { sql, type Kysely, type RawBuilder } from "kysely";
import {
  MemberStepError,
  memberFlows,
  planWrites,
  type ManagedAsgState,
  type ResourceWrite,
  type WriteEdge,
  type WriteState,
} from "@nsgfw/engine";
import { parseAddress, parseCidr, type Zone } from "@nsgfw/model";
import type { DriftDifference } from "@nsgfw/model/deployments";
import type { ArmBaseline } from "@nsgfw/model/environments";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { memberBarrier } from "./arm-write-waits.js";
import { deployedPlanInputs } from "./deployment-plan.js";
import {
  deployedMembership,
  memberWrite,
  type DeployedNic,
} from "./deployment-members.js";
import { scaleSetNic, scaleSetNicRow } from "./scale-set.js";

type Db = Kysely<Database>;
const key = (id: string) => id.toLowerCase();

/** The network interface or Managed ASG a membership Drift is about. A
 * network interface that the tool never wrote has no Deployed row. */
export type MemberFacts =
  | (DeployedNic & {
      /** The tool never writes this interface: a private endpoint's or a
       * scale set's. The locks of migration 047 read this name. */
      privateEndpoint?: true;
      /** It belongs to a uniform scale set or an AKS node pool. */
      scaleSet?: true;
    })
  | ManagedAsgState;

/** The Deployed membership of a network interface, compared against every
 * Managed ASG of its VNet. Without a row it holds none of them. */
export function nicCheckpoint(
  env: RawBuilder<unknown>,
  state: RawBuilder<unknown>,
  vnet: RawBuilder<unknown>,
) {
  return sql`jsonb_build_object('kind','nic','asgs',coalesce(${state}->'asgs','[]'::jsonb),'managed',(
    select coalesce(jsonb_agg(u.a order by u.a collate "C"),'[]'::jsonb) from (
      select lower(x) a from jsonb_array_elements_text(coalesce(${state}->'managed','[]'::jsonb)) x
      union select lower(g.resource_id) from deployed_member g where g.environment_id=${env} and g.kind='asg'
        and lower(g.value->>'vnetId')=lower(${vnet})) u))`;
}

/** The checkpoint of a deployed_member row m. A scale-set interface that an
 * earlier release counted as Deployed holds no Managed ASG either. */
export const memberCheckpoint = sql`case m.kind when 'nic' then ${nicCheckpoint(sql`m.environment_id`, sql`(case when not ${scaleSetNicRow(sql`m.resource_id`)} then m.arm_state end)`, sql`m.value->>'vnetId'`)} else m.arm_state end`;

/** What the locks, the report and the plans know a scale-set interface by. */
export const scaleSetMarks = {
  privateEndpoint: true as const,
  scaleSet: true as const,
};

/** Drift row d of a Managed ASG adopted in place that the tool has not
 * marked yet. Its checkpoint expects no marker, and only a Handover takes
 * the ASG over (ADR 0006), so it has no Overwrite. */
export const unmarkedAsgDrift = sql<boolean>`(d.kind='asg' and jsonb_typeof(d.baseline->'tags'->'nsgfw-managed-by') is distinct from 'string')`;

/** The current checkpoint a membership Drift row d was measured against. */
export const memberDriftBaseline = sql`coalesce((select ${memberCheckpoint} from deployed_member m
    where m.environment_id=d.environment_id and m.kind=d.kind and lower(m.resource_id)=d.resource_id limit 1),
  case when d.kind='nic' then ${nicCheckpoint(sql`d.environment_id`, sql`null::jsonb`, sql`d.member->>'vnetId'`)} end)`;

function holds(prefixes: readonly string[], ip: string) {
  try {
    const address = parseAddress(ip);
    return prefixes.some((prefix) => {
      const [base, bits] = parseCidr(prefix);
      return base.kind() === address.kind() && address.match(base, bits);
    });
  } catch {
    return false;
  }
}

/** The Zones that decide about a membership Drift: those holding the network
 * interface, else every Zone of its VNet, where NSG rules reference the ASG. */
export function memberZones(
  zones: readonly Zone[],
  environmentId: string,
  member: Partial<MemberFacts> | null | undefined,
) {
  if (!member?.vnetId) return [];
  const vnet = member.vnetId;
  const local = zones.filter(
    (z) => z.environmentId === environmentId && key(z.vnetId) === key(vnet),
  );
  const ips = "ips" in member ? (member.ips ?? []) : [];
  const holding = local.filter((z) => ips.some((ip) => holds(z.prefixes, ip)));
  return holding.length ? holding : local;
}

/** The Zones whose prefixes hold an address. */
export function addressZones(zones: readonly Zone[], ip: string) {
  return zones.filter((z) => holds(z.prefixes, ip));
}

/** The Zones of a Drift row of any kind. */
export function driftZones(
  zones: readonly Zone[],
  row: {
    environmentId: string;
    resourceId: string;
    kind: string;
    member?: Partial<MemberFacts> | null;
  },
) {
  if (row.kind === "asg" || row.kind === "nic")
    return memberZones(zones, row.environmentId, row.member);
  const id = key(row.resourceId);
  return zones.filter(
    (z) =>
      z.environmentId === row.environmentId &&
      (key(z.managedNsgId) === id || key(z.subnetId) === id),
  );
}

/** Network interfaces whose IP configurations hold a Managed ASG in the
 * observed inventory, with the facts an Overwrite needs to take them out.
 * `ipv6` lists Managed ASGs only an IPv6 IP configuration holds. */
export function observedMembers(
  network: NetworkObservation,
  managed: ReadonlySet<string>,
  environmentId: string,
) {
  const subnets = new Map(network.subnets.map((s) => [key(s.id), s]));
  const nics = new Map(network.networkInterfaces.map((n) => [key(n.id), n]));
  const result = new Map<
    string,
    { asgs: string[]; ipv6: string[]; member: MemberFacts }
  >();
  function entry(
    raw: string,
    addresses: { subnetId: string; address: string; vnetId?: string }[],
    privateEndpoint?: boolean,
  ) {
    const id = key(raw);
    const found = result.get(id);
    if (found) return found;
    const configs = nics.get(id)?.ipConfigurations ?? addresses;
    const subnet = configs
      .map((c) => subnets.get(key(c.subnetId)))
      .find((s) => s !== undefined);
    const vnetId = subnet?.vnetId ?? addresses.find((a) => a.vnetId)?.vnetId;
    if (!vnetId) return;
    const created = {
      asgs: [],
      ipv6: [],
      member: {
        nicId: id,
        environmentId,
        vnetId: key(vnetId),
        ips: configs.map((c) => c.address).filter((ip) => !ip.includes(":")),
        asgs: [],
        region: subnet?.region ?? null,
        ...(privateEndpoint && { privateEndpoint: true as const }),
        ...(scaleSetNic(id) && scaleSetMarks),
      },
    };
    result.set(id, created);
    return created;
  }
  for (const asg of network.externalAsgs ?? []) {
    if (!managed.has(key(asg.id))) continue;
    for (const member of asg.members)
      entry(member.id, member.addresses, member.privateEndpoint)?.asgs.push(
        key(asg.id),
      );
    for (const id of asg.ipv6OnlyMemberIds)
      entry(id, [])?.ipv6.push(key(asg.id));
  }
  for (const found of result.values()) {
    found.asgs.sort();
    found.ipv6.sort();
  }
  return result;
}

export interface MemberOverwrite {
  id: string;
  environmentId: string;
  version: number;
  resourceId: string;
  kind: "asg" | "nic";
  baseline: ArmBaseline;
  differences: DriftDifference[];
  scopes: string[];
  member: MemberFacts | null;
  value: unknown;
  instance: string;
}
export interface PlannedOverwriteWrite {
  id: string;
  resource_id: string;
  kind: string;
  target: unknown;
  engine_value: unknown;
  previous_value: unknown;
  member_baseline: unknown;
  dependencies: unknown[];
  region: string | null;
}

/** The membership Drift of one network interface as the Drift poll keeps it. */
export interface MemberDrift {
  resourceId: string;
  baseline: ArmBaseline;
  differences: DriftDifference[];
  member: MemberFacts | null;
}
/** A network interface that Azure no longer has. */
export const deletedNic = (drift: Pick<MemberDrift, "differences">) =>
  drift.differences.some((d) => d.field === "resource");
const endpoint = (drift: MemberDrift) =>
  !!drift.member && "privateEndpoint" in drift.member;
/** Membership Drift an Overwrite can write back. A private endpoint, a
 * scale-set interface and a deleted network interface keep theirs (ADR 0006). */
export const restorable = (drift: MemberDrift) =>
  !deletedNic(drift) && !endpoint(drift);

/** Whether a membership Drift is about an ASG that an External ASG object
 * also references. Its Overwrite pauses until one of the Objects changes:
 * the automatic adoption of the External ASG would take back what it
 * restores (ADR 0006). */
export function touchesPairedAsg(
  drift: { kind?: string; resourceId: string; differences: DriftDifference[] },
  paired: ReadonlySet<string>,
) {
  if (drift.kind === "asg") return paired.has(key(drift.resourceId));
  return drift.differences.some((d) => {
    const asg = /^(?:ipv6A|a)pplicationSecurityGroups\/(.+)$/.exec(
      d.field,
    )?.[1];
    return asg !== undefined && paired.has(key(asg));
  });
}

/** The membership Drift of the network interfaces in one VNet, and whether
 * each row still matches its Deployed checkpoint. */
export async function vnetMemberDrift(db: Db, env: string, vnet: string) {
  return (
    await sql<MemberDrift & { current: boolean }>`
    select d.resource_id "resourceId",d.baseline,d.differences,d.member,${memberDriftBaseline}=d.baseline current
    from resource_drift d where d.environment_id=${env} and d.kind='nic' and lower(d.member->>'vnetId')=${key(vnet)}
    order by d.resource_id`.execute(db)
  ).rows;
}

/** NSG Drift, an unfinished write or another membership Overwrite in the
 * VNet holds a membership Overwrite (migration 047). */
export function memberOverwriteHeld(
  env: RawBuilder<unknown>,
  vnet: string,
  except: string | null = null,
) {
  return sql<boolean>`member_overwrite_lock(${env},${key(vnet)},${except}::uuid)`;
}

/** Membership Drift or a membership write in the VNet holds an NSG
 * Overwrite (migration 047). */
export function nsgOverwriteHeld(env: RawBuilder<unknown>, vnet: string) {
  return sql<boolean>`nsg_overwrite_lock(${env},${key(vnet)})`;
}

/** The Managed ASGs a membership Drift shows in Azure (ADR 0024 atoms) on
 * the IPv4 IP configurations, and those on an IPv6 IP configuration. A
 * Managed ASG on only some IPv4 IP configurations counts as the opposite
 * of the Deployed state, so the Overwrite writes it on all of them. */
function azureMembership(
  baseline: Extract<ArmBaseline, { kind: "nic" }>,
  differences: readonly DriftDifference[],
) {
  const asgs = new Set(baseline.asgs.map(key));
  const ipv6: string[] = [],
    partial: string[] = [];
  const ipv4Prefix = "applicationSecurityGroups/",
    ipv6Prefix = "ipv6ApplicationSecurityGroups/";
  for (const difference of differences) {
    if (difference.field.startsWith(ipv6Prefix)) {
      if (JSON.parse(difference.azure) === true)
        ipv6.push(key(difference.field.slice(ipv6Prefix.length)));
      continue;
    }
    if (!difference.field.startsWith(ipv4Prefix)) return null;
    const asg = key(difference.field.slice(ipv4Prefix.length));
    const azure: unknown = JSON.parse(difference.azure);
    if (azure === "partial") partial.push(asg);
    const held =
      azure === "partial"
        ? JSON.parse(difference.deployed) !== true
        : azure === true;
    if (held) asgs.add(asg);
    else asgs.delete(asg);
  }
  return { asgs: [...asgs].sort(), ipv6: ipv6.sort(), partial: partial.sort() };
}

/** Azure and Deployed membership of a VNet for an Overwrite: every open
 * membership Drift there forms the Azure state, the Deployed state is the
 * target. A private endpoint and a scale-set interface stay as Azure has
 * them; a deleted network interface is in neither. */
async function memberOverwriteStates(
  trx: Db,
  tenant: string,
  env: string,
  version: number,
  drifts: readonly MemberDrift[],
) {
  const {
    rows: [job],
  } = await sql<{
    plan: number;
  }>`select coalesce(plan_version,version) plan from arm_deployment where environment_id=${env} and version=${version}`.execute(
    trx,
  );
  if (!job) return "Incomplete write plan inputs.";
  const inputs = await deployedPlanInputs(trx, tenant, job.plan);
  // The Deployment plan leaves out a Managed ASG adopted in place until it
  // writes the marker. Its memberships are Deployed all the same.
  const planned = new Set((inputs.deployed.asgs ?? []).map((a) => key(a.id)));
  const adopted = (await deployedMembership(trx, tenant)).adopted
    .map((a) => a.value)
    .filter((a) => !planned.has(key(a.id)));
  const deployed: WriteState = {
    ...inputs.deployed,
    asgs: [...(inputs.deployed.asgs ?? []), ...adopted],
  };
  const managed = new Set((deployed.asgs ?? []).map((a) => key(a.id)));
  const current = new Map(
    (deployed.members ?? []).map((m) => [key(m.nicId), m as DeployedNic]),
  );
  const group = new Set(drifts.map((d) => key(d.resourceId)));
  const azure = new Map<string, DeployedNic>();
  const wanted = new Map<string, DeployedNic>();
  // What the first write of an interface expects beyond whole IPv4 membership.
  const extra = new Map<string, { ipv6: string[]; partial: string[] }>();
  for (const drift of drifts) {
    if (deletedNic(drift)) continue;
    const id = key(drift.resourceId);
    const facts = drift.member;
    if (drift.baseline.kind !== "nic" || !facts || !("nicId" in facts))
      return "Incomplete write plan inputs.";
    const actual = azureMembership(drift.baseline, drift.differences);
    if (!actual) return "Network interface missing.";
    const { privateEndpoint, ...nic } = {
      privateEndpoint: undefined,
      ...facts,
    };
    const member: DeployedNic = {
      ...nic,
      ...current.get(id),
      nicId: id,
      asgs: actual.asgs.filter((a) => managed.has(a)),
    };
    azure.set(id, member);
    const target = privateEndpoint ? member : current.get(id);
    if (target) wanted.set(id, target);
    if (!privateEndpoint && (actual.ipv6.length || actual.partial.length))
      extra.set(id, { ipv6: actual.ipv6, partial: actual.partial });
  }
  const others = (deployed.members ?? []).filter(
    (m) => !group.has(key(m.nicId)),
  );
  const source: WriteState = {
    ...deployed,
    members: [...others, ...azure.values()],
  };
  const target: WriteState = {
    ...deployed,
    members: [...others, ...wanted.values()],
  };
  return {
    plan: job.plan,
    deployed,
    facts: inputs.facts,
    azure,
    wanted,
    extra,
    source,
    target,
  };
}

/** The flows an Overwrite of the membership Drift of a VNet opens or closes. */
export async function memberOverwriteFlows(
  trx: Db,
  tenant: string,
  env: string,
  version: number,
  drifts: readonly MemberDrift[],
) {
  const states = await memberOverwriteStates(trx, tenant, env, version, drifts);
  if (typeof states === "string") return;
  try {
    return memberFlows(states.source, states.target, states.facts);
  } catch {
    return;
  }
}

/** ADR 0026 with ADR 0024: an Overwrite restores the Deployed membership of
 * every network interface with membership Drift in the VNet in one plan of
 * member steps. Atoms that only close go first; the others follow after the
 * Settle time. A Managed ASG on an IPv6 IP configuration leaves with the
 * first write of its interface (ADR 0006). A Managed ASG is put back with
 * one write, which opens nothing. */
export async function planMemberOverwrite(
  trx: Db,
  tenant: string,
  overwrite: MemberOverwrite,
  drifts: readonly MemberDrift[],
): Promise<PlannedOverwriteWrite[] | string> {
  const base = "overwrite/" + overwrite.id;
  if (overwrite.kind === "asg") {
    const asg = overwrite.value as ManagedAsgState | null;
    if (overwrite.baseline.kind !== "asg" || !asg)
      return "Incomplete write plan inputs.";
    if (typeof overwrite.baseline.tags["nsgfw-managed-by"] !== "string")
      return "Not overwritable: Managed ASG adopted in place without marker.";
    return [
      {
        id: base,
        resource_id: overwrite.resourceId,
        kind: "createAsg",
        target: overwrite.baseline,
        engine_value: asg,
        previous_value: asg,
        member_baseline: overwrite.baseline,
        dependencies: [],
        region: overwrite.baseline.location ?? asg.location,
      },
    ];
  }
  if (overwrite.baseline.kind !== "nic") return "Incomplete write plan inputs.";
  const facts = overwrite.member;
  if (!facts || !("nicId" in facts) || facts.privateEndpoint)
    return "Not adoptable or overwritable: private endpoint or scale-set member.";
  if (!drifts.some((d) => key(d.resourceId) === key(overwrite.resourceId)))
    return "Incomplete write plan inputs.";
  const states = await memberOverwriteStates(
    trx,
    tenant,
    overwrite.environmentId,
    overwrite.version,
    drifts,
  );
  if (typeof states === "string") return states;
  let plan: ReturnType<typeof planWrites>;
  try {
    plan = planWrites(states.source, states.target, states.facts);
  } catch (error) {
    return error instanceof MemberStepError
      ? "Not orderable."
      : "Incomplete write plan inputs.";
  }
  if (
    plan.writes.some(
      (w) => w.kind !== "updateNic" || !states.azure.has(key(w.resourceId)),
    )
  )
    return "Incomplete write plan inputs.";
  // The first write of an interface expects what Azure holds beyond whole
  // IPv4 membership. One without an IPv4 atom takes its IPv6 leave in a
  // write of its own, before every other write.
  type Extra = { ipv6: string[]; partial: string[] } | undefined;
  const ordered: { write: ResourceWrite; extra: Extra }[] = [];
  const pending = new Map(states.extra);
  for (const [nic, extra] of states.extra) {
    const member = states.azure.get(nic);
    if (!member || plan.writes.some((w) => key(w.resourceId) === nic)) continue;
    pending.delete(nic);
    ordered.push({
      write: {
        id: "ipv6/" + nic,
        kind: "updateNic",
        resourceId: nic,
        step: 1,
        member: { join: [], leave: [], value: member },
      },
      extra,
    });
  }
  for (const write of plan.writes) {
    const nic = key(write.resourceId);
    ordered.push({ write, extra: pending.get(nic) });
    pending.delete(nic);
  }
  if (!ordered.length) return "Incomplete write plan inputs.";
  const settings = await sql<{
    id: string;
    seconds: number;
  }>`select id,(value::text)::int as seconds from version_fact where kind='setting' and id in ('settleSeconds','privateEndpointSettleSeconds')
    and first_version<=${states.plan} and (end_version is null or end_version>${states.plan})`.execute(
    trx,
  );
  const seconds = new Map(settings.rows.map((s) => [s.id, s.seconds]));
  const settle = seconds.get("settleSeconds") ?? 10,
    privateSettle = seconds.get("privateEndpointSettleSeconds") ?? 30;
  const ids = new Map(
    ordered.map(({ write }, index) => [
      write.id,
      index === ordered.length - 1 ? base : base + "/" + String(index + 1),
    ]),
  );
  // A join waits for the Overwrite that puts its Managed ASG back.
  const { rows: recreated } = await sql<{
    id: string;
    resource: string;
  }>`select id,lower(resource_id) resource from arm_resource_write where environment_id=${overwrite.environmentId}
    and version=${overwrite.version} and kind='createAsg' and id like 'overwrite/%' and status in ('pending','inflight')`.execute(
    trx,
  );
  const previous = new Map<string, unknown>(states.azure);
  const wait = (
    id: string,
    edge: Pick<WriteEdge, "wait" | "crossings">,
  ): unknown => ({
    id,
    wait: edge.wait,
    crossings: edge.crossings,
    seconds:
      edge.wait === "succeeded"
        ? 0
        : edge.wait === "settle"
          ? settle
          : privateSettle,
  });
  const append = <K, T>(map: Map<K, T[]>, at: K, value: T) => {
    const list = map.get(at);
    if (list) list.push(value);
    else map.set(at, [value]);
  };
  const into = new Map<string, unknown[]>();
  for (const edge of plan.edges) {
    const id = ids.get(edge.before);
    if (id) append(into, edge.after, wait(id, edge));
  }
  // A member-step barrier is a row of the Overwrite too (issue 221). It
  // comes right before the first write after it.
  const order = new Map(ordered.map(({ write }, index) => [write.id, index]));
  const opened = new Map<number, PlannedOverwriteWrite[]>();
  plan.barriers.forEach((barrier, index) => {
    const id = base + "/barrier-" + String(index + 1);
    let first = ordered.length;
    for (const after of barrier.after) {
      first = Math.min(first, order.get(after) ?? first);
      append(into, after, wait(id, { wait: barrier.wait, crossings: [] }));
    }
    append(opened, first, {
      id,
      resource_id: id,
      kind: memberBarrier,
      target: null,
      engine_value: null,
      previous_value: null,
      member_baseline: null,
      dependencies: barrier.before.flatMap((before) => {
        const write = ids.get(before);
        return write ? [wait(write, { wait: "succeeded", crossings: [] })] : [];
      }),
      region: null,
    });
  });
  return ordered.flatMap(({ write, extra }, index) => {
    const nic = key(write.resourceId);
    const planned = memberWrite(
      write,
      overwrite.instance,
      overwrite.version,
      states.azure,
      states.wanted,
      states.deployed.asgs ?? [],
    );
    const dependencies = [...(into.get(write.id) ?? [])];
    for (const asg of write.member?.join ?? [])
      for (const prior of recreated)
        if (prior.resource === key(asg))
          dependencies.push({
            id: prior.id,
            wait: "succeeded",
            crossings: [],
            seconds: 0,
          });
    const row = {
      id: ids.get(write.id) ?? base,
      resource_id: nic,
      kind: write.kind,
      target: planned.target,
      engine_value: planned.value,
      previous_value: previous.get(nic) ?? null,
      member_baseline: {
        ...(planned.baseline as object),
        ...(extra?.ipv6.length ? { ipv6: extra.ipv6 } : {}),
        ...(extra?.partial.length ? { partial: extra.partial } : {}),
      },
      dependencies,
      region: planned.region ?? states.azure.get(nic)?.region ?? null,
    };
    previous.set(nic, planned.value);
    return [...(opened.get(index) ?? []), row];
  });
}
