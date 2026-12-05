# Fork 2.100.19 on upstream 2.100.7

The selected immutable upstream commit is a8f689f2c77727842c424cb9a219dfeabce25eb5.
GitHub published stable v2.100.7 on 21 November 2026 at 03:03:56 MSK, after
npm published @bitkyc08/opencodex at 03:02:49.321 MSK. Both were available
at least 168 hours at the Saturday cutoff. Stable v2.100.8 arrived at 17:48:17 MSK
on 21 November, after the cutoff. Higher stable versions also arrived later.

The previous merged release was 2.100.14 on upstream v2.100.2 (fork PR #41,
fc25a849c084f5b6145ce640e5bedca8f43b3bc0). Carry that feature delta onto
the new tag, preserving 12 feature groups and source attribution. Current upstream
dev is confined to the separate integration PR.

| Patch | Behavior retained in the fork | Source PR or commit |
| --- | --- | --- |
| 2.100.8 | Discover native Pool models on hubs and project them into catalog downloads without requiring a managed local client | #40, e111ae1f42369ad21c48f4791471f39f61d6da69 |
| 2.100.9 | Validated Hub bearer admission for stored-account search without forwarding the Hub key | #3, f9206d4d85 |
| 2.100.10 | Local management access on IPv4 loopback aliases while preserving data-plane auth | cbc48e31ec |
| 2.100.11 | Native GPT approval reviewers and reviewer reasoning controls | #20, e7fb410a03 |
| 2.100.12 | Quota tray API with pooled recovery and reset-credit expiry | #24, bec93178f3 |
| 2.100.13 | Per-account recovery detail in quota tray responses | #35, 4fb756608a |
| 2.100.14 | Preserve a matching link service token when service environment is stale | #36, 847102055c |
| 2.100.15 | Refresh held key-provider quota after routed traffic | #39, 4a9ef41351 |
| 2.100.16 | Explicit read-only Hub quota grants with ownership checks, private deduplication, and isolated transport failures | 60a506213c, 1f49c43694, 3955a088ad, 8fb10cc25d, 8f57ad56dd |
| 2.100.17 | Require explicit candidate-to-benchmark identity mappings for role assignment | 8dcf180a39 |
| 2.100.18 | Stable unknown-budget row keys in the quota GUI | d34590dff7 |
| 2.100.19 | Preserve telemetry privacy, reconnect state, and exclusive profile credential publication | 5f30569ea2, 717229eba3, 62e3593936, 2ab5985e15, 9d97126ea7, 93d304deb7 |

Fork CI retains GitHub-hosted qualification, exact merged-source evidence, trusted
dispatch actors, the macOS exclusion, and GitHub-only publication. The selected
upstream uses 14 Windows test shards. Select the job roster using the policy
fingerprint matched to each candidate. Existing 11-shard receipts retain their
original roster.

The owner accepted the existing upstream admission decisions for StepCode
(lidge-jun/opencodex#7267), M365 Copilot (#7757) and AbliteratedLLM (#8747)
on this base. AI/ML API (#8935) and RunAPI (#9047) are confined to the separate
dev sync. This decision concerns provider admission evidence only.

- [Upstream release](https://github.com/lidge-jun/opencodex/releases/tag/v2.100.7)
- [Prior fork backport and contributor history](https://github.com/alexalok/opencodex/pull/41)
