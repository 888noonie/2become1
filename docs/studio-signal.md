# Studio signal, Library removal and tempo

Save work before restarting Studio and reloading the page. The server runs migration 15 on startup. A browser refresh alone cannot enable the new DELETE route in an older running process.

The header uses the shared job store. While the page is visible it checks for running jobs every five seconds to discover background separation. A short external job can finish between checks. Job progress uses the existing coordinator. Select the strip to open Activity or focus the pending Producer control. The header never approves anything. Long messages scroll, with pause and reduced motion support. Producer confirmation cards take priority over enabled Hear buttons marked with data-prompt. Only structured controls are monitored, not arbitrary chat text.

Under Library → Stems, each red bin confirms removal of one set and role. The full mix is excluded. The last available role across all sets moves the recording to Trash. Restore recovers all its roles. For a recording with no stems, Remove recording appears inside Stems. Removing a role hides it from the active Library and Crate. It does not free disk space or revoke audio URLs. Migration 15 keeps detached paths in stem_sets.removed_json so saved arrangements can still play. Reprocessing or importing the identical set can recover the cached roles. An already loaded bank keeps its buffers.

In Arrangement, type a project tempo (30–300 BPM) or a clip source tempo (20–400 BPM). Enter or leaving the field commits. Escape cancels. A comma or point works for decimals. A fresh project adopts the first bank's measured tempo unless a project tempo was entered. An edit that would exceed source bounds can still be refused. Navigation keeps the mounted session. Reloading requires reopening saved work.

## Verification

- On a temporary server with a disposable imported quad, enter 127.25, visit Library and return to Studio. Confirm that value on desktop and mobile. Cancel one removal, remove each role, then restore the recording and check all four roles.
- Exercise concurrent job messages, pause, reduced motion and the Producer focus jump. The desktop and mobile browser journeys each passed 39 checks.
- OfflineAudioContext passed 15 of 15 checks on a real four-role excerpt selected for audible parts and headroom. Two other excerpts exposed source-dependent limits. The Ellie excerpt at 50–62 seconds measured about −80 dBFS RMS on drums and −83 on bass. Another mix reached peak 1. These measurements do not establish listening acceptance.
