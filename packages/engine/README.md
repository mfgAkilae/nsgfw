# @nsgfw/engine

`translate(base, inventory)` takes a validated IPv4 `RuleBase` from `@nsgfw/model` and returns one Managed NSG per Zone in input Zone order. Each direction lists rules in first-match order. Both placements describe the initiating packet, and Azure tracks replies to an allowed connection.

Pass the Version's pinned facts as `PlacementInventory`.

- `applicationGatewayV2SubnetIds` lists Application Gateway v2 subnet IDs.
- `outsideZonePrefixes` lists known exceptions to inbound Zone filtering. Include a /32 for each private endpoint without inbound NSG filtering. Callers using the original two-field inventory also supply all unmanaged subnet prefixes here.
- `vnets` records each VNet's resource ID, address spaces and direct peerings. A VNet selector expands to its own address spaces and covers Zones in that VNet. Peering does not extend containment or a selected IP object's explicit VNet binding.
- `subnets` records each subnet's resource ID, parent VNet ID and prefixes. Supply the entire collection, including unmanaged subnets. Its prefixes drive Zone coverage, address expansion and the Intra-zone default. When the collection is omitted, direct Zones use their Rule base prefixes. An active VNet or subnet object requires its inventory record.

`resolveCoverage(base, inventory).coveredZoneIds(ids)` returns the Coverage of a selector list in input Zone order, independently of rule placement or egress posture.

A Zone's Extra prefixes count on both sides. The engine flattens Address groups, keeps only covering members on the local side and expands the complete selection on the other side. For example, a /16 that covers a /24 Zone retains its /16 value there. Service tags occupy separate rows and never place a Rule on a Zone themselves. Service groups expand to direct Services. Built-in any selects every address or every service, respectively. Disabled Rules skip resolution.

The standalone engine emits a row for each distinct selected Service and compatible pair of address partitions. Every user rule carries its immutable Rule ID in `origin.ruleId`. Protocol packing, stable names, priority retention and Azure limit validation are owned by #52.

A destination-enforced Zone has outbound allows to the instance's Internal address space at 4094 (IPv4) and 4095 (IPv6). The model defaults this list to RFC 1918 and fc00::/7. An explicit empty list gives neither allow. A strict Zone retains its outbound Rules. Each Zone independently enables the inbound VirtualNetwork, outbound VirtualNetwork and outbound Internet Inherited defaults. In both directions a user Rule precedes the Intra-zone default, which in turn precedes the Inherited defaults.

For a subnet with private endpoints, also supply the subnet's ARM location as `region`, its `privateEndpointNetworkPolicies`, and all endpoint IPs as `privateEndpointIps`. The engine includes every unmanaged subnet in its outside-Zone check. It treats each private endpoint as unfiltered unless the subnet enables NSGs for endpoints and its region supports them. The regional exceptions are pinned with the documentation URL and date in [private-endpoints.ts](src/private-endpoints.ts). Where only the presence of endpoints is known, pass `privateEndpointSubnetIds`. Without sufficient filtering or endpoint IP facts, the engine keeps denies for the affected subnet.

After placement and packing, call `prepareEgress(internalAddressSpace, placements, inventory)` once. Each Zone contributes its effective prefixes (including Extra prefixes) and its inbound rows. For each source Zone call `effectiveOutbound(packedRows, zone, gateway, facts)` before assigning priorities. It retains the original packed rows in Rule base order. A deny needs inbound enforcement of its own Rule ID over the matching addresses in every overlapping Zone. This matters for bound objects where another Zone reuses the prefix. An internal allow stays when a later retained deny overlaps its source, destination, protocol and ports. Wildcards and service tags cannot prove containment. `frame(zone, prefixes, gateway, internalAddressSpace)` returns the fixed rows in each direction.

Run `pnpm build` and `pnpm exec vitest run --project unit packages/engine` at the repository root. The offline fixtures cover address placement and expansion from examples 1–4, the egress and frame rows from examples 5–6, the private endpoint exception from example 17 and Application Gateway v2. [Translation engine design](../../docs/design/translation-engine.md)
