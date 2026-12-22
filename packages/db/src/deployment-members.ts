import { sql, type Kysely, type RawBuilder } from "kysely";
import {
  memberStepStates,
  targetMembership,
  type ManagedAsgState,
  type MemberNic,
  type MemberState,
  type PlacementInventory,
  type ResourceWrite,
  type TranslationSnapshot,
} from "@nsgfw/engine";
import type { RuleBase } from "@nsgfw/model";
import type { ArmBaseline, ArmTarget } from "@nsgfw/model/environments";
import type { Database } from "./index.js";
import { workloadCatalog } from "./managed-asg.js";
import { scaleSetNic } from "./scale-set.js";
import { ruleBaseIntervals, versionEntities } from "./version-values.js";

export const memberWriteKinds = ["createAsg", "deleteAsg", "updateNic"];
const key = (id: string) => id.toLowerCase();
export type DeployedNic = MemberNic;

export type DeployedMemberRow = { arm_state?: ArmTarget | null } & (
  { kind: "asg"; value: ManagedAsgState } | { kind: "nic"; value: DeployedNic }
);
export type HeldMemberRow = DeployedMemberRow & {
  environment_id: string;
  resource_id: string;
};
type AdoptionCatalog = Pick<
  Awaited<ReturnType<typeof workloadCatalog>>,
  "asgs" | "candidates"
>;

const marker = "nsgfw-managed-by";
/** An ASG adopted in place counts as deployed with its members, but its
 * first Deployment still writes the marker onto it (ADR 0006). */
function adoptedAsg(row: DeployedMemberRow) {
  return (
    row.kind === "asg" &&
    row.arm_state?.kind === "asg" &&
    typeof row.arm_state.tags[marker] !== "string"
  );
}

/** The Managed ASGs and IPv4 memberships the tool has confirmed (ADR 0024).
 * A network interface row without Managed ASGs only records its last leave.
 * Earlier releases seeded scale-set interfaces, which no write can change. */
export function confirmedMembership(rows: readonly DeployedMemberRow[]) {
  return {
    asgs: rows.flatMap((r) => (r.kind === "asg" ? [r.value] : [])),
    members: rows.flatMap((r) =>
      r.kind === "nic" && r.value.asgs.length && !scaleSetNic(r.value.nicId)
        ? [r.value]
        : [],
    ),
    adopted: rows.flatMap((r) =>
      r.kind === "asg" && r.arm_state && adoptedAsg(r)
        ? [{ value: r.value, baseline: r.arm_state }]
        : [],
    ),
  };
}

export async function deployedMembership(db: Kysely<Database>, tenant: string) {
  const { rows } =
    await sql<DeployedMemberRow>`select d.kind,d.value,d.arm_state from deployed_member d
    join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} order by d.kind,d.resource_id`.execute(db);
  return confirmedMembership(rows);
}

/** The Environment that holds each subscription of the tenant. */
export async function subscriptionOwners(db: Kysely<Database>, tenant: string) {
  const { rows } = await sql<{
    id: string;
    environmentId: string;
  }>`select split_part(m.resource,'/',3) id,m.environment_id "environmentId" from environment_member m
    join environment e on e.id=m.environment_id
    where e.tenant_id=${tenant} and m.resource like '/subscriptions/%' order by 1`.execute(
    db,
  );
  return rows;
}

/** The Environment of a deployed_member row still holds its subscription.
 * The row of one that left stays for its return (migration 059), but the
 * Environment can neither read nor write that resource. */
export const readableMember = (row: string) =>
  sql<boolean>`exists(select from environment_member s where s.environment_id=${sql.ref(row + ".environment_id")}
    and s.resource='/subscriptions/'||lower(split_part(${sql.ref(row + ".resource_id")},'/',3)))`;

/** A pin keeps the Environment its member was picked in. After a re-home the
 * Zones of its VNet name the Environment that holds the subscription, and the
 * pin follows them. In a VNet without a Zone it follows the Deployed ASG.
 * Otherwise the pin still stands for its addresses, but its Managed ASG is
 * released, and so is a Deployed one there whose subscription left: their
 * Environment can no longer write them. */
export function currentPins(
  addresses: RuleBase["addresses"],
  zones: RuleBase["zones"],
  subscriptions: readonly { id: string; environmentId: string }[],
  deployed: readonly ManagedAsgState[],
) {
  const released = new Set<string>();
  if (!deployed.length && !addresses.some((o) => o.kind === "managedAsg"))
    return { addresses, released };
  const owners = new Map(subscriptions.map((s) => [s.id, s.environmentId]));
  const ownerOf = (id: string) => owners.get(key(id).split("/")[2] ?? "");
  const vnets = new Map<string, Set<string>>();
  for (const z of zones) {
    const environments = vnets.get(key(z.vnetId)) ?? new Set();
    vnets.set(key(z.vnetId), environments.add(z.environmentId));
  }
  // A pin that names the owner already claims the ASG for it, also before the
  // Deployed row moved there.
  const claimed = new Set(
    addresses.flatMap((o) =>
      o.kind === "managedAsg"
        ? o.workloads.flatMap((w) =>
            w.managedAsgId && ownerOf(w.vnetId) === w.environmentId
              ? [key(w.managedAsgId)]
              : [],
          )
        : [],
    ),
  );
  const held = new Set<string>();
  for (const asg of deployed)
    if (ownerOf(asg.id) === asg.environmentId || claimed.has(key(asg.id)))
      held.add(key(asg.id));
    else if (!vnets.has(key(asg.vnetId))) released.add(key(asg.id));
  const current = addresses.map((object) => {
    if (object.kind !== "managedAsg") return object;
    const workloads = object.workloads.map((w) => {
      const owner = ownerOf(w.vnetId);
      if (owner === w.environmentId) return w;
      const environments = vnets.get(key(w.vnetId));
      const follows = environments
        ? !!owner && environments.has(owner)
        : !!w.managedAsgId && held.has(key(w.managedAsgId));
      if (owner && follows) return { ...w, environmentId: owner };
      if (!environments && w.managedAsgId) released.add(key(w.managedAsgId));
      return w;
    });
    return workloads.some((w, i) => w !== object.workloads[i])
      ? { ...object, workloads }
      : object;
  });
  const moved = current.some((o, i) => o !== addresses[i]);
  return { addresses: moved ? current : addresses, released };
}

const adoptedInPlace = (addresses: RuleBase["addresses"]) =>
  new Set(
    addresses.flatMap((o) =>
      o.kind === "managedAsg"
        ? o.workloads.flatMap((w) =>
            w.adoptedInPlace && w.managedAsgId ? [key(w.managedAsgId)] : [],
          )
        : [],
    ),
  );
const heldAsgs = (held: readonly HeldMemberRow[]) =>
  new Set(held.flatMap((r) => (r.kind === "asg" ? [key(r.resource_id)] : [])));

/** Whether a pin marks an ASG of an ARM Environment as adopted in place that
 * the tool holds no row for. Only then does a seed need the workload
 * catalog. */
export function adoptsInPlace(
  addresses: RuleBase["addresses"],
  held: readonly HeldMemberRow[],
  armEnvironments: ReadonlySet<string>,
) {
  const known = heldAsgs(held);
  return addresses.some(
    (o) =>
      o.kind === "managedAsg" &&
      o.workloads.some(
        (w) =>
          w.adoptedInPlace &&
          w.managedAsgId !== undefined &&
          !known.has(key(w.managedAsgId)) &&
          armEnvironments.has(w.environmentId),
      ),
  );
}

/** ADR 0006: an ASG adopted in place already holds its IPv4 members. The rows
 * that count it and them as Deployed before its first Deployment plans, so
 * the plan neither creates the ASG nor joins those members again. An ASG
 * counts as adopted when a pin marks it so, the tool holds no row for it, and
 * the inventory shows it untagged with one of the Object's members, without
 * a private endpoint or an IPv6 IP configuration. A scale-set interface that
 * joined it since is no obstacle and gets no row: the tool never writes it,
 * and the Drift poll reports it. The seeded ARM state
 * expects no marker, so the first Deployment checks live that nobody tagged
 * the ASG before it writes the marker. A network interface row keeps the
 * Managed ASGs of its held row. */
export function adoptedAsgSeeds(
  addresses: RuleBase["addresses"],
  inventory: Pick<PlacementInventory, "subnets">,
  catalog: AdoptionCatalog,
  held: readonly HeldMemberRow[],
  armEnvironments: ReadonlySet<string>,
): HeldMemberRow[] {
  const adopted = adoptedInPlace(addresses);
  if (!adopted.size) return [];
  const target = targetMembership(addresses, inventory);
  const known = heldAsgs(held);
  const at = (environment: string, nic: string) => environment + "|" + key(nic);
  const nics = new Map(
    held.flatMap((r) =>
      r.kind === "nic"
        ? [[at(r.environment_id, r.resource_id), r] as const]
        : [],
    ),
  );
  const asgs: HeldMemberRow[] = [];
  const members = new Set<string>();
  for (const asg of target.asgs) {
    const id = key(asg.id);
    const observed = catalog.asgs.get(id);
    const writable = observed?.members.filter((m) => !scaleSetNic(m.id)) ?? [];
    const pinned = new Set(
      target.members.flatMap((m) =>
        m.asgs.some((g) => key(g) === id) ? [key(m.nicId)] : [],
      ),
    );
    if (
      !adopted.has(id) ||
      known.has(id) ||
      !armEnvironments.has(asg.environmentId) ||
      !observed ||
      observed.owner !== undefined ||
      !observed.dualStackMemberIds ||
      [...observed.ipv6OnlyMemberIds, ...observed.dualStackMemberIds].some(
        (nic) => !scaleSetNic(nic),
      ) ||
      writable.some((m) => m.privateEndpoint) ||
      !writable.some((m) => pinned.has(key(m.id)))
    )
      continue;
    asgs.push({
      environment_id: asg.environmentId,
      resource_id: asg.id,
      kind: "asg",
      value: asg,
      arm_state: {
        kind: "asg",
        location: asg.location,
        tags: { [marker]: null },
      },
    });
    const union = (ids: readonly string[]) =>
      [...new Set([...ids.map(key), id])].sort();
    for (const member of writable) {
      const nicId = key(member.id);
      const pin = target.members.find((m) => key(m.nicId) === nicId);
      const workload = catalog.candidates.get(nicId)?.workload;
      const row = nics.get(at(asg.environmentId, nicId));
      const prior = row?.kind === "nic" ? row : undefined;
      const state =
        prior?.arm_state?.kind === "nic" ? prior.arm_state : undefined;
      nics.set(at(asg.environmentId, nicId), {
        environment_id: asg.environmentId,
        resource_id: prior?.resource_id ?? nicId,
        kind: "nic",
        value: {
          nicId,
          environmentId: asg.environmentId,
          vnetId: key(pin?.vnetId ?? workload?.vnetId ?? asg.vnetId),
          ips: member.addresses
            .map((a) => a.address)
            .filter((ip) => !ip.includes(":")),
          asgs: union(prior?.value.asgs ?? []),
          region: pin?.region ?? prior?.value.region ?? asg.location,
        },
        arm_state: {
          kind: "nic",
          asgs: union(state?.asgs ?? []),
          managed: union(state?.managed ?? []),
        },
      });
      members.add(at(asg.environmentId, nicId));
    }
  }
  return [
    ...asgs,
    ...[...members].flatMap((k) => {
      const row = nics.get(k);
      return row ? [row] : [];
    }),
  ];
}

/** The tenant's member rows with the seeds of ASGs adopted in place. A
 * Preview and a Commit count them in memory: Commit roles may not write a
 * Deployed ARM state. */
export function withAdoptedSeeds(
  held: readonly HeldMemberRow[],
  seeds: readonly HeldMemberRow[],
) {
  const id = (r: HeldMemberRow) =>
    r.environment_id + "|" + r.kind + "|" + key(r.resource_id);
  const seeded = new Set(seeds.map(id));
  return [...held.filter((r) => !seeded.has(id(r))), ...seeds];
}

/** Before the first Deployment of an ASG adopted in place plans, the
 * deployment worker seeds it and its members as Deployed (adoptedAsgSeeds). */
export async function seedAdoptedAsgs(
  db: Kysely<Database>,
  tenant: string,
  version: number,
) {
  const stored = await db
    .selectFrom("version_translation")
    .select("inventory")
    .where("version", "=", version)
    .executeTakeFirst();
  if (!stored) return;
  const entities = await versionEntities(
    db,
    version,
    await ruleBaseIntervals(db),
  )
    .where((eb) =>
      eb.or([
        eb("kind", "=", "zone"),
        eb.and([
          eb("kind", "=", "address"),
          sql<boolean>`value->>'kind'='managedAsg'`,
        ]),
      ]),
    )
    .execute();
  const addresses = entities.flatMap((v) =>
    v.kind === "address" ? [v.value] : [],
  );
  if (!adoptedInPlace(addresses).size) return;
  const { rows: known } =
    await sql<HeldMemberRow>`select d.environment_id,d.resource_id,d.kind,d.value,d.arm_state
    from deployed_member d join environment e on e.id=d.environment_id
    where e.tenant_id=${tenant} and d.kind='asg'`.execute(db);
  const { rows: arm } = await sql<{
    id: string;
  }>`select id from environment where tenant_id=${tenant} and deployment_mode='ARM'`.execute(
    db,
  );
  const armEnvironments = new Set(arm.map((r) => r.id));
  if (!adoptsInPlace(addresses, known, armEnvironments)) return;
  const catalog = await workloadCatalog(
    db,
    tenant,
    entities.flatMap((v) => (v.kind === "zone" ? [v.value] : [])),
  );
  const seeds = (held: readonly HeldMemberRow[]) =>
    adoptedAsgSeeds(
      addresses,
      stored.inventory,
      catalog,
      held,
      armEnvironments,
    );
  const planned = seeds(known);
  if (!planned.length) return;
  const nics = planned.flatMap((r) => (r.kind === "nic" ? [r.value] : []));
  // Member steps of another Deployment can write these rows meanwhile.
  const { rows: locked } =
    await sql<HeldMemberRow>`select environment_id,resource_id,kind,value,arm_state from deployed_member
    where kind='nic' and (environment_id,lower(resource_id)) in
      (select * from unnest(${nics.map((n) => n.environmentId)}::uuid[],${nics.map((n) => n.nicId)}::text[]))
    order by environment_id,lower(resource_id) for update`.execute(db);
  for (const row of seeds([...known, ...locked]))
    if (row.kind === "asg")
      await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state)
        values(${row.environment_id},'asg',${row.resource_id},${JSON.stringify(row.value)}::jsonb,${JSON.stringify(row.arm_state)}::jsonb)
        on conflict do nothing`.execute(db);
    else
      await sql`insert into deployed_member(environment_id,kind,resource_id,value,arm_state,confirmed_at)
        values(${row.environment_id},'nic',${row.resource_id},${JSON.stringify(row.value)}::jsonb,${JSON.stringify(row.arm_state)}::jsonb,clock_timestamp())
        on conflict(environment_id,kind,resource_id) do update set value=excluded.value,arm_state=excluded.arm_state,confirmed_at=excluded.confirmed_at`.execute(
        db,
      );
}

/** An ASG adopted in place that ARM proves deleted before the tool marked
 * it (ResourceNotFound or ResourceGroupNotFound): the tool no longer holds
 * its seeded row, nor the memberships seeded with it or their Drift, since
 * Azure holds no membership of a deleted ASG. The next Deployment or Retry then creates it
 * with the marker and joins the pinned members. A write on it that may be
 * in flight keeps the rows. Returns the ASGs no longer held. */
export async function dropDeletedAdoptedAsgs(
  db: Kysely<Database>,
  environment: string,
  deleted: readonly string[],
) {
  if (!deleted.length) return [];
  const { rows } = await sql<{
    id: string;
  }>`delete from deployed_member m where m.environment_id=${environment} and m.kind='asg'
    and lower(m.resource_id)=any(${deleted.map(key)}::text[])
    and jsonb_typeof(m.arm_state->'tags'->${marker}) is distinct from 'string'
    and not exists(select from arm_resource_write w where w.environment_id=m.environment_id
      and lower(w.resource_id)=lower(m.resource_id) and w.status in ('inflight','uncertain'))
    returning lower(m.resource_id) id`.execute(db);
  const gone = rows.map((r) => r.id).sort();
  if (!gone.length) return gone;
  const without = (list: RawBuilder<unknown>) =>
    sql`(select coalesce(jsonb_agg(a order by a collate "C"),'[]'::jsonb)
      from jsonb_array_elements_text(coalesce(${list},'[]'::jsonb)) a where lower(a)<>all(${gone}::text[]))`;
  await sql`update deployed_member m set value=jsonb_set(m.value,'{asgs}',${without(sql`m.value->'asgs'`)}),
    arm_state=case when m.arm_state ? 'managed'
      then jsonb_set(jsonb_set(m.arm_state,'{asgs}',${without(sql`m.arm_state->'asgs'`)}),'{managed}',${without(sql`m.arm_state->'managed'`)})
      else jsonb_set(m.arm_state,'{asgs}',${without(sql`m.arm_state->'asgs'`)}) end,
    confirmed_at=clock_timestamp()
    where m.environment_id=${environment} and m.kind='nic' and exists(select from jsonb_array_elements_text(
      coalesce(m.value->'asgs','[]'::jsonb)||coalesce(m.arm_state->'asgs','[]'::jsonb)||coalesce(m.arm_state->'managed','[]'::jsonb)) a
      where lower(a)=any(${gone}::text[]))`.execute(db);
  await sql`delete from resource_drift where environment_id=${environment} and kind='asg' and resource_id=any(${gone}::text[])`.execute(
    db,
  );
  const fields = gone.flatMap((id) => [
    "applicationsecuritygroups/" + id,
    "ipv6applicationsecuritygroups/" + id,
  ]);
  const stale = sql`lower(f->>'field')=any(${fields}::text[])`;
  await sql`delete from resource_drift d where d.environment_id=${environment} and d.kind='nic'
    and exists(select from jsonb_array_elements(d.differences) f where ${stale})
    and not exists(select from jsonb_array_elements(d.differences) f where not ${stale})`.execute(
    db,
  );
  await sql`update resource_drift d set differences=(select jsonb_agg(f order by n)
      from jsonb_array_elements(d.differences) with ordinality e(f,n) where not ${stale}),
    baseline=case when d.baseline ? 'managed'
      then jsonb_set(jsonb_set(d.baseline,'{asgs}',${without(sql`d.baseline->'asgs'`)}),'{managed}',${without(sql`d.baseline->'managed'`)})
      else jsonb_set(d.baseline,'{asgs}',${without(sql`d.baseline->'asgs'`)}) end
    where d.environment_id=${environment} and d.kind='nic'
      and exists(select from jsonb_array_elements(d.differences) f where ${stale})`.execute(
    db,
  );
  return gone;
}

/** Target, Deployed value and dispatch baseline of one membership write.
 * The Managed ASGs of the interface's VNet are compared and written too, so
 * a membership someone added in Azure is Drift at Stage 2 (ADR 0022). An ASG
 * adopted in place is written against its adopted state (ADR 0006). */
export function memberWrite(
  write: ResourceWrite,
  instanceId: string,
  version: number,
  deployed: ReadonlyMap<string, DeployedNic>,
  target: ReadonlyMap<string, DeployedNic>,
  asgs: readonly { id: string; vnetId: string }[] = [],
  adopted: ReadonlyMap<string, ArmBaseline> = new Map(),
) {
  const markers = {
    "nsgfw-managed-by": instanceId,
    "nsgfw-version": String(version),
  };
  if (write.kind === "createAsg" || write.kind === "deleteAsg") {
    const asg = write.asg;
    if (!asg) throw new Error("Missing Managed ASG for " + write.id);
    const state: ArmTarget = {
      kind: "asg",
      location: asg.location,
      tags: { "nsgfw-managed-by": instanceId },
    };
    return write.kind === "createAsg"
      ? {
          environmentId: asg.environmentId,
          region: asg.location,
          target: { ...state, tags: markers } as ArmTarget,
          value: asg,
          // An ASG adopted in place exists already: the write adds the marker.
          baseline: adopted.get(key(asg.id)) ?? null,
        }
      : {
          environmentId: asg.environmentId,
          region: asg.location,
          target: null,
          value: null,
          baseline: adopted.get(key(asg.id)) ?? state,
        };
  }
  const member = write.member;
  if (!member) throw new Error("Missing membership for " + write.id);
  const id = key(member.value.nicId);
  const after = new Set(member.value.asgs.map(key));
  const before = new Set(after);
  for (const asg of member.join) before.delete(key(asg));
  for (const asg of member.leave) before.add(key(asg));
  const local = asgs.flatMap((a) =>
    key(a.vnetId) === key(member.value.vnetId) ? [key(a.id)] : [],
  );
  const managed = [...new Set([...before, ...after, ...local])].sort();
  const region = target.get(id)?.region ?? deployed.get(id)?.region ?? null;
  return {
    environmentId: member.value.environmentId,
    region,
    target: {
      kind: "nic",
      asgs: [...after].sort(),
      managed,
    } as ArmTarget,
    value: { ...member.value, region } satisfies DeployedNic,
    baseline: {
      kind: "nic",
      asgs: [...before].sort(),
      managed,
    } as ArmBaseline,
  };
}

/** The membership the Deployment of a Preview or Commit plans its member
 * writes with (deploymentInputs): the Deployed and target membership of the
 * Environments that run member steps, their Managed ASGs and the ASGs adopted
 * in place. */
export function plannedMembership(
  steps:
    | {
        environments: readonly string[];
        deployed: MemberState;
        released?: readonly string[];
      }
    | undefined,
  snapshot: Pick<TranslationSnapshot, "base" | "inventory">,
) {
  const states = steps
    ? memberStepStates(
        steps.deployed,
        snapshot.base.addresses,
        snapshot.inventory,
        new Set(steps.environments),
        new Map(),
        new Set(steps.released),
      )
    : {
        deployed: { asgs: [], members: [] },
        target: targetMembership(snapshot.base.addresses, snapshot.inventory),
      };
  return {
    deployed: states.deployed.members,
    target: states.target.members,
    asgs: [...states.deployed.asgs, ...states.target.asgs],
    adopted: new Map(
      steps?.deployed.adopted?.map((a) => [key(a.value.id), a.baseline]),
    ),
  };
}

/** Pre-check input of the membership writes a Preview or Commit plans. The
 * second write on a network interface expects the first one's result, so it
 * is checked as the final membership against the Deployed one: both managed
 * sets together, the first write's baseline and the second write's ASGs. */
export function memberPrecheckWrites(
  writes: readonly ResourceWrite[],
  instanceId: string,
  version: number,
  membership: {
    deployed: readonly DeployedNic[];
    target: readonly DeployedNic[];
    asgs?: readonly { id: string; vnetId: string }[];
    adopted?: ReadonlyMap<string, ArmBaseline>;
  },
) {
  const deployedNics = new Map(
    membership.deployed.map((m) => [key(m.nicId), m]),
  );
  const targetNics = new Map(membership.target.map((m) => [key(m.nicId), m]));
  const planned = new Map(
    writes.flatMap((w) =>
      memberWriteKinds.includes(w.kind)
        ? [
            [
              w.id,
              memberWrite(
                w,
                instanceId,
                version,
                deployedNics,
                targetNics,
                membership.asgs,
                membership.adopted,
              ),
            ] as const,
          ]
        : [],
    ),
  );
  const result = new Map<
    string,
    {
      environmentId: string;
      region: string | null;
      target: ArmTarget | null;
      previous: ArmBaseline | null;
    }
  >();
  for (const [id, member] of planned) {
    const first = id.startsWith("nic2:")
      ? planned.get("nic1:" + id.slice(5))
      : undefined;
    const { environmentId, region, target, baseline } = member;
    const previous = first?.baseline;
    if (target?.kind === "nic" && previous?.kind === "nic") {
      const managed = [
        ...new Set([...previous.managed, ...target.managed]),
      ].sort();
      result.set(id, {
        environmentId,
        region,
        target: { ...target, managed },
        previous: { ...previous, managed },
      });
    } else
      result.set(id, { environmentId, region, target, previous: baseline });
  }
  return result;
}
