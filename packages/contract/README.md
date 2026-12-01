# Terraform Data contract

`renderDataContracts(target)` returns a map of repository-relative paths to JSON strings. Supply the complete desired resources for each root at the selected Version or Deployment step. Write each value as UTF-8 without a BOM. The file uses two-space indentation, LF line endings and a final newline. Identical target inputs produce identical bytes, including when callers enumerate roots, resources, rules, ports or addresses in a different order.

Place [nsgfw.tf](hcl/nsgfw.tf) and the generated `nsgfw.contract.json` in the same Terraform root module. The operator configures the backend, credentials, provider instances and provider lock file in that root. The default HCL requires Terraform or OpenTofu with support for `for_each` imports and uses AzAPI 2.x and azurerm 4.x or 5.x. For custom HCL, keep the resource dependencies and update semantics below. The package ships the generator and the default HCL.

## File format

| Field                       | Meaning                                                                                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contractVersion`           | Integer schema version, currently `1`. The default HCL rejects unknown versions during planning.                                                                                                                                                                   |
| `revision`, `engineVersion` | Opaque Deployment target revision and translation engine version. An unchanged resource keeps its content Version marker when a step or retry changes the revision.                                                                                                |
| `nsgs`                      | Entries keyed by lowercase NSG ARM ID. Each contains `name`, `resourceGroupId`, `location`, `flushConnection`, `tags` and the complete ARM `securityRules` array. The array lists inbound rules and then outbound rules in ascending priority order per direction. |
| `subnetAssociations`        | Entries keyed by lowercase subnet ARM ID. `subnetId` and `vnetId` identify the subnet and its parent. `nsgKey` points to the target NSG in this root.                                                                                                              |
| `asgs`                      | Managed ASGs keyed by lowercase ARM ID with `name`, `resourceGroupId`, `resourceGroupName`, `location` and `tags`.                                                                                                                                                 |
| `asgMemberships`            | Entries keyed by lowercase NIC ARM ID, a pipe and lowercase ASG ARM ID. Each contains `networkInterfaceId` and `asgKey`.                                                                                                                                           |
| `imports`                   | Maps named `nsgs`, `asgs` and `asgMemberships`. Keys equal their resource keys. Values are the original ARM IDs or the NIC and ASG IDs joined by a pipe.                                                                                                           |

The caller marks existing resources to adopt with `importExisting` after Handover, and a membership that Azure shows outside the Terraform state, for example one someone attached by hand. Import blocks bind them to their managed Terraform addresses. The subnet update references an existing subnet directly. Assign each managed resource to one root and keep associations with the resources they reference.

The pipeline must apply every merged contract, in the order of the merges. An import changes nothing in Azure, so the next contract can merge before the import's apply has run, and it may delete the imported association. Do not use a concurrency group that cancels or drops pending runs: a skipped import leaves the association outside the state, and the next apply cannot delete it.

The NSG writer sends the complete rule array in one `azapi_resource`. Changing a subnet target updates one `azapi_update_resource` in place, with a lock on the parent VNet. Managed ASGs use `create_before_destroy`. The NSG depends on the managed ASGs and NIC memberships reference their assigned ASG. The HCL reads existing tags by resource group, retains foreign tags and replaces the owned `nsgfw-managed-by`, `nsgfw-version` and `nsgfw-zone` markers case-insensitively.

## Verification

Run `pnpm exec tsc -b packages/contract`, then `node packages/contract/test/terraform-mocks.mjs terraform 4`. Use `tofu` for OpenTofu and `5` for azurerm 5.x. Each combination initializes real provider schemas and applies the shipped resource definitions with mock providers. The [nightly integration fixture](test/nightly/README.md) exercises the real apply in the dedicated test subscription when enabled.
