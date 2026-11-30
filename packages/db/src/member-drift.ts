import { sql, type Kysely, type RawBuilder } from "kysely";
import {
  MemberStepError,
  planWrites,
  type ManagedAsgState,
  type WriteState,
} from "@nsgfw/engine";
import { parseAddress, parseCidr, type Zone } from "@nsgfw/model";
import type { DriftDifference } from "@nsgfw/model/deployments";
import type { ArmBaseline } from "@nsgfw/model/environments";
import type { NetworkObservation } from "@nsgfw/model/inventory";
import type { Database } from "./index.js";
import { deployedPlanInputs } from "./deployment-plan.js";
import { memberWrite, type DeployedNic } from "./deployment-members.js";

type Db = Kysely<Database>;
const key = (id: string) => id.toLowerCase();

/** The network interface or Managed ASG a membership Drift is about. A
 * network interface that the tool never wrote has no Deployed row. */
export type MemberFacts =
  (DeployedNic & { privateEndpoint?: true }) | ManagedAsgState;

/** The Deployed membership of a network interface, compared against every
 * Managed ASG of its Environment. Without a row it holds none of them. */
export function nicCheckpoint(
  env: RawBuilder<unknown>,
  state: RawBuilder<unknown>,
) {
  return sql`jsonb_build_object('kind','nic','asgs',coalesce(${state}->'asgs','[]'::jsonb),'managed',(
    select coalesce(jsonb_agg(u.a order by u.a collate "C"),'[]'::jsonb) from (
      select lower(x) a from jsonb_array_elements_text(coalesce(${state}->'managed','[]'::jsonb)) x
      union select lower(g.resource_id) from deployed_member g where g.environment_id=${env} and g.kind='asg') u))`;
}

/** The checkpoint of a deployed_member row m. */
export const memberCheckpoint = sql`case m.kind when 'nic' then ${nicCheckpoint(sql`m.environment_id`, sql`m.arm_state`)} else m.arm_state end`;

/** The current checkpoint a membership Drift row d was measured against. */
export const memberDriftBaseline = sql`coalesce((select ${memberCheckpoint} from deployed_member m
    where m.environment_id=d.environment_id and m.kind=d.kind and lower(m.resource_id)=d.resource_id limit 1),
  case when d.kind='nic' then ${nicCheckpoint(sql`d.environment_id`, sql`null::jsonb`)} end)`;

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

/** Network interfaces whose IPv4 IP configurations hold a Managed ASG in the
 * observed inventory, with the facts an Overwrite needs to take them out. */
export function observedMembers(
  network: NetworkObservation,
  managed: ReadonlySet<string>,
  environmentId: string,
) {
  const subnets = new Map(network.subnets.map((s) => [key(s.id), s]));
  const nics = new Map(network.networkInterfaces.map((n) => [key(n.id), n]));
  const result = new Map<string, { asgs: string[]; member: MemberFacts }>();
  for (const asg of network.externalAsgs ?? []) {
    if (!managed.has(key(asg.id))) continue;
    for (const entry of asg.members) {
      const id = key(entry.id);
      let found = result.get(id);
      if (!found) {
        const configs = nics.get(id)?.ipConfigurations ?? entry.addresses;
        const subnet = configs
          .map((c) => subnets.get(key(c.subnetId)))
          .find((s) => s !== undefined);
        const vnetId =
          subnet?.vnetId ?? entry.addresses.find((a) => a.vnetId)?.vnetId;
        if (!vnetId) continue;
        found = {
          asgs: [],
          member: {
            nicId: id,
            environmentId,
            vnetId: key(vnetId),
            ips: configs
              .map((c) => c.address)
              .filter((ip) => !ip.includes(":")),
            asgs: [],
            region: subnet?.region ?? null,
            ...(entry.privateEndpoint && { privateEndpoint: true as const }),
          },
        };
        result.set(id, found);
      }
      found.asgs.push(key(asg.id));
    }
  }
  for (const entry of result.values()) entry.asgs.sort();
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
  kind: string;
  target: unknown;
  engine_value: unknown;
  previous_value: unknown;
  member_baseline: unknown;
  dependencies: unknown[];
  region: string | null;
}

/** The Managed ASGs a membership Drift shows in Azure (ADR 0024 atoms). */
function azureAsgs(
  baseline: Extract<ArmBaseline, { kind: "nic" }>,
  differences: readonly DriftDifference[],
) {
  const asgs = new Set(baseline.asgs.map(key));
  for (const difference of differences) {
    const prefix = "applicationSecurityGroups/";
    if (!difference.field.startsWith(prefix)) return null;
    const asg = key(difference.field.slice(prefix.length));
    if (JSON.parse(difference.azure) === false) asgs.delete(asg);
    else asgs.add(asg);
  }
  return [...asgs].sort();
}

/** ADR 0026 with ADR 0024: an Overwrite restores the Deployed membership of
 * one network interface in member steps. Atoms that only close go first;
 * the others follow after the Settle time. A Managed ASG is put back with
 * one write, which opens nothing. */
export async function planMemberOverwrite(
  trx: Db,
  tenant: string,
  overwrite: MemberOverwrite,
): Promise<PlannedOverwriteWrite[] | string> {
  const base = "overwrite/" + overwrite.id;
  if (overwrite.kind === "asg") {
    const asg = overwrite.value as ManagedAsgState | null;
    if (overwrite.baseline.kind !== "asg" || !asg)
      return "Incomplete write plan inputs.";
    return [
      {
        id: base,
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
  const baseline = overwrite.baseline;
  if (baseline.kind !== "nic") return "Incomplete write plan inputs.";
  const facts = overwrite.member;
  if (!facts || !("nicId" in facts) || facts.privateEndpoint)
    return "Not adoptable or overwritable: private endpoint member.";
  const actual = azureAsgs(baseline, overwrite.differences);
  if (!actual) return "Network interface missing.";
  const {
    rows: [job],
  } = await sql<{
    plan: number;
  }>`select coalesce(plan_version,version) plan from arm_deployment where environment_id=${overwrite.environmentId} and version=${overwrite.version}`.execute(
    trx,
  );
  if (!job) return "Incomplete write plan inputs.";
  const inputs = await deployedPlanInputs(trx, tenant, job.plan);
  const deployed = inputs.deployed;
  const nic = key(overwrite.resourceId);
  const managed = new Set((deployed.asgs ?? []).map((a) => key(a.id)));
  const current = (deployed.members ?? []).find((m) => key(m.nicId) === nic);
  const member: DeployedNic = {
    ...facts,
    ...current,
    nicId: nic,
    asgs: actual.filter((a) => managed.has(a)),
  };
  const others = (deployed.members ?? []).filter((m) => key(m.nicId) !== nic);
  const azure: WriteState = { ...deployed, members: [...others, member] };
  let plan: ReturnType<typeof planWrites>;
  try {
    plan = planWrites(azure, deployed, inputs.facts);
  } catch (error) {
    return error instanceof MemberStepError
      ? "Not orderable."
      : "Incomplete write plan inputs.";
  }
  if (
    !plan.writes.length ||
    plan.writes.some((w) => w.kind !== "updateNic" || key(w.resourceId) !== nic)
  )
    return "Incomplete write plan inputs.";
  const settings = await sql<{
    id: string;
    seconds: number;
  }>`select id,(value::text)::int as seconds from version_fact where kind='setting' and id in ('settleSeconds','privateEndpointSettleSeconds')
    and first_version<=${job.plan} and (end_version is null or end_version>${job.plan})`.execute(
    trx,
  );
  const seconds = new Map(settings.rows.map((s) => [s.id, s.seconds]));
  const settle = seconds.get("settleSeconds") ?? 10,
    privateSettle = seconds.get("privateEndpointSettleSeconds") ?? 30;
  const ids = new Map(
    plan.writes.map((w, index) => [
      w.id,
      index === plan.writes.length - 1 ? base : base + "/" + String(index + 1),
    ]),
  );
  const before = new Map([[nic, member]]);
  const after = new Map(
    (deployed.members ?? []).flatMap((m) =>
      key(m.nicId) === nic ? [[nic, m as DeployedNic] as const] : [],
    ),
  );
  // A join waits for the Overwrite that puts its Managed ASG back.
  const { rows: recreated } = await sql<{
    id: string;
    resource: string;
  }>`select id,lower(resource_id) resource from arm_resource_write where environment_id=${overwrite.environmentId}
    and version=${overwrite.version} and kind='createAsg' and id like 'overwrite/%' and status in ('pending','inflight')`.execute(
    trx,
  );
  let previous: unknown = member;
  return plan.writes.map((write) => {
    const planned = memberWrite(
      write,
      overwrite.instance,
      overwrite.version,
      before,
      after,
      deployed.asgs ?? [],
    );
    const dependencies: unknown[] = plan.edges.flatMap((edge) => {
      const id = ids.get(edge.before);
      return edge.after === write.id && id
        ? [
            {
              id,
              wait: edge.wait,
              crossings: edge.crossings,
              seconds:
                edge.wait === "succeeded"
                  ? 0
                  : edge.wait === "settle"
                    ? settle
                    : privateSettle,
            },
          ]
        : [];
    });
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
      kind: write.kind,
      target: planned.target,
      engine_value: planned.value,
      previous_value: previous,
      member_baseline: planned.baseline,
      dependencies,
      region: planned.region ?? facts.region ?? null,
    };
    previous = planned.value;
    return row;
  });
}
