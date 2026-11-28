# @nsgfw/model

Import `validateRuleBase` from `@nsgfw/model` in the console or server. Pass it an unknown JSON value. A successful result has `{ ok: true, data }` with a typed Rule base. A failed result has `{ ok: false, errors }`. Each error has a stable `code` and `params.path`, an array of field names and zero-based array indexes. Reference and uniqueness errors also have `params.value`. The caller owns localized messages. The exported Zod schemas support composition; use the validator at application boundaries.

## Data contract

- `rules` is ordered. Its index plus one gives the current Rule number. Its opaque ID survives a reorder. Each of `source`, `destination` and `service` is a positive OR-list with at least one ID. `owner` identifies an Entra user or group by ID. Expiry is an optional calendar date. Comment and ticket reference are required strings and may be empty.
- `addresses`, `services`, `serviceGroups` and `zones` share a reference namespace. Rule IDs have their own namespace. IDs and Zone names compare exactly. A Zone carries globally identifying resource IDs for its subnet and Managed NSG. Comparisons of these Azure resource IDs ignore case. The model treats inventory and Entra IDs as opaque. Inventory resolution and ID allocation across versions belong to callers.
- The library supplies the frozen `anyAddress` (all addresses of both families) and `anyService` (all protocols and ports). Reference their exported IDs directly. The editable arrays contain only user-defined entries. Address groups accept Zones, Address objects and acyclic nested Address groups. Service groups accept Service objects. An empty group represents an empty selection of members.
- An IP or CIDR can carry a nonempty `vnetBinding` list. Subnet objects reference unmanaged subnets. This increment accepts IPv4 addresses and network-aligned IPv4 prefixes for Address objects and Zones. Dual-stack objects and Zones follow in #119. Extra prefixes inside the same Zone's subnet are invalid. Overlapping another Zone is allowed. Resource discovery, Rule warnings and translation run outside this package.
- TCP and UDP use an inclusive destination port range from 0 through 65535. Equal endpoints select one port. The full range selects every port of that protocol. ICMP, ESP and AH have no port field.
- Each Zone records its subnet prefixes, Extra prefixes, Egress posture and three independent Inherited defaults flags. Omitted posture defaults to destination-enforced. Onboarding supplies the flags according to the previous NSG. The Intra-zone default always applies. Internal address space belongs to the Rule base and defaults to RFC 1918 plus IPv6 ULA. An explicit empty list is preserved.
- The JSON field names, string IDs and inclusive port representation are serialization choices for this increment. The model enforces protocol bounds without imposing size limits on an estate. ASG objects and Folder layout follow in their own increments.

## Checks

Run `pnpm test:unit` from the workspace root. For the runtime comparison, install Chromium with `pnpm exec playwright install chromium --only-shell` and run `pnpm --filter @nsgfw/model test:browser`. The test builds the package, loads its browser bundle in headless Chromium and compares the complete validation results with Node.
