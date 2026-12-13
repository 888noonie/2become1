// js/arrangement/action-registry.js — THE SELECTOR, Phase 1.5: the bridge.
//
// The server emits each Producer control as {type:'control', name, args, why}
// where name and args follow actions.json exactly (lanes A1..B4 = trackIndex
// 0..7, bars 1-based, lengths in bars). This module is the browser half of
// that descriptor: it re-validates a control (defence in depth, same schema
// subset as the server), converts bars to beats through the project's meter,
// splits a turn by tier, and carries out the free and confirmed items through
// the SAME paths the musician's buttons use:
//
//   - every edit goes through DawSession.apply -> EditEngine.run (validated,
//     atomic, undoable); nothing here touches ProjectState;
//   - transport items call the existing DawSession methods;
//   - an idea-tier command is only RETURNED (the Producer dry-runs it with
//     propose and offers Hear it); runFree never applies one;
//   - an owner-tier item becomes a button for the musician; `run` is never
//     called from here.
//
// Every musician-facing sentence (`said`) is built from the validated values
// and the lane's current name, never from the model's words.

import desc from './actions.json' with { type: 'json' };

const ACTIONS = new Map(desc.actions.map((a) => [a.name, a]));
const LANE_IDS = desc.lanes;

/** The parsed descriptor (actions.json), the same object the server reads. */
export function loadActions() { return desc; }

// ------------------------------------------------------------------ schema

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The schema subset the descriptor uses: type (object, string, number,
 * integer, boolean, array), enum, minimum, maximum, exclusiveMinimum,
 * minLength, maxLength, maxItems, required, properties,
 * additionalProperties:false, items, oneOf and {"$ref":"#/lanes"}.
 * Returns an error string, or null.
 */
function check(schema, value, path) {
  if (schema.$ref === '#/lanes') schema = { enum: desc.lanes };
  if (schema.oneOf) {
    const fails = schema.oneOf.map((s) => check(s, value, path));
    return fails.some((f) => f === null) ? null : `${path} is not an allowed value`;
  }
  if (schema.enum) return schema.enum.includes(value) ? null : `${path} must be one of ${schema.enum.join(', ')}`;
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${path} must be an object`;
      for (const key of schema.required ?? []) {
        if (!(key in value) || value[key] === undefined) return `${path === 'arguments' ? '' : `${path}.`}${key} is required`;
      }
      const props = schema.properties ?? {};
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          if (schema.additionalProperties === false) return `${key} is not an allowed argument`;
          continue;
        }
        const err = check(props[key], value[key], path === 'arguments' ? key : `${path}.${key}`);
        if (err) return err;
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path} must be a list`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} allows at most ${schema.maxItems} items`;
      for (const [i, v] of value.entries()) {
        const err = schema.items ? check(schema.items, v, `${path}[${i}]`) : null;
        if (err) return err;
      }
      return null;
    }
    case 'string': {
      if (typeof value !== 'string') return `${path} must be text`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} must not be empty`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} must be at most ${schema.maxLength} characters`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be true or false`;
    case 'number':
    case 'integer': {
      if (!isNum(value)) return `${path} must be a number`;
      if (schema.type === 'integer' && !Number.isInteger(value)) return `${path} must be a whole number`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}`;
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return `${path} must be above ${schema.exclusiveMinimum}`;
      return null;
    }
    default:
      return `${path} has an unsupported schema`;
  }
}

// ------------------------------------------------------------------ words and numbers

const round9 = (x) => Math.round(x * 1e9) / 1e9;
const num = (n) => String(Math.round(n * 100) / 100);
const dbText = (n) => `${n > 0 ? '+' : ''}${num(n)} dB`;
const barText = (n) => `bar ${num(n)}`;
const barsText = (n) => `${num(n)} bar${Math.abs(n) === 1 ? '' : 's'}`;
const sentence = (text) => (/[.!?”]$/.test(text) ? text : `${text}.`);

/** Beats in one bar (the project's meter; the panel reads it the same way). */
function beatsPerBar(project) { return project.transport.timeSignature[0]; }
/** Bar position (1-based, may be fractional) -> timeline beat. */
function barToBeat(bar, project) { return round9((bar - 1) * beatsPerBar(project)); }
/** A length in bars -> beats. */
function barsToBeats(bars, project) { return round9(bars * beatsPerBar(project)); }

/** "B2 (Drums)": the lane id plus the lane's CURRENT name; the id alone if unnamed. */
function laneLabel(project, index) {
  const id = LANE_IDS[index];
  const raw = String(project.tracks[index]?.name ?? '').trim();
  const name = raw.replace(new RegExp(`^${id[0]} `), '');
  if (!name || /^Track \d+$/.test(raw)) return id;
  return `${id} (${name})`;
}

const ROLE_WORD = { vocals: 'vocal', drums: 'drum' };
/** The lane's role word, lower case and singular where it reads naturally: "vocal", "bass". */
function laneRole(project, index) {
  const id = LANE_IDS[index];
  const raw = String(project.tracks[index]?.name ?? '').trim();
  if (/^Track \d+$/.test(raw)) return '';
  const role = raw.replace(new RegExp(`^${id[0]} `), '').trim().toLowerCase();
  return ROLE_WORD[role] ?? role;
}
/** "the B1 vocal clip at bar 9": a clip by its lane, role and start bar, never by its id. */
function clipWords(project, clip) {
  const role = laneRole(project, clip.trackIndex);
  return `the ${LANE_IDS[clip.trackIndex]}${role ? ` ${role}` : ''} clip at ${barText(clip.timelineStartBeat / beatsPerBar(project) + 1)}`;
}

// ------------------------------------------------------------------ mappings
//
// One entry per descriptor action. Each returns the item's executable part and
// the sentence for what it does. `c` is {project, lane(a) -> index,
// label(index), clip(id) -> clip}. A new descriptor action with no entry here
// is refused (UNMAPPED_ACTION) and the descriptor-iterating test fails.

const edit = (name, args) => ({ kind: 'edit', command: { name, args } });

const MAPPINGS = {
  play: () => ({ kind: 'transport', op: 'play', said: 'Started playback.' }),
  stop: () => ({ kind: 'transport', op: 'stop', said: 'Stopped playback.' }),
  pause: () => ({ kind: 'transport', op: 'pause', said: 'Paused playback.' }),
  seek: (a, c) => ({
    kind: 'transport', op: 'seek', beat: barToBeat(a.bar, c.project),
    said: `Moved the play cue to ${barText(a.bar)}.`,
  }),
  // The loop is an edit command (setLoopRange): it joins the turn's one batch,
  // so it is one undo step with the turn's other edits.
  set_loop: (a, c) => {
    if (a.to_bar < a.from_bar) return { error: 'the loop must end after it starts' };
    if (a.from_bar === a.to_bar) return { ...edit('setLoopRange', { startBeat: null, endBeat: null }), said: 'Cleared the loop.' };
    return {
      ...edit('setLoopRange', { startBeat: barToBeat(a.from_bar, c.project), endBeat: barToBeat(a.to_bar, c.project) }),
      said: `Looped ${barText(a.from_bar)} to ${barText(a.to_bar)}.`,
    };
  },

  lane_volume: (a, c) => {
    const i = c.lane(a.lane);
    return { ...edit('setTrackVolume', { trackIndex: i, volumeDb: a.db }), said: `Set ${c.label(i)} to ${dbText(a.db)}.` };
  },
  lane_pan: (a, c) => {
    const i = c.lane(a.lane);
    const where = a.pan === 0 ? 'the centre' : `${num(Math.abs(a.pan) * 100)}% ${a.pan < 0 ? 'left' : 'right'}`;
    return { ...edit('setTrackPan', { trackIndex: i, pan: a.pan }), said: `Panned ${c.label(i)} to ${where}.` };
  },
  lane_mute: (a, c) => {
    const i = c.lane(a.lane);
    return { ...edit('setTrackMute', { trackIndex: i, mute: a.mute }), said: `${a.mute ? 'Muted' : 'Unmuted'} ${c.label(i)}.` };
  },
  lane_solo: (a, c) => {
    const i = c.lane(a.lane);
    return { ...edit('setTrackSolo', { trackIndex: i, solo: a.solo }), said: `${a.solo ? 'Soloed' : 'Unsoloed'} ${c.label(i)}.` };
  },
  lane_eq: (a, c) => {
    const i = c.lane(a.lane);
    const eq = {};
    const parts = [];
    for (const [arg, band, word] of [['low_db', 'lowGainDb', 'low'], ['mid_db', 'midGainDb', 'mid'], ['high_db', 'highGainDb', 'high']]) {
      if (a[arg] === undefined) continue;
      eq[band] = a[arg];
      parts.push(`${word} ${dbText(a[arg])}`);
    }
    if (!parts.length) return { error: 'give at least one EQ band' };
    return { ...edit('setTrackEq', { trackIndex: i, eq }), said: `Set the ${c.label(i)} EQ: ${parts.join(', ')}.` };
  },
  master_volume: (a) => ({ ...edit('setMasterVolume', { volumeDb: a.db }), said: `Set the master level to ${dbText(a.db)}.` }),
  lane_name: (a, c) => {
    const i = c.lane(a.lane);
    const name = a.name.trim();
    if (!name) return { error: 'the name is empty' };
    return { ...edit('setTrackName', { trackIndex: i, name }), said: `Renamed ${c.label(i)} to “${name}”.` };
  },

  lane_gain_curve: (a, c) => {
    const i = c.lane(a.lane);
    const points = a.points.map((p) => ({ beat: barToBeat(p.bar, c.project), db: p.db }));
    return {
      ...edit('setTrackGainEnvelope', { trackIndex: i, points }),
      said: points.length ? `Drew a level curve on ${c.label(i)} with ${points.length} point${points.length === 1 ? '' : 's'}.` : `Cleared the level curve on ${c.label(i)}.`,
    };
  },
  lane_pan_curve: (a, c) => {
    const i = c.lane(a.lane);
    const points = a.points.map((p) => ({ beat: barToBeat(p.bar, c.project), pan: p.pan }));
    return {
      ...edit('setTrackPanEnvelope', { trackIndex: i, points }),
      said: points.length ? `Drew a pan curve on ${c.label(i)} with ${points.length} point${points.length === 1 ? '' : 's'}.` : `Cleared the pan curve on ${c.label(i)}.`,
    };
  },

  clip_move: (a, c) => {
    const clip = c.clip(a.clip);
    const i = a.lane === undefined ? clip.trackIndex : c.lane(a.lane);
    return {
      ...edit('moveClip', { clipId: a.clip, newTrackIndex: i, newStartBeat: barToBeat(a.bar, c.project) }),
      said: `Moved ${c.words(a.clip)} to ${barText(a.bar)} on ${c.label(i)}.`,
    };
  },
  clip_trim: (a, c) => {
    c.clip(a.clip);
    const how = a.bars === 0 ? 'by nothing' : `${barsText(Math.abs(a.bars))} ${a.bars < 0 ? 'earlier' : 'later'}`;
    return {
      ...edit('trimClip', { clipId: a.clip, edge: a.edge, deltaBeats: barsToBeats(a.bars, c.project) }),
      said: `Moved the ${a.edge} edge of ${c.words(a.clip)} ${how}.`,
    };
  },
  clip_slip: (a, c) => ({
    ...edit('slipClip', { clipId: a.clip, sourceOffsetSec: a.source_sec }),
    said: `Slipped ${c.words(a.clip)} to start ${num(a.source_sec)} s into its stem.`,
  }),
  clip_split: (a, c) => ({
    ...edit('splitClipAtBeat', { clipId: a.clip, splitBeat: barToBeat(a.bar, c.project) }),
    said: `Split ${c.words(a.clip)} at ${barText(a.bar)}.`,
  }),
  clip_duplicate: (a, c) => {
    const clip = c.clip(a.clip);
    const i = a.lane === undefined ? clip.trackIndex : c.lane(a.lane);
    return {
      ...edit('duplicateClip', { clipId: a.clip, startBeat: barToBeat(a.bar, c.project), trackIndex: i }),
      said: `Copied ${c.words(a.clip)} to ${barText(a.bar)} on ${c.label(i)}.`,
    };
  },
  clip_gain: (a, c) => ({
    ...edit('setClipGain', { clipId: a.clip, gainDb: a.db }),
    said: `Set the gain of ${c.words(a.clip)} to ${dbText(a.db)}.`,
  }),
  clip_fades: (a, c) => {
    c.clip(a.clip);
    // An omitted side is the clip's value AS THE BATCH WILL FIND IT: an earlier
    // fade call in the same turn has already set the other side.
    const have = c.fades(a.clip);
    const fadeInBeats = a.fade_in_bars === undefined ? have.in : barsToBeats(a.fade_in_bars, c.project);
    const fadeOutBeats = a.fade_out_bars === undefined ? have.out : barsToBeats(a.fade_out_bars, c.project);
    c.setFades(a.clip, { in: fadeInBeats, out: fadeOutBeats });
    // Said from the validated final values; a fade that stays as it was is not mentioned.
    const parts = [];
    if (fadeInBeats !== have.in) parts.push(`fade-in ${barsText(fadeInBeats / beatsPerBar(c.project))}`);
    if (fadeOutBeats !== have.out) parts.push(`fade-out ${barsText(fadeOutBeats / beatsPerBar(c.project))}`);
    return {
      ...edit('setClipFades', { clipId: a.clip, fadeInBeats, fadeOutBeats }),
      said: parts.length ? `Set ${c.words(a.clip)}: ${parts.join(', ')}.` : `Left the fades of ${c.words(a.clip)} as they were.`,
    };
  },
  clip_fit_tempo: (a, c) => ({
    ...edit('setClipStretch', { clipId: a.clip, ratioOrAuto: a.ratio }),
    said: a.ratio === 'auto' ? `Fitted ${c.words(a.clip)} to the project tempo.` : `Set the speed of ${c.words(a.clip)} to ratio ${num(a.ratio)}.`,
  }),
  clip_stretch_keep_source: (a, c) => ({
    ...edit('stretchClipKeepingSource', { clipId: a.clip, ratioOrAuto: a.ratio }),
    said: a.ratio === 'auto'
      ? `Fitted ${c.words(a.clip)} to the project tempo, keeping its source.`
      : `Stretched ${c.words(a.clip)} to ratio ${num(a.ratio)}, keeping its source.`,
  }),
  clip_pitch: (a, c) => {
    const clip = c.clip(a.clip);
    return {
      ...edit('setClipPitch', { clipId: a.clip, semitones: a.semitones, preserveFormants: clip.preserveFormants === true }),
      said: `Shifted ${c.words(a.clip)} by ${a.semitones > 0 ? '+' : ''}${num(a.semitones)} semitone${Math.abs(a.semitones) === 1 ? '' : 's'}.`,
    };
  },
  project_tempo: (a) => ({ ...edit('setMasterBpm', { masterBpm: a.bpm }), said: `Set the project tempo to ${num(a.bpm)} BPM.` }),

  // Not an edit command: the Producer runs its own Call & Response engine and
  // offers ONE idea (kind 'callResponse'). Lanes become track indexes here.
  call_response: (a, c) => {
    const call = a.call === undefined ? null : c.lane(a.call);
    const answer = a.answer === undefined ? null : c.lane(a.answer);
    if (call !== null && call === answer) return { error: 'the call and the answer must be different lanes' };
    return {
      kind: 'callResponse', call, answer, next: a.next === true,
      said: a.next === true ? 'Looking for the next answer.' : 'Looking for a place where one voice can answer the other.',
    };
  },

  clip_delete: (a, c) => {
    return {
      ...edit('deleteClip', { clipId: a.clip }),
      said: `Deleted ${c.words(a.clip)}.`,
      ask: `Delete ${c.words(a.clip)}?`,
    };
  },
  save: (a) => {
    const name = a.name.trim();
    if (!name) return { error: 'the name is empty' };
    return { kind: 'save', saveName: name, said: `Saved “${name}”.`, ask: `Replace the saved arrangement “${name}”?` };
  },
  new_project: () => ({
    kind: 'newProject', said: 'Started a new, empty arrangement.',
    ask: 'Start a new, empty arrangement? The open one stays as last saved.',
  }),
  open_arrangement: (a) => ({
    kind: 'open', arrangementId: a.id, said: 'Opened the saved arrangement.',
    ask: 'Open that saved arrangement? The open one stays as last saved.',
  }),

  export_mix: () => ({ kind: 'owner', said: 'The export is ready: press Export WAV to render and download it.', label: 'Export WAV' }),
  full_length: () => ({ kind: 'owner', said: 'Full length is yours to choose: press Use Full length to allow the larger memory limits.', label: 'Use Full length' }),
};

// ------------------------------------------------------------------ validate

function refusal(name, code, said) { return { ok: false, name, code, said: sentence(said) }; }

/**
 * Validate one control against the descriptor and the live project, and plan
 * it. Returns {ok:true, item} or {ok:false, name, code, said}.
 *
 * item = {name, tier, kind, said, why, args, ...}: `kind` is 'edit' (with
 * `command`), 'transport' (with `op`), 'save' (with `saveName`), 'newProject',
 * 'open' (with `arrangementId`) or 'owner'. confirm items also carry `ask`.
 */
export function validateControl(control, project, evolving = { fades: new Map() }) {
  const name = typeof control?.name === 'string' ? control.name : '';
  const action = ACTIONS.get(name);
  if (!action) return refusal(name || '?', 'UNKNOWN_ACTION', `I do not have a control called “${name || '?'}”, so nothing was done`);
  if (control.type !== undefined && control.type !== 'control') return refusal(name, 'BAD_CONTROL', `That was not a control, so ${name} was not done`);
  const args = control.args === undefined ? {} : control.args;
  const err = check(action.args, args, 'arguments');
  if (err) return refusal(name, 'BAD_ARGUMENTS', `I did not do ${name}: ${err}`);
  const map = MAPPINGS[name];
  if (!map) return refusal(name, 'UNMAPPED_ACTION', `I cannot do ${name} in the browser yet`);
  const ctx = {
    project,
    lane: (id) => LANE_IDS.indexOf(id),
    label: (i) => laneLabel(project, i),
    words: (id) => clipWords(project, project.clips.find((x) => x.id === id)),
    // Fades as the turn's batch will find them: earlier fade calls count.
    fades: (id) => evolving.fades.get(id) ?? (() => { const k = project.clips.find((x) => x.id === id); return { in: k.fadeInBeats, out: k.fadeOutBeats }; })(),
    setFades: (id, v) => { evolving.fades.set(id, v); },
    clip: (id) => {
      const clip = project.clips.find((x) => x.id === id);
      if (!clip) throw Object.assign(new Error(`there is no clip ${id}`), { code: 'CLIP_NOT_FOUND' });
      return clip;
    },
  };
  // A clip id is looked up before anything else is built from it.
  if (typeof args.clip === 'string') {
    try { ctx.clip(args.clip); } catch (e) { return refusal(name, e.code, `I did not do ${name}: ${e.message}`); }
  }
  let planned;
  try { planned = map(args, ctx); } catch (e) {
    return refusal(name, e.code ?? 'BAD_ARGUMENTS', `I did not do ${name}: ${e.message}`);
  }
  if (planned.error) return refusal(name, 'BAD_ARGUMENTS', `I did not do ${name}: ${planned.error}`);
  const why = typeof control.why === 'string' && control.why.trim() ? control.why.trim() : null;
  return { ok: true, item: { name, tier: action.tier, why, args, ...planned } };
}

// ------------------------------------------------------------------ plan

const SAVE_FAIL = 'I could not tell whether that name is already saved, so I am asking first.';
const norm = (name) => String(name ?? '').trim().toLowerCase();

/**
 * Split a turn's controls by tier. ASYNC, because a `save` is checked against
 * the saved arrangements (session.listSaved()).
 *
 * SAVE is "save as" unless the name belongs to a saved arrangement:
 *   - a name nobody has is free and is written to a NEW id (`saveAs`), so the
 *     open arrangement's own file is never overwritten under another name;
 *   - a name a saved arrangement already has is a confirm bound to THAT
 *     arrangement's id (`saveId`, resolved here); the press re-checks it and
 *     expires if the name no longer points at that id;
 *   - two saved arrangements with that name are refused (which one?);
 *   - if the list cannot be read, the save is a confirm too (fail closed).
 *
 * IDEAS. When the turn holds any idea-tier control (clip, tempo, curve), every
 * edit control of the turn (free mixer moves and the loop too) joins that one
 * idea, in the order they were given: nothing changes before Hear it.
 * Transport and save stay free.
 *
 * @returns {Promise<{free: object[], idea: {commands: object[], said: string[], items: object[]}, callResponse: object[],
 *   confirm: object[], owner: object[], refused: {name, code, said}[]}>}
 */
export async function planTurn(controls, { session }) {
  const out = { free: [], idea: { commands: [], said: [], items: [] }, callResponse: [], confirm: [], owner: [], refused: [] };
  // The turn's own draft: each edit control is validated AND run here in
  // order, so a later control sees the state the earlier ones leave behind
  // (a one-sided fade after a trim, a move of a clip an earlier split made).
  // Confirm-tier edits wait for the musician's press and are not run here.
  const evolving = { fades: new Map(), engine: session.edit.scratch() };
  const musical = (st) => JSON.stringify({
    tracks: st.tracks, clips: [...st.clips].sort((a, b) => (a.id < b.id ? -1 : 1)),
    master: st.master?.volumeDb ?? 0, bpm: st.transport.masterBpm, loop: st.transport.loopRange ?? null,
  });
  let saved = null; // [{id, name}], fetched once and only if a save is in the turn; false when unreadable
  let seq = 0;
  for (const control of Array.isArray(controls) ? controls : []) {
    const checked = validateControl(control, evolving.engine.state, evolving);
    if (!checked.ok) { out.refused.push({ name: checked.name, code: checked.code, said: checked.said }); continue; }
    const { item } = checked;
    item.seq = seq; seq += 1;
    if (item.kind === 'edit' && item.tier !== 'confirm') {
      const before = musical(evolving.engine.state);
      try { evolving.engine.run(item.command); } catch (err) {
        out.refused.push({ name: item.name, code: err?.code ?? 'EDIT_REFUSED', said: sentence(`I did not do ${item.name}: ${err?.message ?? err}`) });
        continue;
      }
      item.applied = musical(evolving.engine.state) !== before;
    }
    if (item.kind === 'save') {
      if (saved === null) {
        try { saved = (await session.listSaved()).map((s) => ({ id: String(s?.id ?? ''), name: norm(s?.name) })); } catch { saved = false; }
      }
      const matches = saved === false ? [] : saved.filter((s) => s.name === norm(item.saveName));
      if (saved === false) {
        item.tier = 'confirm';
        item.saveId = null;
        item.ask = `${SAVE_FAIL} Save “${item.saveName}” anyway?`;
      } else if (matches.length > 1) {
        out.refused.push({ name: item.name, code: 'SAVE_AMBIGUOUS', said: sentence(`I did not save: more than one saved arrangement is called “${item.saveName}”, so I will not replace any of them. Use another name`) });
        continue;
      } else if (matches.length === 1) {
        item.tier = 'confirm';
        item.saveId = matches[0].id;
      } else {
        item.saveAs = true;
      }
    }
    if (item.kind === 'callResponse') out.callResponse.push(item); // its own engine, never a command of the draft
    else if (item.tier === 'free') out.free.push(item);
    else if (item.tier === 'idea') out.idea.items.push(item);
    else if (item.tier === 'confirm') out.confirm.push(item);
    else if (item.tier === 'owner') out.owner.push(item);
    else out.refused.push({ name: item.name, code: 'BAD_TIER', said: `I did not do ${item.name}: it has no known tier.` });
  }
  if (out.idea.items.length) {
    const joined = out.free.filter((item) => item.kind === 'edit');
    out.free = out.free.filter((item) => item.kind !== 'edit');
    out.idea.items.push(...joined);
    out.idea.items.sort((x, y) => x.seq - y.seq);
  }
  out.idea.commands = out.idea.items.map((item) => item.command);
  out.idea.said = out.idea.items.map((item) => item.said);
  // An item whose command changed nothing in the draft is not advertised.
  out.idea.applied = out.idea.items.map((item) => item.applied !== false);
  return out;
}

// ------------------------------------------------------------------ run

const STALE_SAID = 'The arrangement changed while I was working, so I did nothing. Ask me again.';
const staleResult = () => ({ ok: false, code: 'STALE', said: STALE_SAID });
const retiredResult = () => ({ ok: false, code: 'RETIRED', said: '' });

function failure(err, fallbackCode) {
  return { code: err?.code || fallbackCode, text: String(err?.message || err || 'unknown error').replace(/[.\s]+$/, '') };
}

/**
 * Run one transport item through the panel's own handlers where it has one:
 * Play goes through `play` (the panel's Play, which broadcasts exclusive-play
 * first); a bare DawSession is the fallback.
 */
async function runTransport(item, session, token, play, alive) {
  switch (item.op) {
    case 'play': {
      const since = Date.now();
      const started = await (typeof play === 'function' ? play({ token, alive }) : session.play({ token, alive }));
      if (started) return { ok: true, said: item.said };
      const why = session.messages.at(-1);
      const fresh = why && why.at >= since;
      return { ok: false, code: fresh ? why.code : 'PLAY_FAILED', said: fresh ? sentence(`Could not start playback: ${why.message}`) : 'Playback did not start.' };
    }
    case 'stop': session.stop(); return { ok: true, said: item.said };
    case 'pause': session.pause(); return { ok: true, said: item.said };
    case 'seek': session.seek(item.beat); return { ok: true, said: item.said };
    default: return { ok: false, code: 'UNKNOWN_OP', said: 'I do not know how to do that.' };
  }
}

async function savedList(session) {
  try { return (await session.listSaved()).map((s) => ({ id: String(s?.id ?? ''), name: norm(s?.name) })); } catch { return null; }
}

/**
 * Carry out the free items of a turn. Edit items (the loop included) run as
 * ONE session.apply batch (one undo step; a batch that is invalid applies
 * nothing and every item says why), then transport and save items in order.
 * Refuses everything with STALE when the turn no longer owns what it claimed.
 *
 * `play` is the panel's Play handler. `guard` is the turn's own guard
 * ({status()}): after every await, and before every effect, a retired turn
 * (Stop, New, Take over) does nothing more and its remaining items come back
 * `RETIRED` with no sentence.
 *
 * The array returned has a `token` property: the turn's ownership re-claimed
 * after this run's own edits (an edit changes the very banks the token
 * claimed, so use it, not the old one, for any later step of the same turn).
 *
 * @returns {Promise<{ok: boolean, code?: string, said: string}[] & {token?: object}>}
 */
export async function runFree(items, { session, token, play = null, guard = null }) {
  const list = Array.isArray(items) ? items : [];
  const results = list.map(() => null);
  const done = (live) => { results.token = live; return results; };
  const retired = () => guard !== null && typeof guard?.status === 'function' && guard.status() === 'retired';
  const alive = () => !retired();
  const retireRest = (live) => { list.forEach((_, i) => { if (!results[i]) results[i] = retiredResult(); }); return done(live); };
  if (retired()) return retireRest(token);
  if (!session.owns(token)) { list.forEach((_, i) => { results[i] = staleResult(); }); return done(token); }

  list.forEach((item, i) => {
    if (item?.tier !== 'free') results[i] = { ok: false, code: 'NOT_FREE', said: sentence(`I did not do ${item?.name ?? 'that'} by itself: it needs the musician's say first`) };
  });

  let live = token;
  const edits = list.map((item, i) => [item, i]).filter(([item, i]) => !results[i] && item.kind === 'edit');
  if (edits.length) {
    const applied = session.apply({ name: 'batch', args: { commands: edits.map(([item]) => item.command) } });
    if (!applied.ok) {
      const f = failure(applied.error, 'EDIT_REFUSED');
      const said = sentence(`Nothing was changed: ${f.text}`);
      list.forEach((_, i) => { if (!results[i]) results[i] = { ok: false, code: f.code, said }; });
      return done(live);
    }
    for (const [item, i] of edits) results[i] = { ok: true, said: item.said };
    live = session.reclaim(token); // the batch changed the claimed banks itself
  }

  for (const [i, item] of list.entries()) {
    if (results[i]) continue;
    if (retired()) return retireRest(live);
    if (!session.owns(live)) { results[i] = staleResult(); continue; }
    try {
      if (item.kind === 'transport') results[i] = await runTransport(item, session, live, play, alive);
      else if (item.kind === 'save') {
        const names = await savedList(session);
        if (retired()) return retireRest(live);
        if (!session.owns(live)) { results[i] = staleResult(); continue; }
        if (names === null || names.some((s) => s.name === norm(item.saveName))) {
          results[i] = names === null
            ? { ok: false, code: 'NEEDS_CONFIRM', said: sentence('I could not tell whether that name is already saved, so I need your say first') }
            : { ok: false, code: 'NEEDS_CONFIRM', said: sentence(`“${item.saveName}” is already saved, so I need your say before replacing it`) };
        } else {
          // Save as: a NEW id, so the open arrangement's own file is never written under another name.
          // The guard is checked again after save()'s own id lookup, immediately before its PUT.
          await session.save(item.saveName, { newId: true, alive: () => !retired() && session.owns(live) });
          results[i] = { ok: true, said: item.said };
        }
      } else results[i] = { ok: false, code: 'UNKNOWN_KIND', said: 'I do not know how to do that.' };
    } catch (err) {
      const f = failure(err, 'FAILED');
      if (f.code === 'RETIRED_TURN' || f.code === 'RETIRED') {
        results[i] = { ok: false, code: 'RETIRED', said: 'You had moved on to a newer request, so I did not save.' };
      } else results[i] = { ok: false, code: f.code === 'FAILED' && item.kind === 'save' ? 'SAVE_FAILED' : f.code, said: sentence(`That did not work: ${f.text}`) };
    }
    if (retired()) return retireRest(live);
  }
  return done(live);
}

/**
 * Carry out ONE confirm item after the musician pressed its confirm button.
 * Checks ownership again; a deleteClip goes through DawSession.apply, and
 * save-over / New / Open through the existing DawSession methods.
 * A save-over writes the id resolved when the question was asked: if that
 * name no longer belongs to that id, the card has expired and nothing is saved.
 * On success of an edit the result carries `token`, the re-claimed ownership.
 */
export async function runConfirmed(item, { session, token, alive = null }) {
  if (item?.tier !== 'confirm') return { ok: false, code: 'NOT_CONFIRM', said: 'That is not something that needs a confirm button.' };
  const live = () => (typeof alive === 'function' ? alive() : true);
  const retiredConfirm = () => ({
    ok: false, code: 'RETIRED',
    said: item.kind === 'save'
      ? 'You had moved on to a newer request, so I did not save.'
      : 'You had moved on to a newer request, so I did nothing.',
  });
  if (!live()) return retiredConfirm();
  if (!session.owns(token)) return staleResult();
  try {
    switch (item.kind) {
      case 'edit': {
        const r = session.apply(item.command);
        if (!r.ok) { const f = failure(r.error, 'EDIT_REFUSED'); return { ok: false, code: f.code, said: sentence(`Nothing was changed: ${f.text}`) }; }
        return { ok: true, said: item.said, token: session.reclaim(token) };
      }
      case 'save': {
        const names = await savedList(session);
        if (names === null) return { ok: false, code: 'SAVE_FAILED', said: 'I could not read the saved arrangements, so I did not save.' };
        if (!live()) return retiredConfirm();
        if (!session.owns(token)) return staleResult();
        const matches = names.filter((s) => s.name === norm(item.saveName));
        if (item.saveId) {
          // The question named one saved arrangement. If that is no longer the one with this name, it has expired.
          if (!matches.some((s) => s.id === item.saveId) || matches.length !== 1) {
            return { ok: false, code: 'EXPIRED', said: `The saved arrangements changed since I asked, so I did not replace “${item.saveName}”. Ask me again.` };
          }
          await session.save(item.saveName, { id: item.saveId, alive: live });
        } else if (matches.length > 1) {
          return { ok: false, code: 'SAVE_AMBIGUOUS', said: `More than one saved arrangement is called “${item.saveName}”, so I did not replace any of them.` };
        } else if (matches.length === 1) {
          await session.save(item.saveName, { id: matches[0].id, alive: live });
        } else {
          await session.save(item.saveName, { newId: true, alive: live });
        }
        return { ok: true, said: item.said };
      }
      case 'newProject':
        await session.newProject();
        return { ok: true, said: item.said };
      case 'open': {
        const opened = await session.open(item.arrangementId);
        if (!opened) return staleResult();
        return { ok: true, said: sentence(`Opened “${opened.name}”`) };
      }
      default:
        return { ok: false, code: 'UNKNOWN_KIND', said: 'I do not know how to do that.' };
    }
  } catch (err) {
    if (err?.code === 'RETIRED_TURN' || err?.code === 'RETIRED') return retiredConfirm();
    const f = failure(err, 'FAILED');
    return { ok: false, code: f.code, said: sentence(`That did not work: ${f.text}`) };
  }
}

// ------------------------------------------------------------------ owner

/**
 * The musician's own button for an owner-tier item. `panel` is the object the
 * panel hands the Producer (`producerHooks`), or something holding it as
 * `.producerHooks`. This only BUILDS the button: nothing runs until the
 * musician presses it and the caller invokes `run`.
 *
 * @returns {{label: string, run: () => Promise<{ok: boolean, code?: string, said: string}>}}
 */
export function ownerButton(item, { panel }) {
  const hooks = panel?.producerHooks ?? panel;
  const label = item?.label ?? (item?.name === 'full_length' ? 'Use Full length' : 'Export WAV');
  const hook = item?.name === 'full_length' ? hooks?.chooseFullLength : item?.name === 'export_mix' ? hooks?.exportMix : null;
  return {
    label,
    run: async () => {
      if (typeof hook !== 'function') return { ok: false, code: 'UNAVAILABLE', said: `${label} is not available here.` };
      return hook();
    },
  };
}
