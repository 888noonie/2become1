# 2become1

## What it does

2become1 is a local-first mashup studio for combining two tracks without
uploading them to a third-party service. It analyzes tempo and key, suggests a
beat-grid starting point, can separate stems, aligns both sources to an output
BPM, and renders a loudness-managed mix. The project has two front ends over the
same engine: a FastAPI web Studio for drag-and-drop mixing, library management,
previews, and renders, and a CLI for analysis, import, separation, and scripted
mashups. Both store state in SQLite and keep media in a managed local directory.

The name is a deliberately cheesy nod to the Spice Girls. The engine is general
purpose: bring audio you own or have permission to remix.

## Your first Studio session

1. Start the web Studio using the install instructions below. In **Library**, open **+** and add a recording. You can play the full mix while separation runs. An imported set of four aligned WAVs also works.
2. In **Studio → Performance**, choose a recording for each bank, load its stems and press Play. Solo a lane or use the crossfader to hear how the two recordings sit together. An entry nudge moves one bank earlier or later on the next Play.
3. Open **Arrangement** to work on the eight-lane timeline. Use **Bring in stems** for a bank, or **Use in Arrangement** for one library stem. Choose the lane and bar, then trim, move, slip or draw levels. These controls work with the model offline.
4. With a tool-capable Producer, try “Put the second chorus vocals of Recording X over drums from Recording Y and bass from Recording Z at bar 9.” Substitute three exact Library titles. The Studio offers the second vocal chorus and the first analysed drums and bass sections. Add “and make them fit” to request a project-tempo fit. For a local Ollama model, start Studio with `TWOBECOMEONE_PRODUCER_AGENT=1` and select the installed model in the Producer panel. **Hear it** applies the idea so you can audition it with Play. **Hear mine** restores your version for comparison. **Keep it** accepts the edit, and **Undo** takes it back. Check the named sources and sections on the card.

   For a free-form request, try “Use chorus 2 vocals from Recording X. Find the most steadily active drums from Recording Y and bass from Recording Z. Fit the rhythm to the project and keep the vocals at natural speed.” The Producer can compare local waveform peaks across complete sections of each separated stem. This helps avoid quiet intros and isolated hits. Check the rhythm by ear with **Hear it**.
5. Name your arrangement and press **Save**. After a refresh, select it under **Saved arrangements** and press **Open**. **Export WAV** saves the arrangement and downloads a stereo 24-bit, 48 kHz bounce. Keep the local library with your saved arrangements so the media references resolve.

The [arrangement guide](docs/full-house-daw.md) covers clip editing, playback and export. The [environment guide](docs/environments.md) explains how to set up an engineering worktree or a Studio with Demucs.

Arrangement has no total decoded-audio cap by default. Large projects
can exhaust browser memory. Save before loading many stems. Clear
**Remove the total Arrangement memory limit** in Producer to restore
the session cap. Individual stem limits and Performance desk limits remain.

## Develop a vocal arrangement

Open a saved arrangement and choose **Jam together** in Producer. Pick a
position inside the vocal you want to keep. For example, try these messages
one at a time, replacing the position with one from your timeline.

- `Inspect 40 · 4 · 480` shows the clips at that moment, their source times,
  timed word counts and entrances in the next beat. This runs locally.
- `Develop 40 · 4 · 480` proposes a separate variation locally.
- `Develop 40 · 4 · 480 with model Recut two responses. Delay one by half a beat.`
  asks each selected Producer to choose from the available edits in one call.

Bars and beats start at one. A beat has 960 ticks. At an overlapping duet,
the most recently entered voice leads the new solo version. On a single
vocal source, the Producer can shorten responses, lower an echo by an octave
or leave space. Check the proposed changes, then choose **Save separate
version**. Open the copy under **Saved arrangements** to listen. The
original stays open until you switch.

Expand [Creative Brief](docs/resident-producers.md) for advice from Junior,
a one-off Astra consultation, or independent proposals from both. Astra
uses a signed-in Codex CLI on a loopback Studio. **Collaborate** shares
your brief with both Producers. **Develop … with model** sends numeric
choices, your direction and the brief. Keep private text out of these fields. The score uses saved word timings locally when
available. The [Living Score guide](docs/living-score.md) covers timing
and limits. For a new arrangement with library stems, see
[full track production and optional YouTube search](docs/abracadabra-0-contract.md#full-track-production-15-december-2026).

To use DeepSeek Flash 1214 as the launch default with an Ollama daemon that
offers it, set `TWOBECOMEONE_PRODUCER_MODEL=deepseek-v4.1-flash:1214-cloud`
before starting Studio. This is an external model. The repository fallback
is `qwen2.5:3b-instruct`. Check the model on the reply card. A running server
keeps its startup environment until restarted.

## Eclipse listening pages

With audio on the Arrangement lanes, ask the Producer **“Make an HTML preview of this mix”**. Choose **Download Eclipse HTML** below the conversation. Open the downloaded file in a browser and press Play. The page contains the arrangement title and up to the first 30 seconds of stereo audio. Anyone with the file can extract that audio. It works offline.

To share a passage, drag across the Arrangement ruler, choose all lanes or the selected lane under **Range on**, then say **“Make an HTML preview of this selection”**. Check the bars, duration and lane scope in the reply before downloading. The play cue stays where you put it. At 120 BPM in 4/4, drag from bar 33 to the start of bar 41 to hear bars 33–40 (16 seconds).

For a blind comparison of that passage, say **“Pin this selection for Eclipse”**, edit the mix, then ask for the selection preview again. Keep the same range, lane scope, tempo and meter. A silent or very short passage cannot be loudness-matched. Each passage can last up to 30 seconds. Studio renders from the beginning to preserve fades, automation and limiter history, so the selection end plus limiter lookahead must fit within 90 seconds. Only the selected audio goes into the file.

To try two drum entrances, select a chorus on **all lanes** starting where a drum clip begins, with a vocal playing in the passage. Ask **“Give me a spacious version and a driving version of this chorus”**. Download Eclipse, listen to Ember and Tide and pick one to reveal the difference. The vote stays in that tab. Back in Studio, say **“Offer spacious”** or **“Offer driving”**, then **Hear it**. **Keep it** accepts the fade and **Undo** restores your original. [See the musical choices and limits](docs/creative-interpretations.md).

For a blind comparison of the opening, say **“Pin this mix for Eclipse”**, make an edit, then press **HTML preview** or say **“Make an HTML preview”**. Ember and Tide play the shared duration from the start, with the louder take turned down to match integrated loudness. Switch with 1 and 2. Pick a favourite to reveal the labels. Reloading shuffles the labels again. The vote stays in the file's open tab.

**“Forget the Eclipse mix”** clears the pin and current download link. Opening another arrangement also clears them. Downloaded files stay on disk. When no mix is pinned, **HTML preview** uses the last measured handoff pair if available, otherwise the current mix. **“Make an HTML preview of the handoff”** explicitly requests that pair. A pending composition needs **Hear it** before it is on the lanes.

The direct commands work locally. A tool-capable Producer can also request a page with `create_preview_page`. Studio builds the file from its own player template and export audio. The model receives no audio and cannot supply HTML or a file path.

## What demonstrably works

- The Studio serves one same-origin app on loopback, with SQLite-backed
  projects, jobs, and a local media library.
- Two decks open Choose Track, which offers the library, a file upload, or one
  YouTube video. The library keeps source provenance and supports previews,
  renders with progress, downloads, and history.
- The Library has an empty add pane that opens that same Choose Track dialog.
- A finished upload or YouTube import keeps the original full mix and queues
  separation. Demucs produces vocals, drums, bass, and other when that extra is
  installed. Otherwise the components are center and sides, never relabeled as
  vocals. The import still completes if separation cannot be queued.
- The Studio sidebar queue adds a track that is already in the library. It does
  not paste YouTube links. The rest of that column is the instruction field and
  the agent reply. `drop the bass on deck A` cuts deck A low EQ by 12 dB and
  the reply is “I have dropped the bass to come in on the next suitable cue”.
- Analysis reports BPM, key, and duration, with first-beat/downbeat suggestions
  that can be corrected by hand.
- Mix settings include an explicit output BPM, overlay and A-to-B transition
  modes, and per-deck gain, pan, and 3-band EQ.
- Optional Demucs separation uses CUDA with CPU fallback. The ffmpeg method
  provides an honest center/side split, not isolated vocals.
- A short vocal phrase layer can be auditioned, committed, and undone; one
  committed layer can play alongside the Lead.
- The CLI can analyze, import, separate, and render a region-aware mash, or
  print the plan without writing files. The CLI `import` command does not queue
  separation, and tracks already in the library are not backfilled.
- Upload names are never used as storage paths, audio suffixes are allow-listed,
  and the Studio binds to loopback unless network access is explicitly enabled.

## Working limits

- Performance starts both banks on one clock. Use your ears to judge groove and phrase alignment. In Arrangement, Fit uses the measured or entered source tempo.
- Arrangement export currently accepts up to 32 clips. Project files store references to local media. The sidebar queue and loaded Performance banks last for the current browser session.
- Producer results depend on the selected model and its ability to use tools. The Studio reports missing sources, unavailable models and refused actions in the conversation.
- Torrent search is an experimental CLI-only helper.

## Install, run, inspect

Requirements: Python 3.11+, `uv`, and `ffmpeg`/`ffprobe` on `PATH` (`sudo pacman
-S ffmpeg` on Arch-based systems).

```bash
uv venv .venv
uv sync --frozen --extra web --extra demucs
.venv/bin/twobecomeone web
```

Open <http://127.0.0.1:8765>. Omit `--extra demucs` on a fresh environment if
you do not need stem separation. A later sync that drops the extra uninstalls
Demucs if it was already installed. Project data lives under
`~/.local/share/2become1/` (SQLite plus `tracks/`, `stems/`, `renders/`,
`artwork/`, and `waveforms/`); back it up.

Binding to a non-loopback address requires `--host 0.0.0.0 --allow-network` plus
an exact `--trusted-host <hostname>`. It stays unauthenticated; only enable it on
a network you trust.

CLI examples:

```bash
.venv/bin/twobecomeone analyze track_a.mp3 track_b.mp3
.venv/bin/twobecomeone separate track.mp3 -o stems/ --method demucs
.venv/bin/twobecomeone mash anchor.mp3 lead.mp3 --anchor-start 32.4 \
  --lead-start 18.1 --duration 30 -o out.mp3
```

`import` and `analyze --json` are also available. There is no hosted demo: the
homepage demo URL returns 404, and mixing requires the local ffmpeg/Torch
backend, so a static host could only show the interface.

## Tests and build evidence

CI runs the Python and JavaScript suites, checks the distribution archives and exercises Studio controls in Chromium. Run the commands from an engineering worktree with the development dependencies installed.

```bash
.venv/bin/pytest -q
npm ci && npm test
npm run test:browser    # needs Chromium
node tests/browser/abracadabra_journey.js --instrumental
```

Agent notes for the library, the sidebar, and separation tests are in
[AGENTS.md](AGENTS.md).

## Limitations and dependencies

- Hard dependencies: Python 3.11+, NumPy, SciPy, and ffmpeg/ffprobe. The web
  extra adds FastAPI, uvicorn, and python-multipart. Demucs and Torch are optional
  and large; a single render worker keeps jobs from competing for GPU memory.
- YouTube import requires `yt-dlp` on `PATH`, but `yt-dlp` is **not declared** in
  `pyproject.toml`. This is a known packaging gap; without a separate install,
  YouTube import fails.
- Tempo/key detection and grid placement are estimates. Pitch matching preserves
  major/minor mode, but matching tonics does not guarantee harmonic
  compatibility; the plan warns when source modes differ.
- Guardrails: 750 MiB per upload, 30-minute audio limit, bounded process
  deadlines, and at most 32 queued or running jobs per process.
- Network mode is opt-in and unauthenticated. The default is loopback only, with
  no accounts, cloud sync, or remote upload path.

## Licence

MIT. See [LICENSE](LICENSE).
