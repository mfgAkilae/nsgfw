# Flow evaluation

Pass the compiled NSGs for the Version you want to inspect, the initiating packet, and the Version's pinned VNet facts.

```ts
import {
  evaluateFlow,
  translateWithDiagnostics,
  ruleWarnings,
} from "@nsgfw/engine";

const { nsgs, ruleCosts } = translateWithDiagnostics(base, inventory);
const decision = evaluateFlow(
  nsgs,
  {
    source: { address: "10.1.1.4", managedNsgId: "nsg-web" },
    destination: { address: "10.1.3.4", managedNsgId: "nsg-db" },
    protocol: "tcp",
    port: 1433,
  },
  { scopes: base.zones, vnets: inventory.vnets },
);
const warnings = ruleWarnings(base, ruleCosts);
```

Supply the Managed NSG ID at each endpoint, including a Retired NSG's ID and actual rows for a retired subnet. Both IP addresses of a packet must belong to the same family. Explicit IDs distinguish overlapping address spaces. Omit the ID for an outside endpoint. `outbound` and `inbound` each report that side's verdict, or `null` when it has no NSG. A flow inside one Zone checks both directions. Every present side must allow the flow. Two outside endpoints give `noVerdict`.

NSG rules are evaluated by ascending priority, including platform exceptions, user Rules, Inherited defaults and egress posture. Each case preserves its NSG rule name, priority, access and origin. A Rule uses its immutable `origin.ruleId`. Posture uses `origin.element`. When a direction runs out of custom rules, Azure defaults apply. This includes outbound on Application Gateway v2. Evaluation describes Managed NSGs only. It excludes routing, NIC-level NSGs, admin rules and private endpoint filtering policy.

## Tag and ASG cases

Read a side's `cases` in order. The first case for which every membership in `when` holds decides. The last case has an empty `when` and covers the remaining possibilities. For example, an unresolved inbound allow from `VirtualNetwork` followed by deny-all yields an allow case conditional on the source address's membership and an unconditional deny fallback. If all reachable cases agree, the verdict is definitive even if different rows decide. Otherwise it is `dependsOnTag`. Facts are keyed by NSG, canonical IP address and lowercase tag. Both passes through the same NSG share each fact.

The engine takes only these pinned tag facts:

- `AzureLoadBalancer` matches 168.63.129.16. The IPv6 probe, where emitted, is a separate literal in the compiled platform exception.
- The NSG's own VNet address spaces and those of directly peered VNets with Connected status, virtual network access and whole-VNet coverage are inside `VirtualNetwork` and outside `Internet`. The design assumes the Internet exclusion for peers.
- Every other membership stays conditional. Public-looking IPs, RFC 1918 addresses, Extra prefixes, missing VNet spaces and a peer's peers establish no additional tag facts.

For an ASG partition, supply `asgIds` at the endpoint being matched. The list represents the pinned membership of that particular IPv4 IP configuration. An empty list proves absence. Missing membership raises an input error if a relevant ASG row could decide. ASG resource IDs compare case-insensitively. IPv6 never matches an ASG reference. An emitted IPv6 or cross-VNet IP fallback uses literal address matching.

## Rule warnings

Pass the complete `ruleCosts` from the same translation. Every finding has a stable `code`, `severity: "warning"` and `params`. Findings are advisory and leave the translation usable.

| Code                     | Parameters and meaning                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `writesNothing`          | `ruleId` for an enabled Rule whose final NSG rule count is zero                                          |
| `icmpOnDualStack`        | `ruleId` for an ICMP Service on a dual-stack Zone; Azure ICMPv6 matching is unconfirmed                  |
| `allowsEverything`       | `ruleId` for an allow with any on source, destination and service                                        |
| `internetManagementPort` | `ruleId` and matching `managementPorts` for an allow from any, either catch-all CIDR or the Internet tag |
| `manyManagedNsgs`        | `ruleId`, distinct `managedNsgCount` and the exceeded `threshold`                                        |
| `unusedObject`           | `objectId` for a stored Address object, Service object or group unreachable from every Rule              |

Selector warnings describe what an allow Rule declares. They include group membership, destination port ranges and transport protocol. Object usage starts at enabled and disabled Rules and follows nested groups. Zones and built-in selectors have no stored Object to mark. Both IPv4 and IPv6 catch-all CIDR objects count as Internet selectors.

Override defaults with `ruleWarnings(base, ruleCosts, { managementPorts: [{ protocol: "tcp", port: 22 }], fanOutThreshold: 50 })`. The default management ports are TCP 22, 3389, 5985 and 5986. The default threshold is 100 distinct Managed NSGs. A Rule landing on exactly the threshold raises no fan-out warning.

[Translation engine design](../../docs/design/translation-engine.md#evaluate-the-rule-base-evaluation-function) · [Pinned service-tag facts in ADR 0023](../../docs/adr/0023-writes-are-ordered-only-by-crossing-flows-with-a-settle-time.md)
