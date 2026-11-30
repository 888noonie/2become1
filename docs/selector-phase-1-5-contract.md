# The Selector, Phase 1.5: the conversation

Status: DRAFT, written by Opus on 2026-11-30, for Richard to approve before any worker starts.
Base: `claude/the-selector` at `b07ed8b` (Phase 1 closed; see `docs/the-selector-contract.md`).
Phase 2 (YouTube search plus a fetch you approve) builds on this. Phase 3 (UX/UI) restyles it.

## What the musician gets

1. **One chat panel** in the Arrangement's Producer. It shows your messages, the Producer's replies and what each turn did, scrolling, with the input at the bottom.
2. **Chat history.** Earlier turns go to the model as a real conversation, not a one-line recap.
3. **A model drop-down** listing the models registered on the loopback Ollama daemon, with the ones that cannot work shown greyed out and the reason given.
4. **A thinking selector**, shown only when the chosen model supports thinking.
5. **Controls bridged as tools.** Everything the edit engine and the transport can do, the Producer can do through the same code your buttons use. A few presses stay yours (see "Who presses").

## Rules that do not move

- **There is one Producer.** The chat panel replaces the Selector card's input and output inside the existing `arrangement-producer.js`. It does not add a second Producer, project, history of edits or transport. Hear it / Keep / Undo, the Replace confirm and the ownership tokens from Phase 1 stay exactly as they are.
- **There is one action path.** A control and a Producer tool call run the same registered action. That action goes through `DawSession.apply` → `EditEngine.run` (validated, atomic, undoable) or through the existing transport methods. No action may write ProjectState directly.
- **The words shown come from outcomes.** On a turn that carried out an action, the panel shows the Studio's own sentences plus each action's `why`, and not the model's free reply. This is unchanged from Phase 1.
- **Ownership.** A turn claims the project, both banks and the tempo at Send. Every action checks `owns(token)` before it runs. If something changed, the turn does nothing and says so, as in Phase 1.
- **Privacy.** No audio goes to any model. Heard words never go to a `*cloud` model. Chat history is plain text kept in the browser and sent only to the loopback daemon. It is never written into ProjectState, saved arrangements or logs.
- **Security.**
  - `OLLAMA_API_KEY` comes from the environment only.
  - The daemon must be on loopback.
  - `mistral-large-3:675b-cloud` is refused by name.
  - The `mistral-large` family is off by default (the deny list is in `producer_brain.py`; Richard can lift it).

## Models

`GET /api/producer/models` returns:

```json
{"default": "deepseek-v4.1-flash:1017-cloud",
 "models": [{"name": "gpt-oss:120b-cloud", "cloud": true, "tools": true,
             "thinking": ["low", "medium", "high"], "usable": true, "reason": null}]}
```

- **Source.** The list comes from `/api/tags` on the configured loopback daemon. Capabilities come from `/api/show` (`capabilities` containing `tools` and `thinking`).
- **Caching.** Results are cached for 60 s, and a daemon error is reported, never guessed.
- **Usable.** A model is usable only when its capabilities include `tools` and it is not on the deny list. Embedding models (`embeddinggemma-2:270m`, for example) and denied models are listed with `usable: false` and a reason.
- **Thinking.** The `thinking` field is `[]` when the model has no thinking capability, `["on"]` when it is on/off only, and `["low","medium","high"]` for models known to take levels (the gpt-oss family). This list is a fixed table in code with a test, and the table is the place to add a family.
- **Default.** The default is `TWOBECOMEONE_PRODUCER_MODEL`, as today.
- **Untested models.** "Usable" means the daemon says the model can call tools. It does not mean the model is good at our tools. The drop-down marks the default as "tested". Every other model is "not yet tried in the Studio" until a successful turn on it in this session.

The request body (`ConverseBody`) gains:
- `model`: optional, and it must be a usable name from the list, otherwise `PRODUCER_MODEL_REFUSED` with the reason;
- `think`: one of `off|on|low|medium|high`, defaulting to `off`. A level the model does not take is refused, never quietly mapped.

The server passes `think` to `/api/chat`. The timeout is 120 s with thinking off and 240 s for any thinking level. The response reports `{model, think, seconds}` as used.

The model's thinking text is not shown in Phase 1.5. It is unchecked free text, the same as a reply, so only its duration is shown. This can be revisited in Phase 3 as a collapsed "model's reasoning (unchecked)" section.

## History

- **Kept per project in the panel.** It survives moving between sections (keepAlive) and is cleared by New and Open. A page refresh loses it, and the panel never claims otherwise. Saving it to disk is a later, separate choice.
- **Display.** Up to 100 turns are shown.
- **Sent to the model.** The last 8 turns are sent as `user` / `assistant` messages, capped at 6,000 characters in all, oldest dropped first.
- **What an assistant turn contains when sent.** It is the turn's outcome sentences and `why` lines, which is what the musician saw. It is not the model's raw reply or tool traffic. The model therefore remembers what happened, not what it hoped would happen.
- **Request limit.** `ConverseBody.history` becomes at most 16 items. Each item is `{role: "musician"|"producer", text ≤ 600}`, and anything else is refused.

## Actions (the bridge)

`studio_static/js/arrangement/actions.json` is the single descriptor file. Opus writes it before the workers start. Python reads it (packaged with the static files) to build the tool list. The browser imports it to build the registry. A parity test on each side fails if the two disagree.

Each entry is `{name, description, args (JSON Schema), tier, runs}`. `runs` names the edit command or DawSession method behind it.

| Group | Actions | Tier |
|---|---|---|
| Transport | play, stop, pause, seek (bar), setLoop (bars) | free |
| Mixer | setTrackVolume, setTrackPan, setTrackMute, setTrackSolo, setTrackEq, setMasterVolume | free |
| Clip | moveClip, trimClip, slipClip, splitClipAtBeat, setClipGain, setClipFades, duplicateClip, setClipStretch, setClipPitch, stretchClipKeepingSource | free |
| Lane | setTrackName, setTrackGainEnvelope, setTrackPanEnvelope | free |
| Tempo | setMasterBpm | free, and the turn claims the tempo |
| Ideas (Phase 1) | bring_in, propose | as Phase 1 (Replace confirm) |
| Arrangement | save (new name) | free |
| Arrangement | save over an existing name, deleteClip, newProject, open | **confirm**: a card with the two buttons, as with Replace |
| Owner only | export, Full length, YouTube fetch (Phase 2) | **owner**: the Producer gets everything ready and puts your button in front of you; it never presses it |

- **Free actions** run straight away, one undo step per turn (one batch). The panel says what changed. "Mute B's drums" is an instruction, not an idea, so it does not need Hear it. A turn whose actions change the arrangement substantially (more than moving levels and transport) goes through `propose` and Hear it as in Phase 1. The rule is in code: any clip, tempo or lane-envelope action makes the turn an idea.
- **Musician first.** Any control the musician moves while an idea is heard or can be undone stays theirs, exactly as AGENTS.md says.
- **Addressing.** The model addresses lanes as `A1–A4` / `B1–B4` with the role names the tools gave, clips by the ids in the session text, and times in bars. The browser converts bars through `time-math.js` only.
- **Errors.** Each action's result is `{ok, said}` or `{ok:false, code, said}`, and `said` is a sentence for the musician. An unknown action name or bad arguments are refused whole on the server before the browser sees them.
- **Limits.** A turn carries at most 12 actions and 6 model rounds (unchanged).

## Who builds what (file ownership)

Each writer gets its own worktree and branch off `b07ed8b`, and Opus merges. Four writers, not six: the crew limit is a ceiling, and a fifth or sixth worker would only share files.

| Worker | Branch | Owns (only these) | Builds |
|---|---|---|---|
| Opus | `claude/selector-chat` | `actions.json`, this doc | the descriptor, briefs, merge, review, live check |
| DSF4 #1 (models) | `claude/s15-models` | `producer_brain.py`, `webapp.py`, `tests/test_producer_models.py` | `/api/producer/models`, capability cache, deny list, think table, `ConverseBody.model/think`, `resolve_model(name, think, env) -> cfg` |
| DSF4 #2 (agent) | `claude/s15-agent` | `producer_agent.py`, `tests/test_producer_agent.py` | multi-turn history, tools from `actions.json`, argument validation, think and timeout passthrough via `resolve_model` (monkeypatched until merge), `{model, think, seconds}` in the response |
| Sonnet #1 (bridge) | `claude/s15-bridge` | `js/arrangement/action-registry.js` (new), `daw-session.js`, `edit-api.js`, `arrangement-panel.js`, `tests/frontend/action-registry.test.js` | registry built from `actions.json`, tiers, ownership checks, one batch per turn, results as `{ok, said}` |
| Sonnet #2 (chat) | `claude/s15-chat` | `js/components/producer-chat.js` (new), `arrangement-producer.js`, `styles/arrangement.css`, `tests/frontend/producer-chat.test.js` | panel, history, model drop-down, thinking selector, confirm and owner cards, calling the registry's `runAction` |

Interfaces fixed here so the parallel work joins up:
- `resolve_model`;
- the `/api/producer/models` shape;
- `ConverseBody`;
- `actions.json`;
- `runAction(name, args, {token}) -> Promise<{ok, code?, said}>` exported by `action-registry.js`.

## Gates

1. Each worker reports changed files, the tests that failed before their change, the final counts, and its uncertainties. No commits, no `git stash`, no ports 8765 or 8799.
2. Opus merges into `claude/selector-chat`. Full frontend suite plus the Producer, matching and listening Python tests (not the full pytest).
3. Live check on 8799 with `.demo-data`:
   - three models;
   - thinking off and on;
   - a mixer turn, an idea turn, a confirm turn and an owner turn;
   - a stale-bank refusal.
4. Codex independent review, at most three sweeps. After that Opus intervenes and records known limits (skill `hybrid-claude-ollama-crew`).
5. Richard listens. Commit on his word.

## Out of scope for 1.5

- YouTube (Phase 2).
- The Performance desk's controls as tools.
- History that survives a refresh.
- Showing the model's thinking.
- Visual polish beyond Black Tie's existing controls (Phase 3).

## Build record (2026-11-30)

**Crew and work**
- Built by two DSF4 workers (models, agent) and two Sonnet workers (bridge, chat), each in its own worktree off `b07ed8b`.
- Opus merged the four into `claude/selector-chat` (worktree `s15-merge`, uncommitted).

**Decisions the workers made where the contract was open (accepted at merge)**
- *Default model:*
  - The default model with thinking off reads no model listing, so a failing `/api/tags` cannot stop a plain turn. Opus fixed this at merge and added a test.
  - A named model must be listed and usable.
- *Thinking:*
  - A gpt-oss model takes low/medium/high but not "on".
  - A model with only on/off refuses levels.
- *Model on the response:* the response keeps Phase 1's `model` object and adds `model`, `think` and `seconds` inside it. Top-level `think` and `seconds` are added too.
- *Ordering:*
  - Phase 1's "idea before transport" ordering is kept.
  - The 13th action is refused, never cut silently.
- *`planTurn`:*
  - It is async because a save-over check reads the saved list.
  - If that list cannot be read, the save becomes a confirm, so it fails closed.
- *Tokens:*
  - `runFree` and `runConfirmed` re-claim after their own edits.
  - The turn uses the returned token for later steps.
- *A failed free batch:* every item reports the reason, transport items included. Nothing plays after a failed mute.
- *Refusals:* one refused control refuses the whole turn.
- *Control ideas:*
  - A control idea alongside a Phase 1 `propose` is refused with a sentence, not merged.
  - So is a control idea while another idea is heard.
- *Panel hooks:* the panel's Export and Full length hooks reach the registry as `producerHooks`. Opus fixed a wiring gap at merge, where the Producer read `panel` and the hooks never arrived, and added a test.
- *History:* every history push is clipped to 600 characters. The server refuses longer items for every route that shares the request body.

**Evidence**
- Frontend: 600/600 (557 existing + 43 new).
- Python: `test_producer_models.py`, `test_producer_agent.py`, `test_matching.py` and `test_rekey.py` all pass; one live opt-in test is skipped. `git diff --check` is clean.
- Static assets: 1,792,029 bytes in 109 files, +74,407 bytes and +3 files over Phase 1's 1,717,622 / 106. The growth is `producer-chat.js`, `action-registry.js`, `actions.json` and the chat routing in `arrangement-producer.js`.

**Live check on 8799 (`.demo-data`, merged code)**
1. The model list came from the real daemon:
   - 27 cloud models and 5 local ones, 5 shown unusable with their reason;
   - the retired `minimax-m2.7:cloud` is reported with the daemon's own message;
   - `mistral-large-4:cloud` is off by default.
2. Bring in A and a match on B, with deepseek-v4.1-flash (thinking off, 8 s).
3. "Mute B's drums, bring A's vocals down to -6 dB, then play":
   - The response was "Muted B2 (Drums). Set A1 (Vocals) to -6 dB. Started playback." with three Why lines.
   - The lanes changed, and one Undo reversed both edits.
4. On gpt-oss:120b-cloud with low thinking: "Delete B's vocal clip, and get the export ready."
   - It offered a Delete clip / Keep it card and an Export WAV owner card. Neither ran by itself.
   - Delete ran on the press and is one undo step.
5. "Give A's drums clip a 2-bar fade-in" was offered as an idea, not applied. Hear it and Hear mine flip as in Phase 1.

**Polish noted for Phase 3**
- Sentences name clips by id ("clip-5"); they should use the stem and position.
- An idea sentence restates an unchanged fade-out ("fade-out 0.01 bars").

## Review record (Codex sweeps 1 and 2 of 3)

Sweep 1 found 14 issues: 4 blockers, 9 normal-use defects and 1 set of races. Fix round 1 closed 10 of them outright and narrowed the other 4.
Sweep 2 re-checked these and found 1 new blocker, 6 normal-use defects and 1 new contrived race. Fix round 2 addresses the blocker, the defects and the remaining parts of the partials (the list is below). Sweep 3 was not run, because the allowance was budgeted for closing.

**Fix round 2**
- **Heard words never reach a tool-capable turn.** A tool could copy a lyric into a lane name, and a later cloud turn would read it. The agent route therefore sends no transcript text to any model; heard words stay on the read-only Listening Room route, local model only, by opt-in.
- **Producer replies are never sent to a cloud model.** Earlier replies are left out of the history on both routes; the musician's own words are still sent.
- **Converse honours the chosen model and thinking level.** The default model with thinking Off uses the cached capability when there is one.
- **Chat errors use a fixed public sentence**, so a daemon path never reaches the page.
- **The waiting idea and the replay are more careful:**
  - a waiting idea expires when a song it touches is replaced;
  - master level is a real idea field;
  - the batch is built step by step against the draft, so a split or a trim before a fade works;
  - a failed Undo, Hear mine or Reject keeps the idea and says why.
- **A retired turn stops at the last moment.** Play checks the turn guard just before the engine starts, and Save checks it just before the write.

**Known limits (accepted, not chased)**
- **Save completion is not tied to the engine or project generation.** A Save already writing when New is pressed can finish. The musician's own Save has the same behaviour.
- **A controls-only turn does not watch for a tempo change while the model thinks.**
- **Save As is not create-only on the server.** Another tab can create the same id between the browser's check and the write. It needs a conditional PUT in `arrangements.py`.
- **Wording:** an idea sentence says "Moved…" before anything has moved.
