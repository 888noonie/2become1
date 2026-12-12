# 2Become1 · Feature handoff for the next AI

Updated 12 December 2026. [Selected-range Eclipse](eclipse-selection.md) and [creative interpretations](creative-interpretations.md) are implemented locally. [Phase 3 Arrangement and snapshots](phase-3-arrangement.md) has received Richard’s positive listening and layout feedback. [Phase 4 Lyric Lens](lyric-lens.md) adds local timed vocals and first Lead & backing and Duet ideas. Test on songs next. Microphone recording and Karaoke remain future work.

## What already works

Read [AGENTS.md](../AGENTS.md), the [Eclipse instructions](../README.md#eclipse-listening-pages) and the relevant [project skills](../skills/README.md). The [master plan](studio-master-plan.md) predates the latest commits. Check the live tree before acting on its older starter prompt.

Midnight Studio has an eight-lane Arrangement, a conversational Producer and standalone HTML listening pages. The Producer can propose a three-recording composition. It can also measure two versions of a handoff when it finds a repairable problem. Eclipse can package those alternatives, the current mix, or a pinned mix against an edit. The general mix preview starts at zero and covers up to 30 seconds. Pins live in the open project session. The downloaded file embeds the audio and works offline.

Richard's preferred Ollama model is `deepseek-v4.1-flash:1017-cloud`. A live request successfully invoked `create_preview_page`. Test direct commands without a model too. Keep PCM, file paths and executable page content out of model calls. A downloaded page contains recoverable audio. Keep downloads under the musician's control.

## 1. Let the musician choose the moment

**First deliverable** — Select an Arrangement ruler range and say “Make an HTML preview of this selection.” Show the selected bars, duration and whether the page contains one lane or the full mix before download. Preserve the existing opening excerpt when no range is requested. An explicit request with no selection should explain how to select one.

- Begin in [arrangement-panel.js](../src/twobecomeone/studio_static/js/components/arrangement-panel.js) at `currentRegion()`. Pass a snapshot of the beat bounds and lane scope to the Producer. Keep the play cue independent.
- Follow [eclipse-export.js](../src/twobecomeone/studio_static/js/components/eclipse-export.js) through [DawSession.renderExcerpt](../src/twobecomeone/studio_static/js/arrangement/daw-session.js) and [previewPage](../src/twobecomeone/studio_static/js/arrangement/eclipse.js). The current render budget counts from frame zero. Simply slicing a 30-second bounce cannot reach bar 33. Preserve fade, automation, stretch and limiter history. Start with a bounded prefix render and a clear refusal beyond the tested budget. Measure memory before expanding it.
- Implement the local command first. Then add a validated selection option to [producer_agent.py](../src/twobecomeone/producer_agent.py). The browser owns the coordinates. Reject missing, silent and overlong selections. Retire pending results when the project, edit revision or selection changes.
- For comparisons, remember the pinned beat span, lane scope, tempo and meter. Refuse incompatible spans with an explanation. Never silently compare different passages.

**Acceptance** — At 120 BPM in 4/4, select bars 33–40 inclusive. The page should play 16 seconds starting 64 seconds into the arrangement. Place distinct sounds before and inside the selection. Compare decoded WAV samples against that exact slice of a full export before playback loudness adjustment. Repeat with a fade crossing the boundary, a soloed lane and a project switch during rendering. Confirm no edit, undo entry or transport movement. Open the download offline at phone width.

## 2. Let the Producer offer two deliberate interpretations

Try “Give me a spacious version and a driving version of this chorus.” Use a common vocal and time window. Vary one audible choice first, such as drum entrance or bass density. Generate both on scratch state through the existing export engine. Explain the difference after the reveal. If either candidate fails validation or they render identically, say so.

Start with `auditionTake` and `measureComposition` in [arrangement-producer.js](../src/twobecomeone/studio_static/js/components/arrangement-producer.js). Keep the current repair comparison available. A creative alternative needs its own reason, independent of signal measurements.

**Acceptance** — Verify that both versions share the vocal timing and differ in the intended stem. Blind labels reveal no identity. An offline vote stays private. In Studio, an explicit choice can offer the winning version through Hear it / Keep / Undo. A hand edit or Take over must invalidate a stale offer.

## 3A. Keep the Arrangement controls beside the music

Richard’s screenshot review, 12 December 2026. Prioritise these changes before snapshots. The screenshots show a populated eight-lane Arrangement, a long empty area below the timeline, the Producer squeezed below the inspector and an explanatory placeholder in the right rail.

1. **Make single steps obvious.** The current `Undo (44)` shows history depth. The buttons already call `session.undo()` and `session.redo()` once per press. Label them **Undo one** and **Redo one**, with counts separate and the next action named when available. Keep shortcuts, disabled states and announcements in sync. Test three edits stepped back and forward individually, a continuous drag as one step, a Producer batch as one step and no entry for a no-op. Preserve the single EditEngine history.
2. **Put transport immediately above the ruler.** Move project, Save/Open/Export and Bring in stems above the transport. Keep Play, Pause, Stop, position, tempo, snap, zoom, loop and step controls within reach while editing. Test scrolling, expanded import controls and narrow screens without obscuring the ruler.
3. **Move the Arrangement Producer into the existing Producer & Crate sidebar.** Replace the placeholder with the live Arrangement Producer. Reuse the Crate’s Expand/collapse behaviour and the shell’s narrow-screen sheet. Keep the inspector for track and clip edits. Move the existing instance, preserve the Performance Producer and restore it on return. Verify a draft, chat, pending idea, model selection, focus, playback and undo survive tab switches, expansion, hide/show and navigation. No duplicate controls, clipped input or empty page below the lanes.
4. **Identify every clip by its recording and stem.** Show the full source title and live stem label or role on each segment, for example **Elton John – Rocket Man · Drums**. Use the inspector’s source metadata and stem identity. Keep method, set ID and lane in details. Respect custom labels, update on rename, and never infer identity from a filename. On short clips expose the full name on focus, hover and touch without covering neighbours. Test two songs on one lane, split clips, long titles and missing metadata.
5. **Simplify lane headers.** Keep bank A/B, lane number, custom names, mute, solo and level. Replace repeated default Track names with the existing role glyph, capital letter and written role. Use B Bass, V Vocals, O Other, P Percussion and D Drums. Distinguish the bank badge from the role badge. Use a neutral marker for empty or mixed lanes. Keep center/sides as channel splits. Verify keyboard and screen-reader names as well as colour contrast.
6. **Allow individual owner-supplied stems.** Add a single-file import path with explicit role selection including Other and Percussion. Preserve the existing four-file import and Demucs contracts. Percussion requires owner designation or trusted source metadata. Never guess it from Drums or Other. Preserve the original role, provenance and stable identity separately from display labels. Test importing one file with no separation or model call, placement, audition, undo, save/reopen and export. Confirm it cannot count as a complete separated set.

**Acceptance** — Review a fully loaded Arrangement at the screenshot size (2048 × 1280), 1280 × 800 and 390 × 844. Include expanded and collapsed sidebar, keyboard and accessibility checks, audio regression checks and current static asset totals. Use a scratch server. Leave live unsaved edits untouched.

## 3B. Make a favourite worth returning to

Offer named, project-local snapshots such as “Dry vocal” and “Late drums”. Start with two slots. Store versioned arrangement data and media references, with explicit save and delete controls. Show missing sources before recall. Keep this separate from automatic chat memory.

**Acceptance** — Save two versions, reopen the project, compare the same bars and restore one version in a single undoable edit. A missing stem must leave the current work intact. Verify that another project cannot inherit the snapshots.

## Backlog · Help the Producer explain musical fit

Rank possible entrances by phrase boundaries, vocal overlap and sustained rhythm, alongside tempo and key. Show one concise reason and one uncertainty. Offer a short audition of the strongest alternative. Keep estimated sections visibly labelled and let the musician override them.

**Acceptance** — Use fixtures with a pickup, a quiet intro and a deliberate break. Confirm that a louder passage alone cannot win every ranking. Ask Richard to judge groove by ear before claiming an improvement.

## Verification and handoff

- Work on a second loopback port with scratch storage. Leave the normal Studio on 8765 and personal files alone. Check [environments.md](environments.md) before creating or replacing an environment. The existing server was left running when Eclipse landed. A process started before that commit may still serve the older Python tool list.
- Start with `node --test tests/frontend/eclipse.test.js tests/frontend/take-compare.test.js` and `.venv/bin/python -m pytest -q tests/test_producer_agent.py`. Run `node tests/browser/first_hearing_journey.js` for real export, download, offline playback and reveal. Add a selected-range case before changing rendering.
- Follow the [static asset policy](static-asset-policy.md) and [Black Tie guide](black-tie.md). The Eclipse baseline is 1,975,069 bytes in 114 files. Report browser, signal and model evidence separately. Record skipped checks and any listening decisions still open.
- The previous run passed 1,488 frontend tests with one skip, 966 offline backend tests with 12 skips, and 31 First Hearing checks. Fresh Demucs separation and observing a first-time musician remain open release checks. Commit or publish only when Richard asks.

## Session milestone · 12 December 2026

Local main reached `0f66f7f` with [range comparisons](eclipse-selection.md), [creative A/B](creative-interpretations.md), [Arrangement and snapshots](phase-3-arrangement.md) and [Lyric Lens](lyric-lens.md). The musician confirmed the live Lens showed a local transcription. A cloud Producer reply reported two close chorus candidates and asked for a choice. That exchange leaves quoted-line retrieval and the musical result open for verification.

Start next time with the [Lyric Lens skill](../skills/2become1-lyric-lens/SKILL.md). Check whether a corrected word reaches quoted-line search for the same vocal set. Compare the two candidate passages by ear before choosing. Future directions include microphone takes, Karaoke and video accompaniment. Keep original recordings intact and lyric processing private.
