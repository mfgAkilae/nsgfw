# @nsgfw/engine

`translate(base, inventory, previous?)` takes a validated `RuleBase` from `@nsgfw/model` and returns one Managed NSG per Zone, in input Zone order. Its `inbound` and `outbound` arrays are in first-match order. Both placements describe the initiating packet. Azure tracks replies to an allowed connection.

For the IPv4 Zone-to-Zone increment, each side of an enabled Rule selects Zones by ID. Zone prefixes and Extra prefixes form the address lists. A Rule selects direct Services or the built-in any Service. The engine groups Services by protocol and merges overlapping or adjacent destination port ranges. A single range retains the shape `{ from, to }`. Disjoint ranges form an ordered array and unrestricted ports use `"*"`. Source ports are unrestricted. Each generated user rule carries its immutable Rule ID in `origin.ruleId`. Frame rules carry the system posture element and its fixed NSG rule name.

Pass the Application Gateway v2 subnet IDs from the Version's inventory as `applicationGatewayV2SubnetIds`. In `outsideZonePrefixes`, include the IPv4 prefixes of unmanaged subnets in every known VNet and a /32 for each private endpoint without inbound NSG filtering. Empty lists describe an estate with neither exception. The engine uses only these supplied facts. For instance, with an unmanaged subnet overlapping the database Zone, an outbound deny for that Zone must stay on the source.

Pass the last committed Version as `previous`, an array of `{ managedNsgId, inbound, outbound }` records with `{ name, priority }` entries per direction. A previous `translate` result can be passed directly. Omitting it performs an initial translation. Each Rule's output carries its name, description and partition keys. [Naming and priority algorithm](../../docs/design/translation-engine.md#step-7-nsg-rule-names)

`translateWithDiagnostics` takes the same inputs and adds per-NSG usage, findings from 90% of a quota, Rule costs and the limits data version to the target NSGs. Both entry points throw `TranslationValidationError` on a quota breach, a name collision or an immutable Rule ID that produces an invalid Azure rule name. Its `findings` identify all affected NSGs and include the count, limit and largest contributing Rules for each quota breach. [Version 1 limits and sources](src/limits.v1.json)

Supply `inventory.privateEndpointSubnetIds` with every subnet that holds a private endpoint, including endpoints whose NSG policies are enabled. The legacy inventory defaults this list to empty. Onboarding and ASG membership planners can supply `inventory.projectedUsage` records with the affected Managed NSG, scope or resource ID, limit and projected total, including unmanaged usage.

Coverage and group expansion (#54) and additional posture behavior (#53) have separate entry points under development. This increment accepts direct IPv4 Zone endpoints. Translation skips disabled Rules before resolving their selections.

Run `pnpm build` and `pnpm exec vitest run --project unit packages/engine` at the repository root. The fixtures cover the placement and posture examples, the partition and priority tables in examples 2, 3, 7, 8 and 16, and the limits in Step 9. [Translation engine design](../../docs/design/translation-engine.md)
