# Fork release on upstream v2.100.15

Upstream tag `v2.100.15` resolves to `110235d470cfa7e946154d7214006090ba67a77f`.
GitHub published it December 5 at 08:55:52 MSK, after npm published
`@bitkyc08/opencodex@2.100.15` at 08:54:44.074 MSK. Both passed the
168-hour cutoff on December 12. This release stays on that tag.
The previous fork release was v2.100.31 on upstream v2.100.11.

## Existing fork features

Fork dev PR #44 (`6d3466bd676c52d808b904b8ce250643fd5803a0`) integrated the
exact upstream tag. Its tag-relative diff supplies the original reviewed fork
features with the conflict resolutions already merged for this base. Source
changes below are reachable from that merge. Patch numbers count from the
published tag, independently of upstream's unstamped working-tree manifests.

| Patch | Behavior missing from the upstream tag | Dev PR and original source | Authors |
| --- | --- | --- | --- |
| 2.100.16 | Discover native Pool models on a hub without a managed local client | #40, e111ae1f42 | Alex |
| 2.100.17 | Accept the validated Hub bearer on stored-account search without forwarding it | #3, f9206d4d85 | jack-o-mania |
| 2.100.18 | Admit management on IPv4 loopback aliases without relaxing data-plane checks | #15, cbc48e31ec | jack-o-mania |
| 2.100.19 | Configure native approval reviewers and reviewer reasoning | #20, e7fb410a03 | jack-o-mania |
| 2.100.20 | Read pooled recoveries and expiring reset credits in the quota tray | #24, bec93178f3 | Alex |
| 2.100.21 | Show recovery details for each account in the tray | #35, 4fb756608a | Alex |
| 2.100.22 | Retain a matching link service token across stale service environment | #36, 847102055c | jack-o-mania |
| 2.100.23 | Refresh held key-provider quota after routed traffic | #39, 4a9ef41351 | Alex |
| 2.100.24 | Grant read-only Hub quotas explicitly, revalidate ownership, deduplicate privately, isolate transport failures | #6, 60a506213c, 1f49c43694, 3955a088ad, 8fb10cc25d, 8f57ad56dd | Aleksei Chistiakov |
| 2.100.25 | Require explicit benchmark identities when assigning roles | #13, 8dcf180a39 | jack-o-mania |
| 2.100.26 | Give unknown-budget quota rows stable keys | #38, d34590dff7 | jack-o-mania |
| 2.100.27 | Preserve telemetry privacy and reconnect state, publish profile credentials exclusively | #25, 5f30569ea2, 717229eba3, 62e3593936, 2ab5985e15, 9d97126ea7, 93d304deb7 | Aleksei Chistiakov |

Fork qualification and publication retain the reviewed GitHub-only, hosted-runner
workflow and macOS opt-out from #19, #25, #27, #28, #30, #32, and #34. Layout,
fixtures, and docs come from the same integration as their runtime changes.
Headless Pool account listing, Fable 5.2 identity, and browser session persistence
are already supplied by upstream.

## Release qualification and security

| Patch | Behavior | Merged dev source | Author |
| --- | --- | --- | --- |
| 2.100.28 | Bind publication to the approved tag and source, and use locked desktop tooling | #46, da9387e4885e196efd85915a25b3f57d0e15daab | Aleksei Chistiakov |
| — | Enforce the caller's version pin and consistent pagination of qualifying runs for the same publication controls | #47, cf3e7693ede0500a1613444c71a63c8181995180 | Aleksei Chistiakov |
| — | Record dev-first backport and cumulative scan policy | #49, 473e15d6a645fd50e21f2954424f36b6475dfb98 | Aleksei Chistiakov |
| 2.100.29 | Stage frozen installations and enforce fork update ownership | #50, 803fa69c4b | Aleksei Chistiakov |
| 2.100.30 | Bound request bodies and propagate read cancellation | #50, 803fa69c4b | Aleksei Chistiakov |
| 2.100.31 | Scope linked usage and quota reads to the credential owner | #50, 803fa69c4b | Aleksei Chistiakov |
| 2.100.32 | Revalidate paired sessions and the management peer | #50, 803fa69c4b | Aleksei Chistiakov |
| 2.100.33 | Validate inference peers and credentials at send time, retaining reviewed fallback and SOCKS behavior | #50, 803fa69c4b | Aleksei Chistiakov |
| 2.100.34 | Bound inactivity on public native streams | #50, 803fa69c4b | Aleksei Chistiakov |

Dev PR #50 (`803fa69c4b2f80156aaf5b105724cd8a4979489c`) reconciled the
published v2.100.30 protections and fixtures onto the selected upstream API.
Its merge follows #44, #46, #47, and #49 without intervening upstream changes.

## Hub catalog continuity

2.100.35 carries dev PR #52 (`8e8bdf748d7ef18e38e0204b831ac827152541b3`),
by Aleksei Chistiakov (4ebae57ebf, 3305c277f1, cb369598d1). This prevents
hub shutdown from stripping unbound server catalogs used by remote clients.
The diff is measured from the first parent of the dev merge. The intervening
upstream sync in #51 is outside this release.

## Qualification fixtures

Fork dev PR #56 (`b30ba5445f3e9422538f15f84ae7c9bd6cf8c997`,
reviewed head `8f5df83e4010233ac9dc98e3d09d136284de7701`) restores npm
archive enumeration, explicit runtime selection, and synthetic credential
isolation from #45 by Aleksei Chistiakov (ec88c84fe2, 9a33afd2db, 5cdc216d8b).
It also identifies the directly launched test runtime during restart handoff.
These five test files applied directly from the dev merge. The package and
desktop versions stay at 2.100.35 because this change adds no product feature.

The release audit compared the previous fork commit 171d5afa87 to its
upstream base 5c350d0132, and the proposed release to 110235d470 and dev.
The prior release's loopback admission helper is present on the selected
base in the fork's ingress-policy module. The trusted release workflow and
CI fingerprints match reviewed dev policy. No runtime from the later
upstream syncs #51 or #55 was used, and no release-only compatibility
adaptation was required.

## Dev-first release-review corrections

Fork dev PR #57 merged at `62073aa976d18f7a5f5cb68bda8e4788661bc986` (reviewed head `4ef8035fe374f898a6a31f6bc20e168f8f1c9d70`).
2.100.36 carries the hub catalog reviewer fix by Aleksei Chistiakov
(`a48d07af9e`, `4ef8035fe3`). Projected rows resolve global, Codex root,
and provider reviewers before picker omission. Link catalog revisions track the
effective reviewer settings. The combined dev patch applied unchanged.

2.100.37 carries the linked usage partition fix from the same dev PR by Aleksei
Chistiakov (`fd3943e8d2`, original `739698d010`). Linked historical views
select the requested client surface within the admitting key’s usage. The
backport passes scoped dependencies through the v2.100.15 dispatcher signature
and places the same contract in its shorter usage-attribution guide. The
v2.100.15 integration test uses its existing `testHome` path rather than
dev’s newer `TempHome` helper. These three adjustments are isolated in the
release compatibility commit. The relay, hub usage, window and layout suites
passed all 60 tests on this version.

## Dashboard pairing and WebSocket admission

Fork dev PR #58 merged at `7981ff30b8cc9d96903086156b787d29c1dcaefb`.
2.100.38 carries the remote dashboard pairing change and localized guidance
by Aleksei Chistiakov (`a54fb7a6c8`, `aceb677a94`, `95bf1fd79b`,
and the documentation corrections in `29907a0de5`).
Remote dashboard operators issue an origin-bound pairing code for privileged
actions. Ordinary admin sign-in and remembered-device access remain available.

2.100.39 carries per-turn Responses WebSocket admission from the same dev PR
by Aleksei Chistiakov (`28314bd17d`, fixtures in `29907a0de5`). Each turn checks current
credentials and listener policy before dispatch, including rotation overlap.

The v2.100.15 handler predates dev's subsequent-turn model tracking and ACP
resume state. Its compatibility commit wires the reviewed admission check into
the existing handler and bridge, and adds the imports needed by the same
regression assertions in the older fixture. The socket and layout suites
passed all 239 cases on this implementation, including rotation, dispatch,
native steering and replay attribution.
