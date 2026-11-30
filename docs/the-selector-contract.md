# The Selector: the Producer that finds, matches and brings in material

Contract between the server tool loop (`src/twobecomeone/producer_agent.py`)
and the Arrangement Producer card (`js/components/arrangement-producer.js`).

## Why

The musician can search the library, bring a song in as A or B, and ask for an
idea. The Producer could only do the last of those. The Selector gives the
Producer the same reach: it researches with read-only tools on the server, then
the browser carries out at most three kinds of action through the paths the
musician's own buttons already use. Nothing new can edit the project.

## Enabling

`GET /api/producer/model` gains `agent: bool`. It is true when the model is
available AND (`TWOBECOMEONE_PRODUCER_AGENT == "1"` OR the model name ends in
`cloud`), and false when `TWOBECOMEONE_PRODUCER_AGENT == "0"`. The loopback rule
for `TWOBECOMEONE_PRODUCER_URL` is unchanged: a cloud model is relayed by the
local Ollama daemon, the Studio never holds a key.

## Request

`POST /api/producer/agent` with the same body as `/api/producer/converse`:
`{message, project, history}`.

## Response 200

```json
{
  "reply": "plain words for the musician (1-3 sentences)",
  "steps": [{"tool": "search_library", "args": {}, "summary": "5 tracks with vocals, 118-130 BPM"}],
  "actions": [
    {"type": "bring_in", "group": "B", "track_id": "...", "title": "...", "bpm": 124.0,
     "start_sec": 30, "seconds": 60, "replace": false, "why": "..."},
    {"type": "propose", "intent": { "...": "a converse intent, already validated" },
     "resolved": {"song": "B", "trackId": "...", "lyricMatches": [], "lyricsAvailable": false}},
    {"type": "transport", "op": "play"}
  ],
  "notes": ["the idea was refused: ..."],
  "refused": [{"tool": "propose", "error": "fixed public sentence"}],
  "model": {"provider": "ollama", "name": "...", "local": false, "elapsedMs": 1234}
}
```

- `refused` lists only refusals the model did not recover from: a refused
  idea followed by an accepted one, or a refused bring_in for a group that was
  brought in after all, stays in `steps` but is not reported as a failure.
- `resolved` is `{}` without a quoted lyric. The browser uses it only when its
  `song` and `trackId` equal the reconciled intent's song and that group's
  current recording.

- `actions` may be empty (an answer only). Order is the order to carry out.
- At most two `bring_in` (one per group), at most one `propose`, at most one
  `transport`, in the order bring_in → propose → transport.
- `seconds` is 30, 60, 90 or "full". `start_sec` is 0..(duration - 1).
- `propose.intent` is exactly what `/api/producer/converse` returns as
  `intent`, validated with the same vocabulary the project would have after
  the listed bring_in actions.

## Errors

503 `PRODUCER_MODEL_UNAVAILABLE` when the model is unavailable, does not
support tools, or `agent` is false. 400 `PRODUCER_EMPTY` for an empty message.
The browser falls back to `/api/producer/converse` on any 503.

## Server tools (read only, executed on the server)

| Tool | Args | Returns (compact) |
|---|---|---|
| `search_library` | query?, role?, bpm_min?, bpm_max?, tempo_family?, key?, key_match?, genre?, limit<=10 | rows: track_id, name, bpm, key, camelot, key_confidence, roles (complete demucs/imported quad), genre |
| `match_tracks` | track_id, role?, limit<=10 | ranked rows with score, tempo stretch %, key relation, shift, reasons |
| `compatibility` | track_a, track_b | the compatibility dict |
| `track_sections` | track_id | sections: id, name, start/end seconds, confidence. Never lyrics for a cloud model. |

Action tools (`bring_in`, `propose`, `play`, `stop`) are validated on the
server and returned as actions; the server never edits a project. An invalid
action (unknown id, no separated stems, bad section) is returned to the model
as a tool error so it can choose again. At most 6 model rounds per request.

## Browser rules

- Only Arrangement surface, only when `agent` is true; Decks mode and the
  existing local phrase paths keep running first, unchanged.
- `you-play` mode: no action is carried out; the reply says so.
- Ownership (round three): `DawSession.generation` is bumped synchronously
  when New, Open (even the same id) or dispose starts; `bankRevision.{A,B}`
  is bumped by any change to a bank's lanes, clips or referenced assets (and
  the master tempo). `claim(banks)` returns a token, `owns(token)` checks the
  generation and every claimed bank, `current(token)` the generation only.
  Every Selector turn, Replace/Keep card and Bring in click holds a token and
  checks it after each await, before each commit, idea, Play and UI write; a
  retired operation writes nothing, decodes publish no PCM and charge no
  budget. Take over and a newer turn retire a turn too (`conv.turn`,
  `conv.epoch`, `conv.cancelled`).
- `bring_in` uses the panel's own Bring in path (one undoable import). A group
  that already holds clips is replaced only after the musician presses
  Replace on the card (see Audit round two); words never authorise it.
- `propose` goes through `applyIntent` + `settle`, so it is an idea with
  Hear it / Keep / Undo, exactly like a conversational idea.
- The card shows the reply and a collapsible "What I checked" list of steps.

## Honesty

The model never hears audio. Replies cite the measured numbers (tempo stretch
needed, key relation, key confidence). Never "beat matched". Low key
confidence is said.

## Evidence (2026-11-29)

- Key detector: real library dry run went from 12/12 "F major" to eight
  different keys; Rocket Man reads A# (B♭) major and Goodbye Yellow Brick Road
  F major. The old detector is the negative control in
  `tests/test_key_detection.py`.
- Live in Chromium on a reflink copy of the owner's library, model
  `deepseek-v4.1-flash:1017-cloud`: "Bring in Rocket Man as A, then find me the
  song whose vocals fit it best and bring that in as B" searched, ranked
  (best 0.85, half-time, 0 % tempo stretch), read both songs' sections and
  brought both in (two Undo steps). "Lay B's chorus vocals over Rocket Man at
  bar 9" became an idea with Hear it / Keep / Reject.
- That run found a real defect: Fit to project tempo read the 68.8 BPM passage
  literally and would have played it at 2x in the 137.6 BPM project. The
  Selector now keeps a half/double-time passage (within 2 %) at its own speed
  unless the model chose a speed; the card then says "at its own speed".
  The Arrangement's own Fit button still ignores tempo families (follow-up).
- Tests: Python 70 passed / 5 skipped (agent, listening room, matching, crate);
  phase 0 set 150 passed. Frontend 475/475.
- Static assets: 1,675,685 bytes in 106 files, +6,873 over `b656ab6`
  (1,668,812): the Selector turn in `arrangement-producer.js`, `importTrack`
  in `arrangement-panel.js`, and the "What I checked" CSS. Nothing minified.
- No AI listened to any audio. The PM's listening check is still open.

## Audit round (2026-11-29, Codex GPT 6.2 Sol)

An independent audit found 11 defects; all were verified against the code and
fixed, each with a regression test that failed on the earlier code.

- `propose` carries `resolved` (the Studio's own lyric search, as converse
  returns it). Transcript words never appear in a tool result sent to the model.
- Tool errors sent to the model are fixed sentences; raw exception text (paths,
  ffmpeg stderr) goes only to the server log. Malformed arguments become tool
  errors, never a crash. A refused step has `ok: false` and `error`; the card
  shows "Refused: <error>".
- A bring_in that replaces a group removes that group's clips from the
  vocabulary the idea is validated against.
- The half-time safeguard resolves the group from the section, clip or lane id
  when the intent has no `song`.
- (Superseded in round two by the Replace / Keep confirm.) Replacing an occupied group needed the musician's sentence to ask for that
  group (`replaceAuthorised`: a replace verb and the group or its title in the
  same clause, no negation). "Replace A … leave B alone" swaps A only (checked
  live).
- `DawSession.importGroup` takes `{signal, isCurrent, expectedClipIds}` and
  re-checks after the last decode: a cancelled turn, a different open project,
  or lanes that changed since authorisation apply nothing.
- The card carries out every action first and then writes the words. On any
  failure it shows the Studio's own account, and Play does not run after a
  refused idea. Selector Play goes through the panel's Play (exclusive-play).
- `rekey` no longer constructs `StudioService` (whose startup marked running
  jobs interrupted). A dry run opens the database read-only; a schema older
  than this build is refused, not migrated.
- Match reasons name both BPMs and the family ("half-time: 64.0 BPM against
  128.0 BPM, no tempo stretch needed").
- Tests: frontend 487/487; Python 79 passed / 5 skipped (agent, matching,
  rekey, key detection, listening room). Static assets 1,682,447 bytes in 106
  files (+6,762 over 1,675,685).
- Live on 8799: Rocket Man A + best vocal match B (0.85, half-time, no
  stretch); "Lay B's chorus vocals in at bar 9 as an idea and play it" became
  an idea "at its own speed" and played through the panel's Play.

## Audit round two (2026-11-30, Codex sweep of round one)

The sweep found round one partial on six findings and three new blockers;
all were fixed with fail-first tests.

- **Replacing a song is confirmed with a button, never read from words.**
  When an action would bring a song into a group whose lanes hold any clip,
  nothing runs; the card says what it would do and offers
  `Replace B (“old”) with “new”` and `Keep B` (one combined confirm when both
  groups are occupied). Replace runs the whole action list as a new turn with
  guards captured at the press; Keep runs nothing. The confirm expires on a
  new message, Take over, a mode change, New/Open or any edit to that group's
  lanes. The model's `replace` flag authorises nothing.
- Turn, epoch and project identity are captured when Send (or the musician's
  own Bring in) is pressed and re-checked after every await; a stale result
  writes nothing, says nothing and changes no button (per-row request token).
- `importGroup` compares a fingerprint of the group's clips (every field), so
  a hand edit that keeps clip ids still stops a replacement.
- The card's account lists every completed action in order and what failed;
  the model's reply is shown only when nothing failed or was refused.
- Bank membership on the server is by lane index (A 0-3, B 4-7) and the
  vocabulary projects the post-import lane names.
- The half-time safeguard applies only to a newly placed passage, never to a
  gain/fade/move/trim edit.
- `rekey`: a real run opens `mode=rw` and never creates a database; a dry run
  causes no filesystem writes (`immutable=1` when no WAL file exists).
- Tempo words: "same tempo" only without stretch, otherwise "same tempo
  family"; explicit non-object tool arguments are refused.
- Tests: frontend 506/506; Python 89 passed / 5 skipped. Static assets
  1,691,066 bytes in 106 files (+15,381 over 5d57231's 1,675,685: the confirm
  card, the action account and the fingerprint guard).
- Live on 8799: empty lanes took Rocket Man and the best vocal match with no
  prompt; "Swap B for NOKIA" changed nothing until Replace was pressed, then
  replaced B as one Undo step.

## Audit rounds three and four (2026-11-30)

- One ownership mechanism replaced the ad-hoc guards: `generation` (bumped
  synchronously when New/Open/dispose starts), the EditEngine identity,
  `bankRevision.{A,B}` (lanes, clips and referenced assets of each bank) and a
  separate `tempoRevision` (master tempo and meter). `claim(banks, {tempo})`
  returns a token; `owns` checks generation, engine, the claimed banks and,
  when claimed, the tempo. Bring in does not claim the tempo, so one import
  adopting its tempo never refuses another.
- The Selector claims both banks and the tempo at Send; an answer whose
  actions touch a bank (or, with an idea, the tempo) that changed while the
  model thought does nothing and says so. The claim is carried through the
  passage decode and re-taken only at that operation's own commit.
- Retired work publishes nothing: decodes stage import PCM until the commit,
  charge each URL once, and charge nothing when retired; late listening
  results are dropped; Play checks ownership after preparation and resume,
  right before the engine starts.
- Wording is outcome-based: on a clean turn the model's reply (its musical
  reasoning; it is told not to claim playback) is followed by the Studio's
  own sentence about what was brought in, whether the idea is waiting behind
  Hear it or on the lanes, and whether anything is playing. Space on a
  focused button never reaches the Arrangement shortcuts.
- Server: refusals are judged by final outcome in call order; the rekey dry
  run reads a backup-to-memory copy (SQLite may create empty sidecars);
  first-import tempo is projected only for a project with no clips; "same
  tempo" only when the displayed BPMs and the displayed stretch agree.
- Tests: frontend 545/545; Python 97 passed / 5 skipped. Static assets
  1,707,646 bytes in 106 files (+16,580 over c2f3f38's 1,691,066).

## Round five and close of Phase 1 (2026-11-30)

- A fresh Selector idea while another is heard is dry-run on a scratch copy
  with the heard idea taken back; only then is the old idea removed and the
  new one offered, as that operation's own commit. Hear mine still returns
  the pre-idea arrangement (checked live).
- On a turn that carried out an action, the card shows the Studio's outcome
  sentences and the actions' `why` reasons ("Why: …", "Why this idea: …"); the
  model's free reply is shown only on answer-only turns and bring-in-only
  turns. `propose` now carries `why` (required in the tool schema).
- Place on lane claims the project at the click. Banks the model only read
  (a match or compatibility reference) are plan dependencies. A prepared
  engine whose project retired is disposed. Staged imports recheck the live
  PCM total before publishing; a refused passage publishes nothing.
- Tests: frontend 557/557; Python 98 passed / 5 skipped (agent, matching,
  rekey, key detection, listening room). Static assets 1,717,622 bytes in
  106 files (+26,556 over c2f3f38).

### Known limits (accepted, not fixed)

Phase 1 closed after four independent Codex sweeps by owner decision; the
review loop was converging on contrived timing races. Not re-audited after
round five:
- The plan-dependency scan treats any step argument equal to a bank's track
  id as a read, so an incidental mention makes that bank a dependency (it
  refuses more, never less).
- A fresh idea that has no commands once the heard idea is taken back keeps
  the heard idea and says "That is already how it sounds."
- Undo back past a superseded idea is covered by Hear mine live, not by a
  dedicated test.
- The full Python suite was not run (it fills /tmp); three HTTP route tests
  stalled in Codex's sandbox but pass here in the targeted set.
- No AI listened to audio. The PM's listening acceptance is still open.
