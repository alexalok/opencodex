# Fork release line based on upstream 2.100.11

Upstream source is 5c350d013261e84fd1b2d965c5b08976a8b7da24. GitHub published
the release on November 28 at 09:52:58 MSK, after npm at 09:51:51 MSK.
The next stable release, 2.100.12, appeared on November 30. The December 5
cutoff selected 2.100.11. Fork sync PR #44 pins upstream dev independently.

The twelve feature groups below come from the previously merged fork release
2.100.19 (PR #43, commit 93f1c142f615af272b5cf6bd160b50031d5d6c2f).
Patch numbers describe cumulative fork changes on this release line.
Overlapping source changes use the fork resolutions already reviewed against
this same upstream base in PR #42. Additional release hardening is pending.

| Patch | Behavior retained in the fork | Source PR or commit |
| --- | --- | --- |
| 2.100.12 | Discover native Pool models on hubs and project them into catalog downloads without requiring a managed local client | #40, e111ae1f42369ad21c48f4791471f39f61d6da69 |
| 2.100.13 | Validated Hub bearer admission for stored-account search without forwarding the Hub key | #3, f9206d4d85 |
| 2.100.14 | Local management access on IPv4 loopback aliases while preserving data-plane auth | cbc48e31ec |
| 2.100.15 | Native GPT approval reviewers and reviewer reasoning controls | #20, e7fb410a03 |
| 2.100.16 | Quota tray API with pooled recovery and reset-credit expiry | #24, bec93178f3 |
| 2.100.17 | Per-account recovery detail in quota tray responses | #35, 4fb756608a |
| 2.100.18 | Preserve a matching link service token when service environment is stale | #36, 847102055c |
| 2.100.19 | Refresh held key-provider quota after routed traffic | #39, 4a9ef41351 |
| 2.100.20 | Explicit read-only Hub quota grants with ownership checks, private deduplication, and isolated transport failures | 60a506213c, 1f49c43694, 3955a088ad, 8fb10cc25d, 8f57ad56dd |
| 2.100.21 | Require explicit candidate-to-benchmark identity mappings for role assignment | 8dcf180a39 |
| 2.100.22 | Stable unknown-budget row keys in the quota GUI | d34590dff7 |
| 2.100.23 | Preserve telemetry privacy, reconnect state, and exclusive profile credential publication | 5f30569ea2, 717229eba3, 62e3593936, 2ab5985e15, 9d97126ea7, 93d304deb7 |

## Release hardening

Successive fork patches cover locked installation and fork-owned updates (.24),
bounded request-body reads (.25), reproducible desktop tooling (.26),
key-scoped linked usage (.27), paired session revalidation (.28), direct
inference peer validation (.29), and public native-stream inactivity budgets
(.30). Review and qualification apply to the final merged source.
