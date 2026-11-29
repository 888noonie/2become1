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
    {"type": "propose", "intent": { "...": "a converse intent, already validated" }},
    {"type": "transport", "op": "play"}
  ],
  "model": {"provider": "ollama", "name": "...", "local": false, "elapsedMs": 1234}
}
```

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
- After every await, the turn must still be live (`conv.turn`, `conv.epoch`,
  `conv.cancelled`); a late answer writes nothing.
- `bring_in` uses the panel's own Bring in path (one undoable import). A group
  that already holds clips is replaced only when the action says `replace`
  AND the musician's sentence asked for it (replace / swap / instead / change);
  otherwise the reply says which song holds that group and how to ask.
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
