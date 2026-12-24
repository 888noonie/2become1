# Soundcheck

## Phase 1 · Make a private audition

In Arrangement, open Soundcheck and press **Render private draft**. Each render creates a new entry with the arrangement name and time. Choose an entry and press **Listen** to use the shared preview player. Starting preview pauses the active performance through the Studio's normal playback handoff. Rendering starts no playback and leaves the current project, undo history, Save destination, Open saved list and Library alone.

The result includes a full 48 kHz stereo 24-bit WAV, the project used to render it, duration, sample peak and RMS across both channels including the half-second export tail. Silence displays as −∞. Sample peak does not measure intersample peaks. RMS does not measure perceived loudness. Measurements give no judgement of phrasing or musical quality.

## Fine edits in Arrangement

With Draw levels off, hold Ctrl and drag with the left mouse button over one clip in either direction. Release to open Focus with that source span and the tools expanded. Ctrl-click opens the full clip. The Focus button and F still work. In Focus, refine In and Out or loop the original source. **Apply gain** sets an absolute clip level. **Mute selection** isolates a silent clip that can be reopened and unmuted. Both use one undo step. Clip gain, fades, trim and split remain available under the whole-clip controls.

The selection uses source seconds relative to the decoded asset, including any existing slip or stretch. Edits require the selection to be inside the clip. Each resulting piece must be at least 1/64 beat. The ordinary split command adds micro-fades and clamps outer fades. Stretch processing restarts on each piece, so material adjacent to the split can sound different. The raw source preview bypasses mute and other clip processing. Use Arrangement playback or Soundcheck to check the edited result.

## Shared draft boundary

- `DawSession.createAudition(name, { project, commands })` accepts a detached project and ordinary EditEngine commands. It defaults to the current snapshot. A scratch EditEngine validates the batch. Missing sources use private staged decoding under the existing audio budgets. New or Open during rendering retires the result before submission.
- `renderAudition` shares Export WAV's plan, Signalsmith, limiter and encoder. The export limit of 32 clips applies after splits. Non-finite output is refused.
- `POST /api/auditions` receives multipart name, project JSON and audio. The server checks the Studio WAV layout, measures the actual PCM, and publishes the new project last. The server trusts the local renderer for the correspondence between project and sound. It does not independently render the JSON.
- `GET /api/auditions`, `GET /api/auditions/{id}` and `GET /api/auditions/{id}/audio` provide the list, project with measurements and playable WAV. Storage is under the Studio data directory in `soundcheck/`. Private means separate from saved songs and the Library. Clients with Studio access can read it. The usual 200-document store limit applies. WAVs use about 17 MB per minute. There is no automatic pruning or deletion UI in this phase.

## Verification

On a disposable loopback Studio an eight-second separated Ellie vocal was rendered through the actual Chromium offline graph. The central selection (2–6 s, excluding 10 ms at either edge for measurement) had absolute peak 0.71683 in the control and zero after mute. Before the cut both peaks were 0.19195. After the cut the control peak was 0.57170 and the edited peak 0.51127. This is a measurement only. Check split boundaries by ear. The tested Soundcheck and Focus views had zero serious findings in the project accessibility checker at desktop and mobile widths.

## Phase 2 · Review a transition

In Arrangement → Soundcheck, select a private draft or render one. Press **Check transitions**. The picker starts at the first flagged edge, or the earliest edge if none were flagged. Choose any listed entrance or exit. **Hear A** starts the shared preview three seconds before the edge, clamped at zero, and continues until stopped or interrupted.

Choose an alternative fade and press **Render B**. The scratch engine starts from the selected draft's project, even if the live Arrangement has changed. The only edit is a longer fade (up to half a second added, capped by the opposite fade) or a shorter one (half the current duration). Changes smaller than 5 ms are omitted. An entrance with a level rise or an exit with a level drop offers the longer fade first. Compare the new measurements and press **Hear B** to start from the same cue. The comparison restarts at that cue each time. It does not sync two transports. B is another entry in the private list. The original draft and live timeline are unchanged. Reopening the panel keeps the takes and clears the comparison view.

`GET /api/auditions/{id}/transitions` reads the stored WAV at internal clip starts and ends with a complete half-second on both sides. Muted clips and inaudible lanes under mute/solo are excluded. Simultaneous edges share measurements. The names of clips spanning an edge come from timeline overlap and do not prove those clips are sounding. The values describe the whole stereo mix. They cannot identify a stray chord or assign a level change to one particular stem.

- A level step is an RMS change of at least 6 dB. An exactly silent half-second is marked separately.
- A low-end rise requires a 6 dB rise through a fourth-order 180 Hz low-pass and an ending level above −36 dBFS.
- A brief dip means the central 100 ms is at least 12 dB below both sides, with both sides above −45 dBFS.

These are review cues. Intentional breaks and accents can trigger them. Each alternative still needs listening. The checker covers clip edges, so changes inside one continuous recording can go unmarked.

In the original Piano Edition master, the 75.48 s entrance measured −36.5 to −28.6 dBFS, with a low-end rise. A separate scratch Studio test used an eight-second excerpt from Ellie's vocal. The longer entrance fade changed the half-second after the cut from −22.6 to −27.9 dBFS. Both previews sought to the same cue. The desktop gain dot received pointer hits over a selected clip and Ctrl-drag through the dot still selected audio. The 390 px view fit the viewport. The project accessibility checker found no serious issues on either viewport.

## Phase 3 · Audition Room

Open **Arrangement → Soundcheck**. The three newest drafts have cards. Page through older ones or toggle **★ Keepers**. Choose **Play** for the shared preview or **Review** for the measured transitions above the cards. Use **Refresh drafts** to pick up work from another client or the Producer while the room is open. Each waveform shows 96 equal-time peak magnitudes from the stored stereo WAV with square-root display scaling. A missing waveform is labelled.

**Keep** bookmarks the bounce. Click the star again to remove the bookmark. **Add to Open saved** copies the exact stored project into a fresh arrangement with a short draft ID in its name. Each promotion creates a new copy. Neither action loads the copy, retargets Save, changes Undo, or adds anything to the Library. Open the copy from Saved arrangements when ready. It still needs its source stems to edit and play. The private WAV remains available if those stems disappear.

## Phase 4 · Producer and MCP

Type **audition** in Arrangement Producer chat to bounce the current timeline. On a Develop proposal, **Audition variation** bounces the proposed commands on a scratch engine before placement. A stale proposal is refused. The existing Save separate version action remains available. Rendering starts no playback. A submission that has already reached the server can finish even if you move on.

An MCP collaborator can now start from a saved arrangement or a private audition, edit on a detached project, render a private WAV, review its transition measurements and propose another version. See [the MCP guide](../tools/studio-mcp/README.md). Restart the Studio backend and reconnect the MCP client after updating. No audio is sent to a model.

## Phase 5 · Musical memory

Under **Musical memory**, choose softer or louder per role. **Original** removes that preference. Choices and keeper IDs live in the Studio data directory under `soundcheck/preferences.sqlite3` and are shared with trusted Studio clients. This version remembers deliberate choices only. Playing a draft or keeping it does not teach a gain preference.

**Try my levels** on a card uses that draft as the base. **Audition with my sound** in Producer chat uses your live arrangement as the base. Both create a separate bounce. Each invocation adds or subtracts 1 dB on matching unmuted clips within the clip gain limits, preserving relative differences except at the limits. Applying again to a revised draft stacks the change. Percussion follows drums and unclassified material follows other, as in Add to Library. Track levels and automation stay intact. No memory is applied silently on save, playback or export.

### Checks

A disposable Studio with a real separated vocal produced an 8.5 s bounce including the export tail. A −3 dB track edit and +1 dB vocal preference moved sample peak from −8.89 to −10.89 dBFS. Muted Chromium checks covered marking a keeper, changing memory, rendering a revision, promoting it, reopening the editable project and requesting a Producer audition. The project accessibility audit reported zero serious findings at 1280×800 and 390×844. Listening acceptance remains with the musician.

## Saving versions of an editable arrangement

Click the floppy disk beside **Save**. **Save as** suggests v2 or increments the version suffix in the current title. Type a different name or use the suggestion, then press Enter or **Save version**. Subsequent saves target that version. The original stays in Saved arrangements. Cancel or Escape leaves the target alone. Each copy gets a fresh ID even if another saved song already uses that title. Auto-save remains off.

Verified in a disposable Studio with a separated vocal. The original saved document stayed byte-for-byte identical after Save as and Save. Both writes used the new ID. The next dialog suggested v3 and Escape closed it. The project accessibility checker found no serious issues at 1280×800 and 390×844.
