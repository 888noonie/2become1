# Static asset policy

**Owner decision, 2026-11-17 (OPERATION OPEN THE VAULT).** The 650,000-byte
hard ceiling and the 600,000-byte soft checkpoint are retired. They are
replaced by measured, evidence-based controls.

The ceiling was a proxy for load cost, and it had already stopped being
honest: the preserved baseline `763e1d9` measured **650,905 bytes**, 905 bytes
over the cap, before any new feature. A number that is breached by the
starting point cannot separate a regression from an accepted cost.

## What replaces the ceiling

Every frontend-bearing change records:

1. **Size and growth.** Total uncompressed bytes under
   `src/twobecomeone/studio_static`, the file count, the five largest files,
   and the delta against the recorded baseline. Growth is reported and
   explained; it is never hidden.
2. **Startup and responsiveness.** The browser suite already boots the real
   Studio against the fixture server. Report the observed time to a usable
   Studio and any meaningful change in the deck, stem-desk, crate or three-bus
   journeys.
3. **Usability at both viewports.** Desktop `1280x800` and mobile `390x844`:
   no horizontal overflow, 44 px targets retained, keyboard journeys intact.
4. **The existing gates stay.** `npm test`, `pytest -q`,
   `node tests/browser/run.js` for both viewports, `stem_desk_ux.js`,
   `stem_crate_ux.js`, `three_bus_ux.js`, and the OfflineAudioContext PCM
   capture (`stem_desk_audio.js`) remain required where the change touches
   playback or UI.

A byte count is evidence, not a gate. **Never minify, compress readability, or
delete a useful behaviour to satisfy a historical byte ceiling.** If growth is
real and the journeys still hold, record it and carry on. If growth is real and
a journey degrades, fix the cause.

## The 15% / 50,000-byte thresholds are triggers, not gates

`tests/frontend/static-size.test.js` reports the measured total, file count,
delta and largest files on every run. Crossing **15%** or **50,000 bytes**
against the recorded baseline prints an *investigation trigger* and names the
delta; it does not fail the default suite. That matches the owner decision of
2026-11-17: these are reporting and investigation thresholds, not automatic
release-rejection thresholds.

A release job that wants the old strictness may set `STATIC_GROWTH_ENFORCE=1`.
The same thresholds then become a failing assertion. Recording the
investigation and its outcome remains required either way.

This relaxation covers the **frontend static-asset budget only**. It does not
relax audio memory safety: the Stem Desk keeps its bounded per-stem and total
decoded-PCM limits and its truthful refusal for over-long tracks.

## Measurement procedure

```bash
# total, file count, and the largest files
find src/twobecomeone/studio_static -type f -printf '%s %p\n' \
  | sort -rn | awk '{ s += $1 } END { printf "total=%d files=%d\n", s, NR }'
find src/twobecomeone/studio_static -type f -printf '%s %p\n' | sort -rn | head -5
```

Compare the total against the table below and quote the delta in the change
report.

## Recorded history

| Date | Commit | Uncompressed bytes | Note |
| --- | --- | --- | --- |
| 2026-11-17 | `763e1d9` | 650,905 | preserved baseline; 905 B over the retired cap |
| 2026-11-17 | `c88d64e` (`feature/stem-desk`) | 678,605 | +27,700 B (+4.26%) for the four-lane Stem Performance Desk |
| 2026-12-10 | `integration/golden-ear-act1` over `0a79a04` | 1,890,593 (111 files) | +76,229 B (+4.20%, 2 new files) against main's 1,814,364 (109 files). Over the 50,000-byte trigger; investigated: the growth is First Hearing's measured take (`js/arrangement/audition.js`), First Encore's Compare-by-ear strip (`js/components/take-compare.js`) and their wiring in `arrangement-producer.js` (now 183,550 B, the largest file). Covered by the First Hearing Chromium journey (28/28) and `npm test` (1,367 pass). Nothing minified or removed. |
| 2026-12-11 | `integration/golden-ear-act1` review fixes | 1,892,068 (111 files) | +1,475 B against 1,890,593: a start ticket in `take-compare.js` so Stop during a slow resume plays nothing, and `DawSession.play` refusing while an Open or New is pending. `npm test` 1,372 pass; First Hearing journey 28/28. |
| 2026-12-11 | `integration/golden-ear-act1` Codex review fixes | 1,895,415 (111 files) | +3,347 B against 1,892,068: the comparison joins the exclusive-play handshake and cannot start during an Open, the panel's Play neither silences others when refused nor drops the Producer's transport id, transition-scoped ownership in `daw-session.js`, Save As re-check. `npm test` 1,380 pass; First Hearing journey 28/28. |
| 2026-12-15 | Producer session controls | 2,192,654 (127 files) | +297,239 B since the previous table entry, including intervening Living Score and lyric features. +59,587 B since the 2,133,067 B Living Score report. This patch adds 1,812 B over 69089cf for session controls, memory checks and disclosure. Largest files in bytes are arrangement-producer.js (233,015), arrangement-panel.js (133,892), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-15 | Full track production | 2,198,126 (127 files) | +5,472 B for the Jam option, timeline validation, opening measurement, alternate gain pass and reporting. Largest files in bytes are arrangement-producer.js (237,256), arrangement-panel.js (133,892), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-15 | YouTube fallback | 2,204,239 (128 files) | +6,113 B for public search, permission controls, job monitoring and guarded continuation. Largest files in bytes are arrangement-producer.js (238,826), arrangement-panel.js (133,892), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-15 | Arrangement total uncapped by default | 2,204,265 (128 files) | +26 B for the default and per-stem help text. Largest files in bytes are arrangement-producer.js (238,826), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-15 | Reviewed song tempo | 2,205,237 (128 files) | +972 B for tempo validation, duration calculation, reversal and reporting. Largest files in bytes are arrangement-producer.js (239,600), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-15 | Score position and solo variations | 2,216,123 (129 files) | +10,886 B for position lookup, vocal choices, guarded copy saving and chat controls. Largest files in bytes are arrangement-producer.js (242,855), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | Vocal return timing | 2,217,309 (129 files) | +1,186 B for backing coverage, delay checks and proposal details. Largest files in bytes are arrangement-producer.js (243,206), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | Develop activity estimates | 2,218,541 (129 files) | +1,232 B for early and late score density. Largest files in bytes are arrangement-producer.js (243,206), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | Solo vocal recuts | 2,221,705 (129 files) | +3,164 B for word-aware recuts, pitch choices and proposal details. Largest files in bytes are arrangement-producer.js (243,604), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | First chat after Open | 2,223,400 (129 files) | +1,695 B to wait for shared transcript reads and report clip word counts. Largest files in bytes are arrangement-producer.js (244,383), arrangement-panel.js (133,919), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | Creative Brief and Producer consultation | 2,317,125 (131 files) | +93,725 B since the recorded baseline. The checkout already contained 2,308,603 B. This change adds 8,522 B for recipient controls, consent and independent proposals. Largest files in bytes are arrangement-producer.js (268,108), arrangement-panel.js (135,237), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-16 | Develop timing check | 2,319,188 (131 files) | +2,063 B for overlap validation and a specific pause message. Largest files in bytes are arrangement-producer.js (268,266), arrangement-panel.js (135,237), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (88,126), realtime-engine.js (69,356). |
| 2026-12-17 | Emotional Compass | 2,333,608 (132 files) | +14,420 B for the shared editor, popup, score markers and brief controls. Largest files in bytes are arrangement-producer.js (268,338), arrangement-panel.js (135,271), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,164), realtime-engine.js (69,356). |
| 2026-12-17 | Studio startup | 2,333,612 (132 files) | +4 B to version the Develop import. Largest files in bytes are arrangement-producer.js (268,342), arrangement-panel.js (135,271), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,164), realtime-engine.js (69,356). |
| 2026-12-17 | Elastic Compass | 2,337,837 (132 files) | +4,225 B for the movable base, linked points, mode comparison and marker recall. Largest files in bytes are arrangement-producer.js (268,342), arrangement-panel.js (135,271), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,164), realtime-engine.js (69,356). |
| 2026-12-17 | Compass mode toggle | 2,338,248 (132 files) | +411 B to carry strengths and beat scope and restore gestures on return. Largest files in bytes are arrangement-producer.js (268,342), arrangement-panel.js (135,271), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,164), realtime-engine.js (69,356). |
| 2026-12-23 | Studio signal and Library controls | 2,350,570 (133 files) | +12,322 B for the job ticker, attention light, recoverable removal and decimal BPM entry. Largest files in bytes are arrangement-producer.js (268,372), arrangement-panel.js (135,986), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,194), realtime-engine.js (69,356). |
| 2026-12-23 | Soundcheck Phase 1 and clip Focus | 2,362,193 (134 files) | +11,623 B for private draft rendering, preview controls, Ctrl-drag selection and isolated gain and mute. Largest files in bytes are arrangement-producer.js (268,372), arrangement-panel.js (138,580), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,194), realtime-engine.js (69,356). |
| 2026-12-23 | Soundcheck Phase 2 | 2,371,138 (135 files) | +8,945 B for transition review, fade comparison, private playback cues and raised gain controls. Largest files in bytes are arrangement-producer.js (268,372), arrangement-panel.js (138,891), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,194), realtime-engine.js (69,356). |
| 2026-12-23 | Soundcheck Phases 3–5 | 2,381,018 (137 files) | +9,880 B for the Audition Room, Producer actions and explicit role preferences. Largest files in bytes are arrangement-producer.js (270,212), arrangement-panel.js (138,891), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,194), realtime-engine.js (69,356). |
| 2026-12-23 | Arrangement Save as | 2,385,368 (137 files) | +4,350 B for the floppy button, version dialog and naming logic. Largest files in bytes are arrangement-producer.js (270,212), arrangement-panel.js (142,110), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (89,194), realtime-engine.js (69,356). |

The Stem Desk is eligible for reconsideration under this policy: its growth is
measured, explained, and covered by the desktop and mobile journeys. On the
integration branch it measures 678,605 bytes, still under both triggers, so
the recorder reports the growth without opening an investigation.

## Historical documents

The phase plans and handover notes that cite the 500,000 / 600,000 / 650,000
byte figures are historical records of what those slices were measured
against. Their text is left intact; this document is the current policy.
