# Eclipse selection previews · 12 December 2026

The [listening page instructions](../README.md#eclipse-listening-pages) cover direct commands and pinning. The Producer tool accepts `source="selection"`. Only the browser supplies the beat bounds and lanes. A change to the project, edit revision or current selection during rendering invalidates the result.

The offline engine renders through the end of the passage, starting at frame zero. This preserves the history of the mix. The selected channels are copied from the rounded start frame so a pin need not retain the earlier PCM. The 90-second render budget includes limiter lookahead. At 48 kHz, 90 seconds of stereo float32 output alone occupies 32.96 MiB. That calculation excludes source buffers, DSP and temporary allocations. Measure browser memory before extending the limit. The delivered passage is at most 30 seconds.

## Verification

- Run `node --test tests/frontend/eclipse*.test.js tests/frontend/take-compare.test.js` for command parsing, frame bounds, lane filtering under global solo, stale results, silence and compatible pins. The previous Eclipse command parser at `7736cb7` fails the new selection test.
- Run `.venv/bin/python -m pytest -q tests/test_producer_agent.py` for tool validation. The fake daemon covers accepted mode and refused model-supplied coordinates. No live Producer model was used in this test.
- Run `node tests/browser/first_hearing_journey.js --eclipse-range` for the export comparison with a soloed lane and a fade crossing the selection boundary. It checks the downloaded stereo WAV before playback gain, compares against both the intended and opening slices, and opens the page offline at 390×844.
- In a separate scratch run, a real ruler drag selected beats 128–160 with eight imported synthetic stems at 120 BPM in 4/4. The file held 768,000 stereo frames at 48 kHz, 24-bit. Maximum absolute sample difference from the 64–80 second full-export slice was 1.20 × 10⁻⁷ or less. Comparing two seconds early gave 1.03 and comparing from zero gave 0.97. The scratch run passed 23 checks. These measurements do not establish musical quality.

## Static assets

The tree has 114 files and 1,977,417 uncompressed bytes. The 2,348-byte increase from Eclipse at 1,975,069 bytes covers command parsing, range validation, pin compatibility and rendering. The five largest files are arrangement-producer.js (226,866), arrangement-panel.js (125,360), SignalsmithStretch.mjs (113,867), stem-desk-panel.js (83,645) and realtime-engine.js (69,356).

One local Chromium run reached Bring in stems in 216 ms. Desktop and phone Studio journeys each passed 39 checks including accessibility. The stem desk, stem crate and three-bus journeys passed. The stem desk audio capture passed eight signal checks.

The original First Hearing journey passed 31 checks. The separate `--eclipse-range` run passed nine. When appended to the long journey, the range download and offline playback succeeded but the subsequent reference export stalled in Chromium. That combined run was stopped. The cause remains open. The separate run starts a fresh browser and imports the same test songs.
