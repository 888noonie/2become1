# Junior and Astra in Arrangement

Open Producer in Arrangement. On a phone use **Producer & Crate**. Expand
**Creative Brief**. Junior uses the selected Ollama model or the Studio
default. Select DeepSeek Flash 1214 in the existing model picker to use it.
The cloud variants of Junior and Codex CLI send requests outside this machine.

## Try a decision

1. Open an arrangement and describe the feeling, what must survive, the
   surprise, the peak and any decisions already made. For example, “Keep the
   first vocal exposed. Hold the drums back until the last response.”
2. Ask “Which bar offers room for a pause, and what would I lose?” in
   **Question for Producers**. **Ask for advice** uses the current selection.
   **Consult Astra once** leaves the selection alone. **Switch to Astra**
   selects her for advice and model variations. **Collaborate** sends the
   same question independently to both. Ordinary chat and live editing stay
   with Junior. Local Inspect and Develop remain local.
3. A Producer can flag uncertainty or ask for another opinion. Studio can
   also offer a consultation after a refusal or provider failure. Review the
   question before sending. Continue dismisses the offer. Type another
   direction focuses the question. An offer alone never calls another model.
4. In Jam together, find an unmuted lead vocal with room for responses.
   Try “Inspect 1.1.0” in chat, substituting a bar inside that vocal.
   Select Collaborate and type “Develop 1.1.0 with model leave space”.
   When there are choices, two independent requests use the same numeric
   plan. A refused choice cannot become a command. Each valid proposal has
   its own **Save separate version**. A later turn or arrangement edit
   expires the proposals. No selection, consultation or proposal starts Play.

## What travels

The brief and question are musician-entered text, up to 400 characters each.
Keep private words out of them. The brief stays in this mounted arrangement
until New, Open or refresh. It is absent from project JSON. Advice receives
the server's bounded Living Score summary with lyric text stripped even when
lyrics are enabled. Develop receives numeric choices only alongside the
direction and brief. Neither request includes audio, chat history, the other
Producer's reply or media references. Missing score data is identified.
Advice is displayed as text outside the chat history. It cannot execute.

Astra runs one ephemeral Codex CLI process on a loopback Studio. The Studio
process needs codex on PATH and an existing login. Each request starts in a
temporary directory with a read-only sandbox, user configuration ignored,
shell tools, apps, hooks and web search disabled. No Studio edit tools are
registered. Input goes through stdin. Output must pass the schema and server
checks. The CLI uses its own default model and has no memory of this chat.
One CLI request runs at a time. Cancelling retires the browser turn immediately.
A dispatched provider request can still run until completion or timeout
(90 seconds for Codex). Switching does not transfer live deck ownership.

## Evidence

The mounted panel tests in tests/frontend/producer-team.test.js cover consent,
the shared plan, cancellation and project reset. Server tests in
tests/test_producer_score.py and tests/test_producer_develop.py cover the
timing-only boundary and invalid choices. The live checks used disposable
fixtures and synthetic questions. They establish connectivity and validation.
The musician judges the results by ear.

On 16 December 2026 the isolated Full House browser fixture ran both
deepseek-v4.1-flash:1214-cloud and Codex CLI. With the brief “Build tension”
and “Develop 29.1.0 with model Add one quiet response”, Junior proposed a
return at −9 dB on the beat. Astra proposed −12 dB one beat later. The
browser saved each copy separately and verified the live project still
serialized identically. These are observations from one run, not fixed
expected musical choices.

## Timing before Develop

Local Develop, Junior and Astra use the same browser check. Before asking for
choices, compare overlapping audible drums, percussion and bass. Run the check
again on the scratch edit including vocals against those rhythm parts, so a
moved response is checked where it will play. Inspect remains available.

For each pair, multiply each source BPM by its playback rate. Multiply the
absolute difference by the overlap in minutes. At a quarter beat or more of
estimated drift, stop and identify the lanes. Missing tempo on either side
of a checked pair also stops the proposal. The quarter beat is a provisional
threshold. The check never changes speed, moves an entrance or sends audio.

The Full House demo reproduces the failure at Develop 29.1.0 with model.
Lanes 2 and 6 play at estimated 96.8 and 84.3 BPM for one minute together.
Both producers previously received the request. Now neither receives it.

A passing check cannot establish downbeat phase, phrase fit, tempo changes
within a recording or half-time relationships. Entered BPM is used as supplied.
Voice-only material has no rhythm reference. For listening acceptance use
processed stems, compare with a same-source reference and audition the full
overlap. Synthetic fixtures remain useful for regression tests.

## Emotional Compass

In Arrangement, open Compass beside Producer and Crate. On a narrow screen use
Producer & Crate first. The Creative Brief's Edit Compass button opens the
same editor. Expand and Pop out move its one node. Dock brings it back.

Elastic opens with eight equal 12% strengths. The 1% minimum expresses a
creative preference. Classic retains the original zero floor and fixed base.
Both modes share one direction during this session. Switching carries the
eight percentages and recalled beat range. Switching straight back restores
the exact puck and ring positions. Classic zeros appear as 1% in Elastic
and return to zero on an unchanged round trip. Editing in either mode
makes the displayed values the new shared direction.

In Elastic, drag the lavender ring (Alt + arrows) to shift the foundation
by up to three quarters of the radius. The peach puck steers from that
foundation. Centre puck retains the foundation. Home centres both controls.
Reset shape restores the equal 12% starting point.

The mint points span 1–100% from an inner ring to the rim. Pull a point
along its axis. For a ten-point increase, its immediate neighbours gain
four points, the next pair gain about one, the next pair lose one and the
opposite loses about two. The respective weights are 1, .40, .12, −.10
and −.24. Each drag uses the starting values and rounds and limits each
result. A stretch or fader change recentres both controls. Each fader
changes just one coordinate, so setting all eight in sequence reaches
any whole-percentage combination within the mode's bounds.

Drag the puck or use arrows (Shift for small steps).
Each fader establishes a new baseline at the centre. Along an axis, positive
projection blends the baseline towards 100 and negative projection towards
the mode’s minimum. Mean is the arithmetic mean of eight rounded percentages. Opposition
is one minus the magnitude of their vector sum divided by their total, and
is undefined at zero total. Neither reading measures audio or listener emotion.

Apply to selection marks a ruler interval across the arrangement. Repeating
the same interval replaces its marker. Recall from the chronological strip
in the Living Score or from Compass. Recall restores the mode, fader baseline,
ring and puck. It leaves the loop, transport and project alone. These
markers are session directions, with no interpolation or audio automation.

Add to brief appends eight percentages and a scope to the editable text.
A recalled marker supplies its interval until the next adjustment. Otherwise
the current ruler range applies, or the whole arrangement without a range.
Beat numbers start at one and exclude the end. A full brief refuses the
addition without truncation. Only a subsequent advice or model Develop
request shares that text. Editing the Compass does not revise earlier text.
New, Open and refresh clear markers, direction and brief. No learning or
preference history runs.
