# 2become1 Studio master plan

**Planning baseline · 12 December 2026 · local main at `7e53dd9`.** This is an implementation order for the next usable local release. It proposes priorities. The settled product decisions in AGENTS.md and the [Abracadabra contract](abracadabra-0-contract.md) govern their respective surfaces.

## Implementation checkpoint · 12 December 2026

The working tree contains a tested candidate based on `7e53dd9`. A clean engineering worktree and scratch libraries supplied the evidence below. Start a subsequent session by checking the actual tree and the remaining listening and usability decisions. Phase 0 already has an end-to-end journey.

| What was exercised | Outcome |
|---|---|
| Three-source Producer | Real Chromium sent the request through the FastAPI agent, resolved three passages, fetched bounded stem WAVs, applied one revision, switched back to the original, kept the idea and undid it. Typed Stop everything ended a held request. The scripted, instrumental-only bass case now runs in CI. |
| Model capability | Qwen 2.5 3B originally exhausted its tool rounds by guessing track IDs. An exact-title second-chorus request can now use one model tool which expands through the existing passage and composition validators. A free-form request still uses the general tools. Richard selected `deepseek-v4.1-flash:1017-cloud`. Both request styles passed through the local Ollama relay with that model. |
| Library and backend | 71 focused import, job, stem-import and migration checks passed. Bass from a source with full-mix analysis and no vocal stem originally failed before preview. Passing the requested file’s actual sample rate fixed that failure. The server also rejects fractional destination bars and gains below the editor’s −24 dB floor before returning a proposal. |
| Editing and navigation | Full House passed 54/54, First Hearing 28/28, Maestro 31/31 and cross-section mix preservation 25/25. Black Tie Encore and Final Movement passed, including measured automation on export. Browser drivers now target the actual trim handles and establish Draw levels mode before the phone audit. |
| Desktop and phone | Core Studio journeys passed 39/39 each at 1280×800 and 390×844. The stem desk, crate, three-bus and offline PCM journeys passed. A local Chromium run reached the populated saved-arrangement control in 266 ms. |
| Saved project and sound | A free-form DeepSeek turn produced one proposal from three real library recordings. The accepted proposal exported as 24-bit stereo PCM at 48 kHz, 28.407 s with a 0.5 s tail, and −4.13 dBFS peak. The saved project reopened, played and stopped via ordinary controls. The WAV and editable project copy live outside the repository. |
| Save failure | During an interrupted replacement, the previous version remains readable. A regression test caught the temporary save appearing as a second arrangement. The fix keeps temporary and abandoned writes outside the saved-project listing and quota. |
| Automated suites | The engineering run with the model offline recorded 929 Python passes and 12 skips. The five arrangement-store tests passed again after adding the failed-replacement regression. The frontend suite recorded 1,485 passes and one skip. The real model runs above exercised the configured cloud provider separately. |
| Packaging | The wheel and sdist passed the archive checks. A fresh environment installed the wheel, analysed and imported a test recording, and rendered a four-second CLI mix. |

**Regression replay.** From the engineering environment run `node tests/browser/abracadabra_journey.js --instrumental --freeform`. The exact-title path uses the same command without `--freeform`. For a real model, set `TWOBECOMEONE_PRODUCER_MODEL=deepseek-v4.1-flash:1017-cloud` and use `--live-model`. The scripted run needs Chromium, ffmpeg and the locked web/dev extras. Each run owns its scratch library and loopback port.

**Contract coverage.** A1, A2, A4, A4b, A6, A7, A8 and A10 have named assertions in `tests/frontend/abracadabra-compose.test.js`. A3 and A5 exercise corrections, stale passports and unavailable roles in `tests/test_abracadabra_server.py`. A9 and A12 use the urgent-router and urgent-wiring tests. A11 uses the replace tests and A13 the wait tests. Historical mutation controls were not rerun wholesale. The instrumental refusal and backend range mismatches were reproduced on the prior implementation before verifying the fixes.

**Static assets.** 1,954,512 uncompressed bytes in 111 files, up 346 bytes versus this checkout’s base and 1,303,607 bytes versus the historical 650,905-byte recorder baseline. This patch adds role-specific sample-rate validation and progress feedback. Largest files in bytes are `arrangement-producer.js` (225,219), `arrangement-panel.js` (125,345), `SignalsmithStretch.mjs` (113,867), `stem-desk-panel.js` (82,641) and `realtime-engine.js` (69,356).

**Follow-up listening and Producer capability.** Richard accepted the first DeepSeek audition. Free-form requests can now use `stem_passages(activity="steady")` to compare sections on the requested stem. In Chromium, DeepSeek selected Hold this feeling chorus 2 drums and solar eclipse - drake verse 1 bass under Rocket Man chorus 2. Solar rhythm exported at 48 kHz stereo, 24-bit, 28.407 seconds, −3.05 dBFS peak. The bass passage ends before the vocal. The earlier yellow brick road bass failed the activity check and the model substituted a named section. Prompt guidance alone failed on replay. The server now ends the search on ACTIVITY_UNAVAILABLE. The live replay returned zero actions and asked for another recording or section. The two focused Python suites passed 90 tests with one skip.

Richard listened to Solar rhythm and approved the sound.

**Remaining acceptance.** Observe an unfamiliar musician using the first-session instructions at desktop or phone width and record their first hesitation. Fresh Demucs separation on this machine needs a Demucs-capable environment and weights. The engineering run exercised existing Demucs stems, imported stems and the ffmpeg path. Public promotion needs its own release decision.

## The release Richard should be able to sit down and use

Start with an empty Studio. Bring in recordings, see when each is playable and which stems exist, and audition the material. Play two banks in Performance. In Arrangement, ask for the second-chorus vocal from one recording over drums and bass from two others. See precisely what will land, hear the suggestion against the original, keep it, then change a clip by hand. Stop or take over at any point. Save, reopen and export a WAV that plays the passage and levels Richard chose. The manual route must work with the model offline.

Ship when a musician can complete that session without a developer steering the controls, and the exported result passes both the engineering checks and Richard's listening check. Three parts per Producer idea and eight Arrangement lanes are settled. The Performance Desk remains the landing surface. Speech, a fourth part per idea, and a new engine are outside this release.

## Where to start

The README introduces the CLI and older deck workflow. Current product behavior extends through the Stem Desk, Arrangement and conversational Producer. Local main includes the December compose, urgent-command and server changes plus the audit fixes. The contract's draft status is historical. The shared wire example lives in `tests/fixtures/abracadabra-0/contract.json`. The local tracking ref was 30 commits behind main when this plan was written. That count establishes neither public release status nor test status. Recheck refs when preparing a release.

| Responsibility | Source of truth for a coder |
|---|---|
| Library identity, separation, persisted jobs, API | Python package under `src/twobecomeone/`, especially `studio.py`, `webapp.py`, `jobs.py`, `separator.py` and `migrations.py`. CLI callers share the underlying services. |
| Analysis and proposal | `listening.py`, `producer_agent.py`, `producer_brain.py`, the shared contract fixture and the Arrangement Producer. Model output is an intent. Validated commands own edits. |
| Workspace and controls | Vanilla JS under `studio_static/js/`, the persistent Studio shell, Performance Desk and Arrangement session. Follow [Black Tie](black-tie.md) for control hierarchy and the [navigation contract](never-lose-the-mix.md) for playback ownership. |
| Project and sound | `DawSession.apply` and `EditEngine.run` own Arrangement edits. The render plan feeds playback and bounce. Assets reference local media. Follow [Clockwork listening](clockwork-listening-procedure.md) and the surface-specific skills under `skills/`. |

## Implementation sequence

### 0 · Establish the release baseline — integration coder

Start in a clean worktree at the candidate SHA. Use the engineering setup in [Environments](environments.md), a scratch data directory and a second loopback port. Keep the owner's Studio, library, untracked experiments and personal files intact. Confirm Python imports from the worktree. Keep each run's exact SHA, environment, command and result together.

Run the focused checks first:

```sh
PYTHONPATH=src .venv/bin/pytest -q tests/test_abracadabra_server.py
node --test tests/frontend/abracadabra-*.test.js
```

Trace the three-recording request from Send to Python's passage response, browser validation, preview, one committed batch, Undo and immediate Stop. Exercise it in Chromium against the real API with three distinguishable fixture recordings. A scripted model answer is appropriate for repeatability. Record a separate result for a real configured model call. Map the A1–A13 clauses and their subcases to existing evidence, including the audit fixes at HEAD. Add a journey only for uncovered integration behavior. Run the two full unit suites once the environment is sound.

**Exit:** a reproducible baseline with the first broken user action, expected and observed results, or a complete successful run. Distinguish a missing fixture, an unavailable model, and a product failure. Use the findings to select work in 1–4. Close an already passing item with its evidence.

### 1 · Get from a recording to usable stems — backend and Library UI

Follow one upload through import completion, job submission, separation, Library refresh and a committed bank load. Check the same read paths with an existing track, a manually imported aligned quad and the ffmpeg fallback. Record which service owns each transition. Inspect persisted job and media state after restart during a scratch job. Fix reproducible cases of duplicate work, misleading readiness, stale progress or partial sets advertised as complete. Preserve content identity, user labels, role validation, byte limits and existing CLI import behavior.

On the frontend use the existing picker, job watcher and Crate bridge. At each stage the musician should see what can be played now, what is processing, and the available recovery action. Retrying a failed separation must preserve the playable original. On a failed bank reload, keep the prior lanes available.

**Exit:** API and UI agree on the same track and stem-set identities before and after retry and reload. A completed import with unavailable separation still yields a playable recording. A scratch library created with an older supported schema opens with its labels and media references intact.

### 2 · Make the first mix discoverable — frontend coder

Walk an unfamiliar musician through Choose Track, load A/B, solo a stem, set a section, compare a Producer idea, then place a passage in Arrangement. Record where they hesitate and which action they expected. Fix those specific obstacles using the accepted Black Tie layout. Prioritize selection versus loaded state, which section will play, who owns playback, and whether the current idea is being heard or kept. Keep advanced controls reachable. Reuse the one sidebar and existing actions. Give keyboard users a visible focus target after dialog close, job completion and failed actions.

**Exit:** the same journey works at 1280×800 and 390×844, including the modal rail, using pointer and keyboard. Capture fully loaded views and run the relevant accessibility checks. Navigation preserves the mix. Competing previews hand over playback. Report static asset growth under the [asset policy](static-asset-policy.md).

### 3 · Finish the three-source Producer journey — backend and Arrangement coders

Start from phase 0's failing clause. Pin the request, source identity, expected card fields and refusal outcome in the shared fixture before changing either end of the wire. Python resolves recording, stem role and passage against the current analysis. The browser claims the intended lanes at Send, stages bounded audio, dry-runs the full proposal and commits once. Surface the proposed source passages and any tempo adjustment in musician-readable terms. Preserve the contract's distinction between measured and entered tempo.

Exercise missing stems, stale analysis, a musician editing while the answer is pending, cancellation while analysis is pending, and a mixed-bank replacement. Keep current bank is the default. A late answer must leave the newer project, hand edits and current turn intact. Test typed Stop while the model never resolves. Preserve local-only handling of audio and the existing limits on transcript and model context.

**Exit:** one valid three-part idea can be auditioned, kept and undone as one edit. Every refused case preserves clip IDs, positions and gains. Failed measurement is disclosed and leaves the allowed audition path usable. The card and the exported audio identify the same sources.

### 4 · Trust the saved session and exported WAV — audio and persistence coder

Follow a hand-edited idea through seek into a trimmed clip, loop wrap, gain automation, Save, Open and export. Use distinguishable source regions so an incorrect offset is audible and measurable. Check saved project identity, asset references and reopened state. Hold an old save or decode pending while opening a second project, including reopening the same ID. Check which project receives the next edit and save. Where a failure reproduces, fix its owning clock, session or persistence boundary.

**Exit:** live and offline paths select the same source segment at the tested cue, automation meets the existing 0.1 dB tolerance, and the saved-state bounce is a 24-bit 48 kHz WAV with the documented ceiling and tail. A failure during save leaves a recoverable previous project. Run the relevant First Hearing, Maestro and Full House journeys. Richard listens to authorized real stems for entry timing, clicks, pitch and the transition, then compares the downloaded WAV. Record his verdict separately from PCM measurements.

### 5 · Deliver a reproducible local release — integration coder

Rehearse installation from the lockfiles in a clean worktree. Run a model-offline manual session and a configured Producer session. Exercise the CLI analysis/import/render path on scratch data after shared Python changes. Cover the minimum three-recording browser journey in CI if phase 0 found it only runs locally. Keep heavyweight GPU and real-song listening checks explicit in the release record.

Update the README around the actual first session, setup profiles, project recovery, export and current limitations. Include the release SHA, required capabilities, exact checks and any remaining failures. Use the existing release procedure for a separately authorized promotion.

**Exit:** another coder can install and replay the session using the documented fixtures. Full Python and frontend suites, affected browser journeys and Richard's musical acceptance all have recorded outcomes on the candidate or an explicitly identified equivalent build.

## Assignment and review

Issue phase 0 first. After that, Library/backend and workspace usability can proceed independently against a fixed API shape. Integrate Library identity changes before changing Producer passage resolution. Integrate Producer changes before final save/export and listening acceptance. Assign one owner to a shared fixture, session module or persistence contract per change. Keep each patch small enough to replay its failing case and revert independently.

**Copyable first assignment**

> At the current 2become1 candidate SHA, execute phase 0 of docs/studio-master-plan.md. Read AGENTS.md and docs/abracadabra-0-contract.md. Use a clean worktree, scratch media and a secondary loopback port. Trace one three-recording request through the normal Studio controls. Report the SHA, commands, source IDs, observed card and undo behavior, whether a real model answered, and the first missing or failing acceptance case. Distinguish checks passed, failed, skipped and unrun. Deliver a reproducible next ticket with its owning files and acceptance assertion.

For subsequent tickets, include the musician's action, dependency, owner, relevant contract, baseline reproduction, smallest change, and acceptance check. For an audio or state regression, demonstrate that the check fails for the original defect and passes after the fix. For an unresolved product choice, give Richard the exact audition or screen where his decision changes the implementation.
