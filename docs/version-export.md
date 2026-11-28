# Version JSON format 1

In **Versions**, choose **JSON** on the row for the Version you want to keep. The same download is available to an authenticated principal with a Role in the Instance Scope at `GET /api/versions/{number}/export`. The current bootstrap grants this Scope to the signed-in InstanceAdmin.

A successful request returns HTTP 200, `application/json`, `Cache-Control: no-store` and an attachment named `nsgfw-v{number}.json`. The number is an integer from 0 through 2147483647. Invalid numbers return 400. A missing session returns 401, a session without the required Role returns 403 and a missing Version in the caller's Instance history returns 404.

## Document

This is a complete example for a new Instance before its first Commit or translation.

```json
{
  "format": 1,
  "version": 0,
  "engine": null,
  "commit": null,
  "rules": [],
  "folders": [],
  "placements": [],
  "objects": [],
  "zones": [],
  "instanceSettings": {},
  "generatedNsgs": null
}
```

| Field | Format 1 |
| --- | --- |
| `format` | Integer serialization format. A breaking change requires a new format number. Readers may ignore additive fields. |
| `version` | Global Version number in this Instance. V0 is the initial state. |
| `engine` | String identifying the translation engine that produced the Version, or `null` if unrecorded. |
| `commit` | Object with `setId` (Change set UUID), `revision` (integer), `actorId` (principal object ID), `actor` (display name), `committedAt` (UTC ISO 8601 timestamp), `description` and `ticket` (strings). An empty ticket is `""`. The object is `null` for Versions without a Commit header. |
| `rules` | Rules by stable ID. Each has `id`, `name`, `enabled`, `action` (`allow` or `deny`), `source`, `destination` and `service` (arrays of stable references), `owner` (`kind` and Entra `id`), `comment`, `ticketReference` and optional `expiryDate` (YYYY-MM-DD). Read evaluation order from `placements`. |
| `folders` | Folders in layout order, each with `id`, `name` and zero-based `position`. An empty Folder keeps its position. Versions produced before Folder support have an empty array. |
| `placements` | One entry per recorded Rule placement, in layout order. `ruleId` identifies the Rule, `position` is zero-based and `folderId` is a Folder ID or `null` for an ungrouped Rule. |
| `objects` | Stored Address and Service objects and groups by stable ID. Each has `id`, `name` and `kind`. An `ip` or `cidr` has `address` or `prefix`, with optional `vnetBinding`. A `subnet`, `vnet` or `serviceTag` carries `subnetId`, `vnetId` or `tag`. A `service` carries `protocol` and, for TCP/UDP, inclusive `ports` with `from` and `to`. An `addressGroup` or `serviceGroup` carries `members` as IDs. The fixed references `builtin:any-address` and `builtin:any-service` can appear without an object row. |
| `zones` | Zones by stable ID, with `id`, `name`, `environmentId`, `vnetId`, `subnetId`, `managedNsgId`, `prefixes` and `settings`. Zone settings carry `egressPosture`, `extraPrefixes` and the `inheritedDefaults` flags `inboundFromVirtualNetwork`, `outboundToVirtualNetwork` and `outboundToInternet`. |
| `instanceSettings` | Effective non-secret values recorded at this Commit, including defaults. See below. |
| `environmentSettings` | Per-Environment public settings at Commit, ordered by ID. Each record includes `id`, `name`, `scope`, `deploymentMode`, `nsgPattern`, `resourceGroupPattern`, `driftPollMinutes`, `flushConnection`, `automaticOverwrite` and `hitsWindowDays`. An empty list records that no Environments existed. Older Versions omit this field. |
| `generatedNsgs` | Stored translation targets. Each has `zoneId`, `managedNsgId` and `inbound` and `outbound` arrays of generated rules. `[]` means a recorded translation with no targets. `null` means the Version predates a recorded translation. |

Within one NSG and direction, use numeric `priority` to evaluate generated rules. Each carries its generated `name`, `access`, `protocol`, `source`, `destination`, `sourcePorts`, `destinationPorts` and `origin`. Sources and destinations are arrays of strings. Ports are `"*"`, an inclusive `{from,to}` range or an array of ranges. A Rule origin carries `{kind:"rule",ruleId}` and the generated rule also records its description and partition keys. A posture rule carries `{kind:"system",element}`. These are the outputs recorded for the Version, including the original names and priorities.

## Instance settings

| Keys | Values |
| --- | --- |
| `approvalLevel` | `none`, `approver` or `four-eyes` |
| `accessContact`, `publicOrigin`, `tenantId` | Access contact string, console HTTPS origin and Entra tenant ID |
| `toolClientId`, `toolSubnetIds` | Public client ID or `null`, and an array of subnet resource IDs |
| `deploymentToolPaths`, `additionalToolPaths` | Deployment-configured and operator-configured Tool paths at Commit. Each path records source and destination endpoints, protocol and port. An empty array records an empty configuration. Older Versions omit fields they did not record. |
| `internalAddressSpace` | IPv4 and IPv6 prefixes used by the engine |
| `managementPorts`, `fanOutThreshold` | Array of `{protocol,port}` with `tcp` or `udp` and an integer port, and the threshold count of Managed NSGs |
| `settleSeconds`, `privateEndpointSettleSeconds` | Settle times in whole seconds |
| `alertChannel` | `null` when unset. The public fields of an email channel are `kind:"email"` and `address`. A webhook has `kind:"webhook"`, `format` (`teams` or `json`) and its Key Vault `secretName`. |

An explicitly unset value remains JSON `null`. A setting absent from an older record stays absent, including in V0. For example, changing the Access contact between two Commits updates the next Version's export. Downloading the earlier Version still returns its original contact.

The exporter reads the selected PostgreSQL history, including stored legacy translations. It uses an allowlist for settings and structured fields. Credentials, credential paths, session tokens, webhook URLs and private key material stay outside the contract. The file contains policy, operator-entered text, principal identifiers and network topology. Store it with the access controls used for the Rule base.

For a recoverable copy of the Instance, follow the [backup and recovery runbook](runbooks/backup-recovery-exit.md). The MVP has no JSON import.
