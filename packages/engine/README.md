# @nsgfw/engine

`translate(base, inventory, previous?)` takes a validated `RuleBase` from `@nsgfw/model` and returns one Managed NSG per Zone in input Zone order. IPv4 and IPv6 prefixes occupy separate NSG rules. The built-in any Address object matches both families. Each direction lists rules in first-match order. Both placements describe the initiating packet, and Azure tracks replies to an allowed connection.

Pass the Version's pinned facts as `PlacementInventory`.

- `applicationGatewayV2SubnetIds` lists Application Gateway v2 subnet IDs.
- `outsideZonePrefixes` lists known exceptions to inbound Zone filtering. Include a host address (/32 or /128) for each private endpoint without inbound NSG filtering. Callers using the original two-field inventory also supply all unmanaged subnet prefixes here.
- `vnets` records each VNet's resource ID, address spaces and direct peerings. A VNet selector expands to its own address spaces and covers Zones in that VNet. Peering does not extend containment or a selected IP object's explicit VNet binding.
- `subnets` records each subnet's resource ID, parent VNet ID and prefixes. Supply the entire collection, including unmanaged subnets. Its prefixes drive Zone coverage, address expansion and the Intra-zone default. When the collection is omitted, direct Zones use their Rule base prefixes. An active VNet or subnet object requires its inventory record.

`resolveCoverage(base, inventory).coveredZoneIds(ids)` returns the Coverage of a selector list in input Zone order, independently of rule placement or egress posture.

A Zone's Extra prefixes count on both sides. The engine flattens Address groups, keeps only covering members on the local side and expands the complete selection on the other side. For example, a /16 that covers a /24 Zone retains its /16 value there. Service tags occupy separate rows and never place a Rule on a Zone themselves. Service groups expand to direct Services. Built-in any selects every address or every service, respectively. Disabled Rules skip resolution.

The engine groups expanded Services by protocol and merges overlapping or adjacent destination port ranges. A single range has the shape `{ from, to }`, disjoint ranges form an ordered array, and unrestricted ports use `"*"`. Each user rule retains its source Rule ID in `origin.ruleId`.

A destination-enforced Zone has outbound allows to the instance's Internal address space at 4094 (IPv4) and 4095 (IPv6). The model defaults this list to RFC 1918 and fc00::/7. An explicit empty list gives neither allow. A strict Zone retains its outbound Rules. Each Zone independently enables the inbound VirtualNetwork, outbound VirtualNetwork and outbound Internet Inherited defaults. In both directions a user Rule precedes the Intra-zone default, which in turn precedes the Inherited defaults.

For a subnet with private endpoints, also supply the subnet's ARM location as `region`, its `privateEndpointNetworkPolicies`, and all endpoint IPs as `privateEndpointIps`. The engine includes every unmanaged subnet in its outside-Zone check. It treats each private endpoint as unfiltered unless the subnet enables NSGs for endpoints and its region supports them. The regional exceptions are pinned with the documentation URL and date in [private-endpoints.ts](src/private-endpoints.ts). Where only the presence of endpoints is known, pass `privateEndpointSubnetIds`. Without sufficient filtering or endpoint IP facts, the engine keeps denies for the affected subnet.

After placement and packing, call `prepareEgress(internalAddressSpace, placements, inventory)` once. Each Zone contributes its effective prefixes (including Extra prefixes) and its inbound rows. For each source Zone call `effectiveOutbound(packedRows, zone, gateway, facts)` before assigning priorities. It retains the original packed rows in Rule base order. A deny needs inbound enforcement of its own Rule ID over the matching addresses in every overlapping Zone. This matters for bound objects where another Zone reuses the prefix. An internal allow stays when a later retained deny overlaps its source, destination, protocol and ports. Wildcards and service tags cannot prove containment. `frame(zone, prefixes, gateway, internalAddressSpace)` returns the fixed rows in each direction.

Pass the last committed Version as `previous`, an array of `{ managedNsgId, inbound, outbound }` records with `{ name, priority }` entries per direction. A previous `translate` result can be passed directly. Omitting it performs an initial translation. Each Rule's output carries its name, description and partition keys. [Naming and priority algorithm](../../docs/design/translation-engine.md#step-7-nsg-rule-names)

Engine 1.2.0 keeps existing IPv4 partition keys. Adding IPv6 prefixes adds sibling rows where both sides permit IPv6. For IPv6 literals with a dotted suffix, `::192.0.2.1` means `::c000:201`. Earlier translations treated this spelling as the IPv4-mapped address `::ffff:c000:201`. Use `::ffff:192.0.2.1` to select the mapped address explicitly.

`translateWithDiagnostics` takes the same inputs and adds per-NSG usage, findings from 90% of a quota, Rule costs and the limits data version to the target NSGs. Both entry points throw `TranslationValidationError` on a quota breach, a name collision or an immutable Rule ID that produces an invalid Azure rule name. Its `findings` identify all affected NSGs and include the count, limit and largest contributing Rules for each quota breach. [Version 1 limits and sources](src/limits.v1.json)

In generated names, uppercase ASCII letters in the Rule ID use an underscore followed by the lowercase letter. A literal underscore becomes two underscores. This preserves distinct resource names when Azure compares IDs case-insensitively.

When a subnet has recorded private endpoint IPs, its product limit applies regardless of its filtering policy. Compact inventories can supply the complete set of subnet IDs in `privateEndpointSubnetIds`. An empty set or a subnet's empty `privateEndpointIps` records confirmed absence. If a rule exceeds the product limit and endpoint presence is unknown, translation reports `missingPrivateEndpointInventory` for that rule. Resource and membership planners can supply `projectedUsage` including unmanaged usage.

### Incremental translation and Preview

`createTranslationSnapshot(base, inventory, previous?)` builds an immutable Version input for subsequent edits. Persist its engine version, Rule base, pinned inventory, NSGs, per-NSG usage and placement index together. The index includes outbound candidates that egress later elides. A Version from the same engine can reuse its NSGs and usage even when its placement index is missing. With a different or unknown engine version, translation rebuilds all active NSGs using the pinned rows for priority allocation. Preview compares the result with those stored rows and includes the Zones of changed resources alongside the Zones affected by the edits.

Engine 1.4.0 translates an unchanged Rule base to the same NSG rules as a full translation of 1.3.0. The incremental translation of 1.3.0 missed a source-side deny when one packed row of a destination left the Zones while another row already lay outside. The new version makes the upgrade rebuild every stored Version and propose the missing denies as a Re-translation.

`translateIncremental(previousSnapshot, base, inventory, movedRuleIds?)` returns the next `snapshot`, the `translatedNsgIds` in target Zone order, and the `preview`. Keep Version inputs immutable. For successive draft edits against one deployed Version, pass that same Version as `previousSnapshot` each time. For a sequence of committed Versions, pass each returned snapshot to the next call.

The Preview groups added, removed, changed and priority-only renumbered NSG rules by Managed NSG. It includes both sides of changes, each subnet association change, target limit counts per NSG and the Affected Zone IDs. `previewResources(before, after)` also accepts two existing `{ base, nsgs }` results for the resource diff alone.

For an inventory-only edit, the engine identifies selectors whose membership or destination coverage can change. The containment test runs per packed destination row, as Step 5 does, so a row that leaves the Zones changes the source Zones even when another row of the same Rule already lies outside. A disjoint unmanaged prefix skips Rule scope resolution entirely. An interval index serves overlap queries and retains the Zone ID for each matching range. Comparing two complete input snapshots still takes a pass over their records.

Run `node packages/engine/bench/incremental.mjs 1000 20000` after the build to measure a disjoint prefix, overlapping subnet, private endpoint and Rule rename. In one local Node 24 run with 20,000 Zones and 10,000 enabled Rules, the disjoint prefix took 202 ms and translated zero NSGs. The overlapping subnet took 281 ms and translated one. The overlapping endpoint and rename each translated two.

Approval uses the Rule base and pinned inventory on both sides of the edit. Supply the moved Rule IDs from the retained Change set operations for exact attribution. Two Versions alone cannot distinguish moving C ahead of A and B from moving A and B together after C. With snapshot data alone, the engine includes every Rule whose order relative to another surviving Rule reversed. Inserts and deletes preserve the relative order of their unchanged neighbours. [Approval by Affected Zones](../../docs/adr/0008-approval-by-affected-zones.md)

## Deployment write order

`planWrites(deployed, target, facts)` returns resource writes, their dependency edges and a valid grouping into parallel steps. Build the target with `versionWriteState(snapshot)`. Supply the actual content last written or adopted for the Deployed state, including each subnet's current NSG or an explicit `null` for an unattached subnet. Include a shared legacy NSG with `managed: false`. A Retired NSG remains in the target with its retirement policy.

The planner computes first-match decision changes over address ranges, source and destination port ranges, protocols and per-NSG tag membership. It intersects opposite changes on the outbound and inbound sides. Each Crossing-flow edge identifies the Zones and a packet that demonstrates the required order. For a new association or a swap, that edge attaches to the subnet write. An unreferenced NSG creation can run immediately. Cleanup deletions run last.

Each edge declares its wait. A resource dependency waits for `Succeeded`. A Crossing-flow edge also waits for the configured Settle time, with the private-endpoint setting when the closing Zone contains a private endpoint. If the graph contains a cycle, `WriteOrderError` carries the code `notOrderable`, the ordered cycle edges and their flow evidence. After a partially completed Deployment, call the planner again with the updated Deployed state.

Pass the Version's `pinnedVnets` and the last `observedVnets` for tag facts. A qualifying direct peering must appear in both. An unavailable peering observation leaves that tag membership open. Supply complete IPv4 addresses per ASG for policies with ASG selectors. The subnet inputs identify unfiltered private endpoints so their traffic contributes no crossing at that subnet. [Write order and Settle time](../../docs/adr/0023-writes-are-ordered-only-by-crossing-flows-with-a-settle-time.md)

Run `pnpm build` and `pnpm exec vitest run --project unit packages/engine` at the repository root. The fixtures cover the placement and posture examples, the partition and priority tables in examples 2, 3, 7, 8 and 16, the limits in Step 9 and the write orders in examples 11 and 19. [Translation engine design](../../docs/design/translation-engine.md)

See [Flow evaluation and Rule warnings](EVALUATION.md) for the first-match API, tag cases and instance settings.
