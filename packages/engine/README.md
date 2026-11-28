# @nsgfw/engine

`translate(base, inventory)` takes a validated `RuleBase` from `@nsgfw/model` and returns one Managed NSG per Zone, in input Zone order. Its `inbound` and `outbound` arrays are in first-match order. Both placements describe the initiating packet. Azure tracks replies to an allowed connection.

For the IPv4 Zone-to-Zone increment, each side of an enabled Rule selects Zones by ID. Zone prefixes and Extra prefixes form the address lists. A Rule selects one direct Service or the built-in any Service. Source ports are unrestricted. Each generated user rule carries its immutable Rule ID in `origin.ruleId`. Frame rules carry the system posture element and its fixed NSG rule name.

Pass the Application Gateway v2 subnet IDs from the Version's inventory as `applicationGatewayV2SubnetIds`. In `outsideZonePrefixes`, include the IPv4 prefixes of unmanaged subnets in every known VNet and a /32 for each private endpoint without inbound NSG filtering. Empty lists describe an estate with neither exception. The engine uses only these supplied facts. For instance, with an unmanaged subnet overlapping the database Zone, an outbound deny for that Zone must stay on the source.

The returned priorities describe a first translation. Stable names, priority retention, packing and Azure limit validation follow in #52. Enabled Inherited defaults (#53), Address objects and groups (#54), and selections requiring Service packing or group expansion raise a `RangeError` until supported. Translation skips disabled Rules before resolving their selections.

Run `pnpm build` and `pnpm exec vitest run --project unit packages/engine` at the repository root. The fixtures cover the strict and destination-enforced rows of worked example 5, the mandatory frame bands of example 6, the endpoint exception in example 17 and the Application Gateway v2 exception in step 6. [Translation engine design](../../docs/design/translation-engine.md)
