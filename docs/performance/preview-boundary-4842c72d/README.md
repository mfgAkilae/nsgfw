# Issue 128 native Mac boundary preflight

The resumed Mac run completed both Full Estate waves and the Chromium gate. The 200-NSG arm missed 2 s and the 201-NSG arm met 60 s. [Measurements and reproducible commands](measurements.md)

The requested screen on release candidate `4842c72d5a72b19895f1b3fcf217aeb50af2be3d` stopped before PostgreSQL startup on 2026-11-30. The first readings showed 104–106 MiB free on the data volume. The recorded follow-up showed 178,380 KiB available on the same filesystem and 176 MiB of allocated swap still free. The shared heavy-test lock was free. The Mac had no other mounted local data volume suitable for the cluster. The native fixture writes its database, WAL and temporary data on this filesystem. For scale, the older container harness allocates a 2 GiB data tmpfs for its Full Estate and its Darwin host guard requires 12 GiB of free disk. [Follow-up reading](preflight.txt)

| Requested arm | Full waves | Timed Editors | Persisted comparisons | Chromium gate |
| --- | ---: | ---: | ---: | --- |
| 200 Managed NSGs, 2 s | 0 | 0/20 | 0/20 | — |
| 201 Managed NSGs, 60 s | 0 | 0/20 | 0/20 | Unrun |

The small functional probe also remained unrun. Both latency targets, observed computing and ready counts, timeouts, queueing, cold and warm service, and peak RSS remain unmeasured on this head for these sizes.

## Fixture and acceptance semantics

The pinned native client takes the first 200 or 201 source Zones and the last address Object. The Full Estate maps each Zone one-to-one to a distinct Managed NSG and already contains its deployed policy and subnet association. Each Editor gets an instance Editor assignment, a session and its own current edit token. The timed request creates one Rule through the standard authenticated PUT. The timer ends on the ready response to the current Preview GET after decoding JSON. The client gives the request 90 s and evaluates the 201 arm against a separate 60 s nearest-rank p95. For 20 Editors, rank 19 determines p95.

The client checks each summary's NSG count and reads its versioned artifact after the wave. It compares the sorted list of changed Managed NSG IDs to exactly n0…n199 or n0…n200 and checks the new outbound allow for the selected destination on each. The comparison counts NSGs in the actual diff. A second check can enumerate every `updateNsg` resource ID in the persisted `result.plan.writes` and compare it with those IDs. The summary's `steps` counts ordered groups of writes. A group can contain many NSGs. The separate oracle loads the same set ID and revision with the uncached reader and compares the entire result, including plan writes, order and dependencies, and the entire summary including its publication fields. [Native recipe and oracle](../preview-positive-debffec/README.md#run-details)

On this head the DraftBar polls the current Preview every 200 ms while a revision has no summary. In its polite live region, it renders “Computing Preview…” and then the returned NSG and step counts. A blocked summary has its own rendering. This UI exposes an indeterminate status. The same component handles both sizes. The client counts pending HTTP responses separately. Verifying what is visible requires Chromium to observe that transition on one real 201-NSG revision. The diagnostic API accepts a web-root override. For a browser run this must point to the **built** `apps/web/dist` containing the production index and assets. [DraftBar](../../../apps/web/src/DraftBar.tsx) · [API static root](../../../apps/server/src/http.ts)

## Reproducing the checks performed

Run the following from a repository containing the release and historical harness commits. The commands recreate the two client variants in a temporary directory, without starting a server or using a credential.

```sh
set -eu
base=4842c72d5a72b19895f1b3fcf217aeb50af2be3d
bench=$(mktemp -d)
git show "$base":docs/performance/preview-pool-repro/focused-client.mjs > "$bench/focused-client.mjs"
git show "$base":docs/performance/preview-positive-debffec/native-client.patch > "$bench/native.patch"
patch -s -o "$bench/native.mjs" "$bench/focused-client.mjs" < "$bench/native.patch"
git show 6c92c41e2fc41b6e1ece233977fef5ba1d25bac6:apps/server/bench/estate.mjs > "$bench/estate.mjs"
for size in 200 201; do
  sed "s/^const sizes = \\[1\\];$/const sizes = [$size];/" "$bench/native.mjs" > "$bench/client-$size.mjs"
done
(cd "$bench" && shasum -a 256 native.mjs estate.mjs client-200.mjs client-201.mjs)
df -Pk /private/tmp
diskutil info /System/Volumes/Data | rg 'Container Free Space'
sysctl vm.swapusage
memory_pressure -Q
```

| Input | SHA-256 |
| --- | --- |
| Native client before selecting the arm | `199b371d492809b378fa305c7bea545c0c013d175206e10fb888fc56ac671668` |
| Full Estate module | `d3e456e7ee359221cf39f1747cdb4ad1ca932388f6b4ae2bdc37a3640a753297` |
| Native client selecting 200 | `42f07287bbdb806b265935f07e3c9a7c0125bd44a6e1e3dc33faeb3251ac1f1a` |
| Native client selecting 201 | `42338d25130755fcd30b64f2cfafc5a4b6a25334ec0987557078e78625ea4311` |
