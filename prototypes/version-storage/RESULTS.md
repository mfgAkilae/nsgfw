# Measured results

PostgreSQL 18.7 with 8192 byte blocks. Sizes include heap, TOAST and indexes.

| Relation | Rows | Bytes |
|---|---:|---:|
| snapshot | 2955276 | 675110912 |
| delta | 272619 | 72425472 |
| validity | 272618 | 70705152 |
| version | 16 | 65536 |
| observed | 43605 | 6938624 |
| change_set | 2 | 57344 |
| revision | 3 | 57344 |
| operation | 63 | 73728 |
| commit_source | 1 | 57344 |
| preview | 4 | 65536 |
| approval | 2 | 65536 |
| pin | 2 | 65536 |

| History component | Snapshot rows | Delta rows | Validity rows |
|---|---:|---:|---:|
| Rule base and settings | 801616 | 50943 | 50943 |
| Version inventory | 697664 | 45004 | 45004 |
| Generated and ASG state | 1455996 | 176672 | 176671 |

Logical state fingerprints agree at V1, V4, V6, V9, V10, V12, V14, V15 and V16.
The pin changed. The Approval comparison reset Zone 1 and retained Zone 2.

| Read | Layout | Median ms | Result rows | Shared blocks accessed | Temp blocks read + written |
|---|---|---:|---:|---:|---:|
| Compare V4 and V16 | snapshot | 133.758 | 81700.0 | 10712 | 0 |
| Compare V4 and V16 | delta | 390.825 | 81700.0 | 181283 | 7799 |
| Compare V4 and V16 | validity | 137.109 | 81700.0 | 13770 | 0 |
| Restore V4 onto V16 (inverse edits) | snapshot | 141.445 | 584.0 | 10712 | 0 |
| Restore V4 onto V16 (inverse edits) | delta | 376.267 | 584.0 | 181283 | 7799 |
| Restore V4 onto V16 (inverse edits) | validity | 141.766 | 584.0 | 13770 | 0 |
| Revert V15 on V16 (before, after, current) | snapshot | 152.732 | 60.0 | 10547 | 0 |
| Revert V15 on V16 (before, after, current) | delta | 462.725 | 60.0 | 527221 | 0 |
| Revert V15 on V16 (before, after, current) | validity | 160.644 | 60.0 | 14030 | 0 |
| Revert V15 using retained operations | snapshot | 0.483 | 60.0 | 723 | 0 |
| Revert V15 using retained operations | delta | 0.51 | 60.0 | 723 | 0 |
| Revert V15 using retained operations | validity | 0.508 | 60.0 | 768 | 0 |
| Export V14 (serialize JSON) | snapshot | 214.016 | 1.0 | 3718 | 0 |
| Export V14 (serialize JSON) | delta | 369.916 | 1.0 | 6930 | 9969 |
| Export V14 (serialize JSON) | validity | 222.151 | 1.0 | 6892 | 0 |
| Re-translation V16 (inputs and previous generated state) | snapshot | 23.432 | 184705.0 | 5338 | 0 |
| Re-translation V16 (inputs and previous generated state) | delta | 122.645 | 184705.0 | 176700 | 0 |
| Re-translation V16 (inputs and previous generated state) | validity | 22.639 | 184705.0 | 6886 | 0 |
| NSG for Zone 81 at V9 | snapshot | 0.042 | 4.0 | 4 | 0 |
| NSG for Zone 81 at V9 | delta | 0.103 | 4.0 | 11 | 0 |
| NSG for Zone 81 at V9 | validity | 0.076 | 4.0 | 14 | 0 |
| Rebase (touched keys at base and head) | snapshot | 0.118 | 3.0 | 26 | 0 |
| Rebase (touched keys at base and head) | delta | 0.102 | 3.0 | 26 | 0 |
| Rebase (touched keys at base and head) | validity | 0.09 | 3.0 | 26 | 0 |
| Approval comparison | shared | 0.098 | 2.0 | 4 | 0 |

The serialized V14 export occupied 17974716 bytes.
