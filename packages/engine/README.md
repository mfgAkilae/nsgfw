# @nsgfw/engine

`translate(base, inventory)` takes a validated IPv4 `RuleBase` from `@nsgfw/model` and returns one Managed NSG per Zone in input Zone order. Each direction lists rules in first-match order. Both placements describe the initiating packet, and Azure tracks replies to an allowed connection.

Pass the Version's pinned facts as `PlacementInventory`:

- `applicationGatewayV2SubnetIds` lists Application Gateway v2 subnet IDs.
- `outsideZonePrefixes` lists known exceptions to inbound Zone filtering. Include a /32 for each private endpoint without inbound NSG filtering. Callers using the original two-field inventory also supply all unmanaged subnet prefixes here.
- `vnets` records each VNet's resource ID, address spaces and direct peerings. A VNet selector expands to its own address spaces and covers Zones in that VNet. Peering does not extend containment or a selected IP object's explicit VNet binding.
- `subnets` records each subnet's resource ID, parent VNet ID and prefixes. Supply the entire collection, including unmanaged subnets. Its prefixes drive Zone coverage, address expansion and the Intra-zone default. When the collection is omitted, direct Zones use their Rule base prefixes. An active VNet or subnet object requires its inventory record.

`resolveCoverage(base, inventory).coveredZoneIds(ids)` returns the Coverage of a selector list in input Zone order, independently of rule placement or egress posture.

A Zone's Extra prefixes count on both sides. The engine flattens Address groups, keeps only covering members on the local side and expands the complete selection on the other side. For example, a /16 that covers a /24 Zone retains its /16 value there. Service tags occupy separate rows and never place a Rule on a Zone themselves. Service groups expand to direct Services. Built-in any selects every address or every service, respectively. Disabled Rules skip resolution.

The standalone engine emits a row for each distinct selected Service and compatible pair of address partitions. Every user rule carries its immutable Rule ID in `origin.ruleId`. Protocol packing, stable names, priority retention and Azure limit validation are owned by #52. Enabled Inherited defaults require #53.

Run `pnpm build` and `pnpm exec vitest run --project unit packages/engine` at the repository root. The offline fixtures cover address placement and expansion from examples 1–4, the egress and frame rows from examples 5–6, the private endpoint exception from example 17 and Application Gateway v2. [Translation engine design](../../docs/design/translation-engine.md)
