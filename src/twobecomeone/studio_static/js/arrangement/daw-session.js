import { beatsToSeconds } from './time-math.js';
// js/arrangement/daw-session.js — the Studio arrangement session.
//
// OPERATION FULL HOUSE. One musician-facing session joins the pieces that were
// built and tested separately:
//
//   EditEngine (edit-api.js)        the ONE authoritative ProjectState, every
//                                   edit validated, atomic and undoable
//   compileRenderPlan               the shared plan both hosts consume
//   RealtimeEngine (Clockwork)      the live transport: Play, Stop, Pause,
//                                   Seek and Loop on the actual arrangement
//   renderOffline + encodeWav24     the accepted offline bounce for Export
//   /api/arrangements               save and reopen (asset references only)
//
// Decoded audio lives here, in `buffers`, keyed by each asset's persistent
// bufferReference (a Studio stem URL). It never enters the project JSON.
// No AudioContext exists until the musician presses Play; loading, editing,
// saving and opening make no sound and open no audio device.

import { EditEngine, InvalidEditError } from './edit-api.js';
import { limiterLookaheadFrames } from './offline-render.js';
import { compileRenderPlan, LIMITER_CEILING_DB } from './render-plan.js';
import { encodeWav24 } from './wav.js';

export const SAMPLE_RATE = 48000;
export const ROLES = Object.freeze(['vocals', 'drums', 'bass', 'other']);
export const GROUP_BASE = Object.freeze({ A: 0, B: 4 });
export const ROLE_LABEL = Object.freeze({ vocals: 'Vocals', drums: 'Drums', bass: 'Bass', other: 'Other' });
export const DEFAULT_MONITOR_DB = -12;
export const EXPORT_TAIL_SEC = 0.5;
export const LIBRARY_ROLES = Object.freeze(['vocals', 'drums', 'bass', 'other']);

/** The stem role a clip's audio was cut from: its recorded source, else its stem URL. */
export function libraryRoleOf(asset) {
  let role = asset?.source?.role;
  if (!role && typeof asset?.bufferReference === 'string') {
    const m = /[?&]name=([a-z]+)/.exec(asset.bufferReference);
    role = m?.[1];
  }
  if (role === 'percussion') return 'drums';
  return LIBRARY_ROLES.includes(role) ? role : 'other';
}
export const EXPORT_CLIP_LIMIT = 32;
const MIB = 1024 * 1024;
/** The Stem Desk's accepted decoded-PCM budgets, unchanged. */
export const DECODE_LIMITS = Object.freeze({
  section: Object.freeze({ perStem: 40 * MIB, total: 320 * MIB }),
  full: Object.freeze({ perStem: 128 * MIB, total: 1024 * MIB }),
});
export const PEAK_BUCKET_FRAMES = 256;

const peakCache = new Map();

/** Min/max waveform peaks from REAL decoded PCM (cached per reference). */
export function computePeaks(channels, bucketFrames = PEAK_BUCKET_FRAMES) {
  const l = channels[0];
  const r = channels[1] ?? channels[0];
  const n = Math.ceil(l.length / bucketFrames);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let b = 0; b < n; b += 1) {
    let lo = 0;
    let hi = 0;
    const end = Math.min(l.length, (b + 1) * bucketFrames);
    for (let i = b * bucketFrames; i < end; i += 1) {
      const v = (l[i] + r[i]) * 0.5;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { bucketFrames, sampleRate: SAMPLE_RATE, min, max };
}

export function peaksFor(reference) {
  return peakCache.get(reference) ?? null;
}

export function beatsToFrames(beats, bpm) {
  return Math.round(beats * (60 / bpm) * SAMPLE_RATE);
}

export function framesToBeats(frames, bpm) {
  return (frames / SAMPLE_RATE) * (bpm / 60);
}

function slug(text) {
  const s = String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'arrangement';
}

function errorText(err) {
  if (err instanceof InvalidEditError) return err.message;
  return err?.message || String(err);
}

const ACTIVE = new Set(['starting', 'playing', 'seeking']);
const LANE_COUNT = 8;

export class DawSession {
  /**
   * @param {object} deps {fetchImpl, createContext, decodeAudio?, RealtimeEngine,
   *   renderOffline, StretchFactory, modules:{limiterModuleUrl}, onChange?,
   *   onMessage?, randomId?, engineOptions?}
   */
  constructor(deps) {
    this.deps = deps;
    // OWNERSHIP. `generation` is the identity of the open project: it is
    // bumped synchronously at the start of New and Open (even Open of the same
    // id) and on dispose, and nowhere else. `bankRevision` counts changes to
    // each bank's material (see #bankDigest). An operation claims what it will
    // touch (`claim`), and asks `owns(token)` after every await.
    this.generation = 0;
    this.bankRevision = { A: 0, B: 0 };
    this._bankDigest = { A: '', B: '' };
    // ABRACADABRA-0: the same idea per LANE. A composition chooses its lanes
    // only after the model answers, so Send records all eight and the answer
    // asks only about the lanes it writes. Bumped wherever bankRevision is.
    this.laneRevision = Array.from({ length: LANE_COUNT }, () => 0);
    this._laneDigest = Array.from({ length: LANE_COUNT }, () => '');
    // The shared tempo and meter are NOT bank material: they move when the
    // first song is brought in. Only a plan that depends on them claims them.
    this.tempoRevision = 0;
    this._tempoDigest = '';
    this.edit = new EditEngine();
    this.tempoEntered = false;
    this.#watch(this.edit);
    this.buffers = {}; // ONE object for the whole session: the engine reads it live
    // Counts project changes (Open, New) from the moment they BEGIN, before
    // the edit engine is swapped, so a take measured or loaded across one is
    // retired and a decode that started before one is not cached after it.
    this.transitions = 0;
    // How many Open/New calls are still in flight. While one is, the old
    // project must not be written or played by anything automatic.
    this.pendingTransitions = 0;
    // Bumped on every successful bring-in of a group, including a reload of
    // the same recording at another section, so an in-flight take can tell.
    this.importGeneration = { A: 0, B: 0 };
    // Aborted when Open or New begins, so a passage fetch for the old project stops.
    this._sourceAbort = new AbortController();
    this.unlimitedArrangementAudio = true;
    this.decodedBytes = 0;
    this.ctx = null;
    this.monitor = null;
    this.monitorDb = DEFAULT_MONITOR_DB;
    this.engine = null;
    this._engineEdit = null; // the EditEngine the installed engine was built for
    this.enginePrep = null;
    this.cueFrame = 0;
    this.cueBeat = 0; // exact musical cue (frames round; splits at the cue must not)
    this.projectId = null;
    this.projectName = 'Untitled arrangement';
    this.savedRevision = null;
    this.lastExport = null;
    this.messages = [];
    this._sync = Promise.resolve();
    this._disposed = false;
    this._playTicket = 0;
    // Ownership of the transport (OPERATION IGNITION / BLOCKER 1). Each play
    // mints a transport-operation id; only the operation that started the
    // CURRENT playback may stop it. stop() retires that ownership, so a retired
    // Producer callback can never stop a newer operation's Play.
    this._transportOp = 0;
    this._transportOwner = 0;
  }

  // ---------------------------------------------------------------- reading

  get state() { return this.edit.state; }

  get bpm() { return this.edit.state.transport.masterBpm; }

  get dirty() { return this.savedRevision !== this.edit.revision; }

  phase() {
    if (this.enginePrep) return 'preparing';
    return this.engine ? this.engine.state().phase : 'audio off';
  }

  isPlaying() { return ACTIVE.has(this.phase()); }

  /** The beat being HEARD now (the engine clock minus output + limiter delay). */
  playheadBeat() {
    const e = this.engine;
    if (e && ACTIVE.has(e.state().phase)) {
      const heardAt = this.ctx.currentTime - e.outputDelaySec();
      return framesToBeats(Math.max(0, e.playheadAt(heardAt)), this.bpm);
    }
    return this.cueBeat;
  }

  arrangementEndBeat() {
    let end = 0;
    for (const c of this.edit.state.clips) end = Math.max(end, c.timelineStartBeat + c.durationBeats);
    return end;
  }

  #emit(kind = 'state') {
    if (!this._disposed) this.deps.onChange?.(kind);
  }

  say(kind, code, message) {
    const entry = { kind, code, message, at: Date.now() };
    this.messages.push(entry);
    if (this.messages.length > 20) this.messages.shift();
    this.deps.onMessage?.(entry);
    return entry;
  }

  // -------------------------------------------------------------- ownership

  /**
   * Everything an edit to bank `group` can change, and nothing else: the
   * bank's four lanes (all fields), the clips on them (all fields, in order)
   * and every asset those clips reference. The project tempo and meter are
   * the separate `tempoRevision`. Selection, focus, the playhead and render
   * state are not in ProjectState's bank material and are not here.
   */
  #bankDigest(group) {
    const base = GROUP_BASE[group];
    return this.#laneDigest(base, 4);
  }

  /** The digest of `count` lanes from `base`: their tracks, clips and referenced assets. */
  #laneDigest(base, count) {
    const state = this.edit.state;
    const stable = (v) => (Array.isArray(v) ? v.map(stable)
      : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))
        : v);
    const clips = state.clips.filter((c) => c.trackIndex >= base && c.trackIndex < base + count);
    const assetIds = [...new Set(clips.map((c) => c.assetId))].sort();
    return JSON.stringify(stable([
      state.tracks.slice(base, base + count), clips, assetIds.map((id) => state.assets[id] ?? null),
    ]));
  }

  /** Bump a bank's revision when its material differs from the last look. */
  #refreshBanks() {
    for (const group of Object.keys(GROUP_BASE)) {
      const digest = this.#bankDigest(group);
      if (digest !== this._bankDigest[group]) {
        this._bankDigest[group] = digest;
        this.bankRevision[group] += 1;
      }
    }
    for (let lane = 0; lane < LANE_COUNT; lane += 1) {
      const digest = this.#laneDigest(lane, 1);
      if (digest !== this._laneDigest[lane]) {
        this._laneDigest[lane] = digest;
        this.laneRevision[lane] += 1;
      }
    }
    const tempo = JSON.stringify([this.edit.state.transport.masterBpm, this.edit.state.transport.timeSignature]);
    if (tempo !== this._tempoDigest) {
      this._tempoDigest = tempo;
      this.tempoRevision += 1;
    }
  }

  #bumpLanes() {
    for (let lane = 0; lane < LANE_COUNT; lane += 1) this.laneRevision[lane] += 1;
  }

  /** Watch one EditEngine: every committed edit, undo and redo passes here. */
  #watch(engine) {
    engine.onStateChange = () => { if (this.edit === engine) this.#refreshBanks(); };
    this.#refreshBanks();
  }

  /**
   * An ownership token for an operation that will touch `banks` ('A', 'B' or
   * both; an EMPTY bank it will fill counts). It records the open project
   * (its generation AND its EditEngine, so work started while a New or Open
   * was swapping the project is retired by that swap) and each bank's
   * revision now. `tempo: true` also records the shared tempo and meter, for
   * a plan whose result depends on them.
   */
  claim(banks = [], { tempo = false, lanes = null } = {}) {
    this.#refreshBanks();
    const list = typeof banks === 'string' ? [banks] : [...banks];
    const revisions = {};
    for (const g of list) {
      if (GROUP_BASE[g] === undefined) throw new RangeError('bank must be A or B');
      revisions[g] = this.bankRevision[g];
    }
    const token = { generation: this.generation, engine: this.edit, revisions };
    if (tempo) token.tempo = this.tempoRevision;
    // `lanes: 'all'` records every lane's revision (a composition's Send-time
    // snapshot); `owns(token, { onlyLanes })` then asks only about its targets.
    if (lanes === 'all') token.lanes = [...this.laneRevision];
    else if (lanes !== null) throw new RangeError("lanes must be 'all'");
    return token;
  }

  /** True while the same project (and the same EditEngine) is open. */
  current(token) {
    if (!token || this._disposed || token.generation !== this.generation || token.engine !== this.edit) return false;
    // Golden Ear review #3: while an Open or New is loading, the outgoing
    // project accepts no new work. Only the transition's own token (used to
    // decode the incoming project) stays current through that interval.
    return this.pendingTransitions === 0 || token.transition === this.transitions;
  }

  /**
   * True only if the project is the same one AND no claimed bank has changed
   * since the claim: not by the musician, not by undo, not by an asset edit.
   * `only` narrows the question to those banks (and `tempo` to whether the
   * shared tempo is asked): a Selector answer only needs the banks its
   * actions touch.
   */
  owns(token, { only = null, tempo = null, onlyLanes = null } = {}) {
    if (!this.current(token)) return false;
    this.#refreshBanks();
    const banks = Object.entries(token.revisions ?? {}).filter(([g]) => !only || only.includes(g));
    if (!banks.every(([g, rev]) => this.bankRevision[g] === rev)) return false;
    // ABRACADABRA-0: only the lanes a composition writes. A token that never
    // recorded lanes cannot prove them, so it owns none.
    if (onlyLanes) {
      if (!Array.isArray(token.lanes)) return false;
      if (!onlyLanes.every((i) => Number.isInteger(i) && i >= 0 && i < LANE_COUNT && this.laneRevision[i] === token.lanes[i])) return false;
    }
    const askTempo = tempo ?? token.tempo !== undefined;
    return !askTempo || token.tempo === undefined || this.tempoRevision === token.tempo;
  }

  /** A new token for the same banks, taken after an operation's own commit. */
  reclaim(token) {
    return this.claim(Object.keys(token?.revisions ?? {}), {
      tempo: token?.tempo !== undefined, ...(Array.isArray(token?.lanes) ? { lanes: 'all' } : {}),
    });
  }

  // ---------------------------------------------------------------- editing

  /** Run one edit (or a coalesced gesture step); refusals are reported, never thrown. */
  apply(command, gestureKey = null) {
    try {
      const result = gestureKey ? this.edit.runGesture(command, gestureKey) : this.edit.run(command).result;
      if (command.name === 'setMasterBpm') this.tempoEntered = true;
      this.#afterEdit();
      return { ok: true, result };
    } catch (err) {
      this.say('refused', err.code || 'EDIT_REFUSED', errorText(err));
      this.#emit('refused');
      return { ok: false, error: err };
    }
  }

  endGesture() { this.edit.endGesture(); }

  /**
   * Paste a clipboard (edit-api clipboardFromClips / clipboardFromRegion) as
   * ONE undoable pasteClipboard edit. A piece whose source is not decoded in
   * this session (copied before Open) is decoded first under the usual
   * limits; if the project changed while it decoded, nothing is pasted.
   */
  async pasteClipboard(clipboard, startBeat, trackIndex) {
    const token = this.claim([]);
    const pieces = Array.isArray(clipboard?.pieces) ? clipboard.pieces : [];
    const missing = [...new Map(pieces.filter((p) => p?.asset?.bufferReference && !this.buffers[p.asset.bufferReference])
      .map((p) => [p.asset.bufferReference, p.asset])).values()];
    for (const asset of missing) {
      try {
        await this.#decode(asset.bufferReference, asset.source?.section === 'full' ? DECODE_LIMITS.full : DECODE_LIMITS.section, undefined, token);
      } catch (err) {
        this.say('refused', 'PASTE_SOURCE_UNAVAILABLE', `the copied audio could not be loaded: ${errorText(err)}`);
        this.#emit('refused');
        return { ok: false, error: err };
      }
      if (!this.current(token)) {
        this.say('refused', 'PASTE_STALE', 'the arrangement changed while the copied audio loaded; nothing was pasted');
        this.#emit('refused');
        return { ok: false, error: new Error('stale paste') };
      }
    }
    return this.apply({ name: 'pasteClipboard', args: { clipboard, startBeat, trackIndex } });
  }

  /**
   * OPERATION OPEN THE RECORD SLEEVES: place ONE Library stem on the lane and
   * beat the musician chose, as one undoable loadStemToTrack. It decodes the
   * stem's own route (a section of it, or full length) under the usual
   * limits, plays at its own speed, and never trims, moves or replaces a clip:
   * a span that would overlap a clip on that lane is refused. It does not
   * start playback. The asset keeps (stemSetId, role) and the original
   * recording as provenance; the owner's label is looked up live, never
   * stored.
   *
   * @param {{stemSetId, role, audioUrl, trackId, trackName, method?, modelName?}} stem
   * @param {{trackIndex, startBeat, section: {startSec, seconds}|'full', url,
   *          bpm?: number|null, bpmSource?: 'measured'|'entered'|null,
   *          lengthSec?: number}} place  lengthSec (Stem-Focus selection) places
   *          only that many source seconds from the section's start, in the
   *          same single loadStemToTrack.
   */
  async placeStem(stem, place, { signal, token: given } = {}) {
    // The caller may have claimed the project when the musician pressed the
    // button (before any lookup of its own); with no token it is claimed here.
    const token = given ?? this.claim([]);
    const { trackIndex, startBeat, section, url } = place;
    const refuse = (code, message) => {
      this.say('refused', code, message);
      this.#emit('refused');
      return { ok: false, error: Object.assign(new Error(message), { code }) };
    };
    if (!this.current(token)) return refuse('PLACE_STALE', 'the arrangement changed before the stem was placed; nothing was placed');
    if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex >= this.state.tracks.length) {
      return refuse('PLACE_LANE_REQUIRED', 'choose the lane the stem goes on');
    }
    if (!Number.isFinite(startBeat) || startBeat < 0) return refuse('PLACE_POSITION_REQUIRED', 'choose the bar the stem starts at');
    const base = `/api/stems/${stem?.stemSetId}/audio?name=${stem?.role}`;
    if (!stem || stem.audioUrl !== base || typeof url !== 'string' || !(url === base || url.startsWith(`${base}&`))) {
      return refuse('PLACE_SOURCE_INVALID', 'that stem has no Studio audio route');
    }
    let record;
    try {
      record = await this.#decode(url, section === 'full' ? DECODE_LIMITS.full : DECODE_LIMITS.section, signal, token);
    } catch (err) {
      return refuse('PLACE_SOURCE_UNAVAILABLE', `the stem could not be loaded: ${errorText(err)}`);
    }
    if (!this.current(token)) {
      return refuse('PLACE_STALE', 'the arrangement changed while the stem loaded; nothing was placed');
    }
    // Natural speed: the clip's length in beats is its seconds at the project tempo.
    const wanted = Number.isFinite(place.lengthSec) && place.lengthSec > 0 ? Math.min(place.lengthSec, record.durationSec) : null;
    const lengthBeats = (wanted ?? record.durationSec) * (this.state.transport.masterBpm / 60);
    const end = startBeat + lengthBeats;
    const lane = this.state.tracks[trackIndex];
    const blocking = this.state.clips.filter((c) => c.trackIndex === trackIndex
      && c.timelineStartBeat < end - 1e-9 && c.timelineStartBeat + c.durationBeats > startBeat + 1e-9);
    if (blocking.length) {
      const bpb = this.state.transport.timeSignature[0];
      const bars = blocking.map((c) => `bar ${Math.floor(c.timelineStartBeat / bpb) + 1}`).join(', ');
      return refuse('PLACE_OCCUPIED', `${lane.name} already has ${blocking.length === 1 ? 'a clip' : `${blocking.length} clips`} in that span (${bars}). Nothing was moved or replaced; choose a free bar or another lane`);
    }
    const bpm = Number.isFinite(place.bpm) && place.bpm > 0 ? place.bpm : null;
    const roleText = ROLE_LABEL[stem.role] ?? stem.role;
    return this.apply({
      name: 'loadStemToTrack',
      args: {
        trackIndex,
        startBeat,
        naturalSpeed: true,
        reuseAsset: true,
        ...(wanted !== null ? { sourceOffsetSec: 0, durationBeats: lengthBeats } : {}),
        audioFile: {
          // A stable name from the recording and the role token; the owner's
          // label is shown live from the stem set, so a rename never edits
          // a saved arrangement.
          name: `${stem.trackName || stem.trackId || 'Library'} — ${roleText}`,
          durationSec: record.durationSec,
          bufferReference: url,
          nativeBpm: bpm,
          nativeBpmSource: bpm ? (place.bpmSource === 'entered' ? 'owner' : 'analysis') : undefined,
          source: {
            trackId: stem.trackId ?? null, title: stem.trackName ?? null, role: stem.role,
            method: stem.method ?? null, modelName: stem.modelName ?? null, stemSetId: stem.stemSetId,
            section, origin: 'library-stem',
          },
        },
      },
    });
  }

  undo() {
    if (!this.edit.undo()) return false;
    this.#afterEdit();
    return true;
  }

  redo() {
    if (!this.edit.redo()) return false;
    this.#afterEdit();
    return true;
  }

  #afterEdit() {
    this.#emit('edit');
    this.sync();
  }

  /**
   * Push the current ProjectState to the live engine: mixer moves ramp on the
   * shared backbone; clip edits re-anchor through the Seek handover; a loop
   * change goes through the engine's own setLoop. Serialized, so edits apply
   * in order.
   */
  sync() {
    this._sync = this._sync.then(async () => {
      const e = this.engine;
      if (!e || this._disposed) return;
      const plan = compileRenderPlan(this.edit.state);
      const outcome = await e.replacePlan(plan);
      if (outcome?.refused) this.#emit('refused');
      this.#syncLoop();
    }).catch((err) => { this.say('error', 'SYNC_FAILED', errorText(err)); });
    return this._sync;
  }

  #loopFrames() {
    const loop = this.edit.state.transport.loopRange;
    return loop ? [beatsToFrames(loop[0], this.bpm), beatsToFrames(loop[1], this.bpm)] : null;
  }

  #syncLoop() {
    const e = this.engine;
    if (!e) return;
    const want = this.#loopFrames();
    const have = e.state().loop;
    if (JSON.stringify(want) === JSON.stringify(have)) return;
    e.setLoop(want);
    if (JSON.stringify(e.state().loop) !== JSON.stringify(want)) {
      // Refused by the engine (too short): the reason is in the messages. The
      // project keeps the owner's loop; the engine plays what it accepted.
      this.say('notice', 'LOOP_NOT_PLAYED', 'the loop is shorter than the transport can hand over safely; widen it to at least one beat');
    }
  }

  // ---------------------------------------------------------------- assets

  /**
   * Decode one stem. `token` is the requesting operation's ownership and
   * `alive` its own liveness (Take over, a newer turn): if either is gone when
   * the audio arrives, the PCM is neither published nor charged to the byte
   * budget (it is returned unpublished with `retired: true`).
   *
   * With `stage` (a Map) the PCM is held there instead of in `buffers`, and
   * counted against the budget with what is already staged, until the caller
   * commits it with `#publish`. A decode that settles for a URL somebody else
   * already published returns that record and charges nothing more.
   */
  async #decode(url, limits, signal, token, { alive = null, stage = null } = {}) {
    if (this.buffers[url]) return this.buffers[url];
    if (stage?.has(url)) return stage.get(url);
    const startedIn = this.transitions;
    const res = await this.deps.fetchImpl(url, { signal });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const bytes = await res.arrayBuffer();
    const audio = await (this.deps.decodeAudio
      ? this.deps.decodeAudio(bytes)
      : new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(bytes));
    const retired = () => (token && !this.current(token)) || (alive && !alive()) || this._disposed;
    const gone = () => ({ channels: [], durationSec: audio.length / SAMPLE_RATE, bytes: 0, retired: true });
    if (retired()) return gone(); // a retired operation holds nothing: no cache entry, no bytes charged
    // A load cancelled while it decoded (Take over, You play), or one that an
    // Open/New overtook, leaves nothing behind: no cached buffer, no bytes, no peaks.
    if (signal?.aborted) throw new DOMException('the load was cancelled', 'AbortError');
    if (this.transitions !== startedIn) throw new Error('the arrangement changed while this loaded');
    if (this.buffers[url]) return this.buffers[url]; // another decode of this URL settled first
    if (stage?.has(url)) return stage.get(url);
    if (audio.sampleRate !== SAMPLE_RATE) throw new Error(`decoded at ${audio.sampleRate} Hz, expected ${SAMPLE_RATE}`);
    if (audio.numberOfChannels > 2) throw new Error('only mono or stereo stems are supported');
    const decoded = audio.length * audio.numberOfChannels * 4;
    if (decoded > limits.perStem) {
      throw Object.assign(new Error(`decodes to ${(decoded / MIB).toFixed(1)} MiB, over the ${limits.perStem / MIB} MiB per-stem limit; choose a shorter section`), { code: 'BUDGET_EXCEEDED' });
    }
    let held = this.decodedBytes;
    if (stage) for (const [u, r] of stage) if (!this.buffers[u]) held += r.bytes;
    if (!this.unlimitedArrangementAudio && held + decoded > limits.total) {
      throw Object.assign(new Error(`would hold ${((held + decoded) / MIB).toFixed(1)} MiB of decoded audio, over the ${limits.total / MIB} MiB limit`), { code: 'BUDGET_EXCEEDED' });
    }
    const channels = [];
    for (let c = 0; c < audio.numberOfChannels; c += 1) channels.push(audio.getChannelData(c));
    const record = { channels, durationSec: audio.length / SAMPLE_RATE, bytes: decoded };
    if (stage) { stage.set(url, record); return record; }
    return this.#publish(url, record);
  }

  /** Make one decoded stem the session's: charged to the budget exactly once per URL. */
  #publish(url, record) {
    if (this.buffers[url]) return this.buffers[url];
    this.buffers[url] = record;
    this.decodedBytes += record.bytes;
    if (!peakCache.has(url)) peakCache.set(url, computePeaks(record.channels));
    return record;
  }

  /**
   * Bring one track's four stems onto its four lanes (A: 0-3, B: 4-7) as ONE
   * undoable step. Clips already on those lanes are replaced; their sources
   * stay referenced by history so Undo brings them back.
   *
   * @param {'A'|'B'} group
   * @param {{trackId, title, bpm?, stems: Array<{role,url,method?,modelName?,stemSetId?}>,
   *          section: {startSec, seconds}|'full'}} source
   * @param {{signal?: AbortSignal, token?: object, isCurrent?: () => boolean}} [guard]
   *   `isCurrent` is the caller's own liveness (Take over, a newer turn): a
   *   false answer after any decode applies nothing ('cancelled').
   *   `token` is the ownership claimed for this import (`claim([group])`, or
   *   every bank the operation touches). It is asked after every decode and
   *   again at the commit: if the project was replaced, or any claimed bank
   *   changed (a hand edit, an undo, a Source tempo edit), nothing is applied.
   *   With no token the import claims `group` when it starts.
   *   A refusal is `{ok:false, refused, reason}`; it edits nothing and says
   *   nothing. `refused` is 'stale-project' (a different project is open) or
   *   'group-changed' (a claimed bank changed). On success the outcome carries
   *   `token`: the same claim re-taken AFTER this import's own commit, so the
   *   operation's later steps are not blocked by the change it just made.
   */
  async importGroup(group, source, { signal, token: given, isCurrent } = {}) {
    const base = GROUP_BASE[group];
    if (base === undefined) throw new RangeError('group must be A or B');
    const token = given ?? this.claim([group]);
    const refusal = () => {
      if (this._disposed) return null;
      if (isCurrent && !isCurrent()) {
        return { ok: false, refused: 'cancelled', reason: 'The request was overtaken, so nothing was placed.' };
      }
      if (!this.current(token)) {
        return { ok: false, refused: 'stale-project', reason: 'The arrangement changed while the song decoded, so nothing was placed.' };
      }
      if (!this.owns(token)) {
        return { ok: false, refused: 'group-changed', reason: `Song ${Object.keys(token.revisions).join(' and ') || group}'s lanes changed while the song decoded, so I have not replaced them.` };
      }
      return undefined;
    };
    const limits = source.section === 'full' ? DECODE_LIMITS.full : DECODE_LIMITS.section;
    const byRole = new Map(source.stems.map((s) => [s.role, s]));
    const missing = ROLES.filter((r) => !byRole.has(r));
    if (missing.length) throw new Error(`track ${source.title} is missing ${missing.join(', ')} stems`);
    const decoded = [];
    const staged = new Map(); // nothing is published or charged until the import commits
    for (const role of ROLES) {
      const stem = byRole.get(role);
      decoded.push([role, stem, await this.#decode(stem.url, limits, signal, token, { alive: isCurrent, stage: staged })]);
      const out = refusal();
      if (out !== undefined) return out;
    }
    const empty = this.edit.state.clips.length === 0;
    const bpm = Number.isFinite(source.bpm) && source.bpm > 0 ? source.bpm : null;
    const commands = [];
    if (empty && !this.tempoEntered && bpm && Math.abs(bpm - this.bpm) > 1e-6) {
      // A fresh arrangement takes the first track's measured tempo, so the
      // bar ruler lines up with what is heard. Said in the message below.
      commands.push({ name: 'setMasterBpm', args: { masterBpm: Math.round(bpm * 100) / 100 } });
    }
    for (const clip of this.edit.state.clips) {
      if (clip.trackIndex >= base && clip.trackIndex < base + 4) commands.push({ name: 'deleteClip', args: { clipId: clip.id } });
    }
    decoded.forEach(([role, stem, record], i) => {
      const label = `${group} ${ROLE_LABEL[role]}`;
      commands.push({ name: 'setTrackName', args: { trackIndex: base + i, name: label } });
      commands.push({
        name: 'loadStemToTrack',
        args: {
          trackIndex: base + i,
          naturalSpeed: true,
          audioFile: {
            name: `${source.title} — ${ROLE_LABEL[role]}`,
            durationSec: record.durationSec,
            bufferReference: stem.url,
            nativeBpm: bpm,
            nativeBpmSource: bpm ? 'analysis' : undefined,
            source: {
              trackId: source.trackId, title: source.title, role, group,
              method: stem.method ?? null, modelName: stem.modelName ?? null, stemSetId: stem.stemSetId ?? null,
              section: source.section,
            },
          },
        },
      });
    });
    // The last refusal check above has no await after it. Other requests may
    // have published PCM since each stem was staged (and a stem that was
    // staged may now be cached), so the live total plus what this batch still
    // has to publish is checked against the limit now. Over it, nothing is
    // published and nothing is applied.
    let adding = 0;
    for (const [url, record] of staged) if (!this.buffers[url]) adding += record.bytes;
    if (!this.unlimitedArrangementAudio && this.decodedBytes + adding > limits.total) {
      return {
        ok: false, refused: 'over-budget',
        reason: `The song would bring the decoded audio to ${((this.decodedBytes + adding) / MIB).toFixed(1)} MiB, over the ${limits.total / MIB} MiB limit, so nothing was placed.`,
      };
    }
    // Publish the staged PCM now, and take it back if the edit itself is refused.
    const published = [];
    for (const [url, record] of staged) {
      if (!this.buffers[url]) { this.#publish(url, record); published.push(url); }
    }
    const outcome = this.apply({ name: 'batch', args: { commands } });
    if (!outcome.ok) {
      for (const url of published) {
        this.decodedBytes -= this.buffers[url].bytes;
        delete this.buffers[url];
        peakCache.delete(url);
      }
    }
    if (outcome.ok) {
      outcome.token = this.reclaim(token); // after our OWN commit
      this.importGeneration[group] = (this.importGeneration[group] ?? 0) + 1;
      const tempoNote = commands[0]?.name === 'setMasterBpm'
        ? ` Project tempo set to ${commands[0].args.masterBpm} BPM from ${source.title}'s analysis.`
        : '';
      this.say('notice', 'IMPORTED', `${source.title}: four stems on lanes ${group} Vocals to ${group} Other, at their own speed.${tempoNote}`);
    }
    return outcome;
  }

  /**
   * Decode one more source (a passage the Producer found) under the same
   * per-stem and total budgets, before any edit refers to it. Makes no sound.
   */
  async loadSource(url, { signal, token, alive, stage = null } = {}) {
    // The caller's cancel, or Open/New beginning, stops the fetch.
    const project = this._sourceAbort.signal;
    const both = !signal ? project : typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, project]) : signal;
    return this.#decode(url, this.#sourceLimits(), both, token ?? this.claim([]), { alive, stage });
  }

  #sourceLimits() {
    const usesFull = Object.values(this.edit.state.assets).some((a) => a.source?.section === 'full');
    return usesFull ? DECODE_LIMITS.full : DECODE_LIMITS.section;
  }

  /**
   * Make staged PCM (`loadSource` with `stage`) the session's, charged once
   * per URL. Refused (`false`, nothing published) when the project changed, or
   * when the live total plus the staged URLs still absent from the cache is
   * over the limit: other requests may have published since staging.
   */
  commitStaged(stage, token = null) {
    if (token && !this.current(token)) return false;
    let adding = 0;
    for (const [url, record] of stage) if (!this.buffers[url]) adding += record.bytes;
    if (!this.unlimitedArrangementAudio && this.decodedBytes + adding > this.#sourceLimits().total) return false;
    for (const [url, record] of stage) this.#publish(url, record);
    stage.clear();
    return true;
  }

  /**
   * Take back PCM that `commitStaged` just published for a composition whose
   * batch was then refused: it leaves the cache and the byte budget as if it
   * had never been published. Only the URLs the caller itself published.
   */
  unpublish(urls) {
    for (const url of urls) {
      const record = this.buffers[url];
      if (!record) continue;
      this.decodedBytes -= record.bytes;
      delete this.buffers[url];
      peakCache.delete(url);
    }
  }

  /**
   * Which library track each bank holds, read from the clips on its lanes.
   * The first recording found names the bank (as always). A bank that holds
   * clips from more than one recording also says `mixed: true` and lists
   * every recording in `sources` (ABRACADABRA-0: a composition puts three
   * recordings on one bank's lanes), so nothing reads the first as the whole.
   */
  groups() {
    const out = {};
    const state = this.edit.state;
    for (const [group, base] of Object.entries(GROUP_BASE)) {
      const clips = state.clips.filter((c) => c.trackIndex >= base && c.trackIndex < base + 4
        && state.assets[c.assetId]?.source?.trackId);
      const clip = clips[0];
      const src = clip ? state.assets[clip.assetId].source : null;
      if (!src) continue;
      out[group] = { trackId: src.trackId, title: src.title, stemSetId: src.stemSetId ?? null,
        bpm: state.assets[clip.assetId].nativeBpm ?? null };
      const seen = new Map();
      for (const c of clips) {
        const s2 = state.assets[c.assetId].source;
        const key = `${s2.trackId}|${s2.stemSetId ?? ''}`;
        if (!seen.has(key)) seen.set(key, { trackId: s2.trackId, title: s2.title ?? null, stemSetId: s2.stemSetId ?? null, clipIds: [] });
        seen.get(key).clipIds.push(c.id);
      }
      if (seen.size > 1) { out[group].mixed = true; out[group].sources = [...seen.values()]; }
    }
    return out;
  }

  // ---------------------------------------------------------------- transport

  async #ensureEngine() {
    if (this.engine) return this.engine;
    if (this.enginePrep) return this.enginePrep;
    // The engine is built for THIS project. If a New or Open (or dispose)
    // retires it while it prepares, the prepared engine is disposed, never
    // installed: its plan is for a project that is not open any more.
    const generation = this.generation;
    const forEdit = this.edit;
    const mine = () => !this._disposed && this.generation === generation && this.edit === forEdit;
    this.enginePrep = (async () => {
      if (!this.ctx) {
        this.ctx = this.deps.createContext(); // only ever reached from Play
        const monitor = this.ctx.createGain();
        monitor.gain.value = 10 ** (this.monitorDb / 20); // unconnected: not a live write
        monitor.connect(this.ctx.destination);
        this.monitor = monitor;
      }
      if (this.ctx.state !== 'running') await this.ctx.resume();
      if (!mine()) return null;
      const planned = this.edit.revision;
      const plan = compileRenderPlan(this.edit.state);
      const engine = new this.deps.RealtimeEngine(this.ctx, plan, this.buffers, {
        ...this.deps.modules,
        StretchFactory: this.deps.StretchFactory,
        destination: this.monitor,
        onStateChange: () => this.#emit('transport'),
        onParked: (frame) => {
          // A new engine parks at frame 0 while it prepares. That is not the
          // musician moving the cue: Play from a cue chosen before the first
          // Play must start there.
          if (!this.engine) return;
          if (frame !== this.cueFrame) { this.cueFrame = frame; this.cueBeat = framesToBeats(frame, this.bpm); }
          try { this.edit.setPlayhead(this.cueBeat); } catch { /* bookkeeping only */ }
          this.#emit('transport');
        },
        onFail: (e) => { this.say('error', e.code, e.message); this.#emit('transport'); },
        onWarn: (e) => { this.say('warning', e.code, e.message); this.#emit('transport'); },
        onCapacityError: (e) => { this.say('refused', e.code, e.message); this.#emit('transport'); },
        onNotice: (e) => { this.say('notice', e.code, e.message); },
        ...(this.deps.engineOptions ?? {}),
      });
      await engine.prepare();
      if (!mine()) { engine.dispose(); return null; }
      // An edit made while the engine prepared found no engine to update.
      if (this.edit.revision !== planned) await engine.replacePlan(compileRenderPlan(this.edit.state));
      if (!mine()) { engine.dispose(); return null; }
      this.engine = engine;
      this._engineEdit = forEdit;
      this.#syncLoop();
      return engine;
    })();
    try {
      return await this.enginePrep;
    } finally {
      this.enginePrep = null;
      this.#emit('transport');
    }
  }

  /**
   * @param {{token?: object, alive?: () => boolean, transport?: number}} [guard]
   *   `token` is the caller's ownership claim (project and claimed banks),
   *   `alive` its own liveness (a turn id + project epoch, or a measured
   *   take's request authority), and `transport` an operation id reserved with
   *   `transportToken()` so the caller can later stop ONLY its own playback
   *   (`stopOwned`). All are re-checked at each await and immediately before
   *   the engine starts: a Play asked for by a retired request starts nothing.
   */
  async play({ token, alive, transport } = {}) {
    // The caller's FULL ownership (project and every claimed bank), not just
    // the project: an edit to a claimed bank while Play waited retires it.
    const mine = () => (!token || this.owns(token)) && (typeof alive !== 'function' || alive() !== false);
    if (!mine()) return false;
    // Review 2026-12-11: while an Open or New is loading, the open project is
    // about to be replaced. Playing it then would sound the old arrangement
    // (or keep its engine running after the switch), so every Play, the
    // musician's included, is refused until the switch has finished.
    if (this.pendingTransitions > 0) {
      this.say('notice', 'OPENING', 'another arrangement is opening; press Play when it has loaded');
      return false;
    }
    if (!this.edit.state.clips.length) {
      this.say('notice', 'NOTHING_TO_PLAY', 'bring stems onto the lanes first');
      return false;
    }
    if (this.isPlaying()) return true;
    // REPAIR 003 / BLOCKER 1: EVERY genuinely new Play request claims a fresh
    // authority generation by bumping _playTicket here (not only in stop()). A
    // newer Play or a Stop supersedes every older request, so a deferred Play
    // whose AudioContext.resume completes late loses authority before it can
    // reach engine.play(). `alive` lets a caller (the Producer) withdraw its
    // own request when its take is retired. Both are re-checked at each async
    // boundary and immediately before deferred playback begins.
    const authority = ++this._playTicket;
    // The old owner's cleanup must also leave a newer, still-pending Play alone.
    this._transportOwner = 0;
    // Identify the transport operation entitled to own the playback this play
    // starts. A caller may reserve a token beforehand so it can later stop ONLY
    // its own transport; otherwise a fresh operation id is minted here.
    const op = transport ?? ++this._transportOp;
    const transitions = this.transitions;
    const live = () => this._playTicket === authority && this.transitions === transitions
      && this.pendingTransitions === 0 && mine();
    try {
      const engine = await this.#ensureEngine();
      if (!engine || !live()) return false;
      // The installed plan must be the open project's: never start another's.
      if (this.engine !== engine || (this._engineEdit && this._engineEdit !== this.edit)) return false;
      await this._sync;
      if (!live()) return false;
      if (this.ctx.state !== 'running') await this.ctx.resume();
      if (!live()) return false; // request identity re-checked immediately before deferred playback begins
      this._transportOwner = op;
      engine.play(this.cueFrame);
      this.#emit('transport');
      return live() && ACTIVE.has(engine.state().phase);
    } catch (err) {
      if (!mine()) return false; // a retired operation reports nothing
      this.say('error', 'PLAY_FAILED', errorText(err));
      this.#emit('transport');
      return false;
    }
  }

  /** Mint a transport-operation token before a play that may later be stopped. */
  transportToken() { return ++this._transportOp; }

  /**
   * Stop only the playback owned by `token`. This is the SECOND request-
   * identity check (BLOCKER 1): a newer Play, a Stop, a takeover, or a
   * withdrawn/retired request has already changed _transportOwner, so the
   * retired operation's cleanup becomes a no-op instead of stopping the newer
   * transport. Returns whether a stop was actually performed.
   */
  stopOwned(token) {
    if (!token || token !== this._transportOwner) return false;
    this.stop();
    return true;
  }

  /** Stop fades out and returns to the cue (where Play last started). */
  stop() {
    this._playTicket += 1;
    this._transportOwner = 0;
    const e = this.engine;
    if (e && ACTIVE.has(e.state().phase)) e.stop();
    this.#emit('transport');
  }

  /** Pause fades out and moves the cue to the position heard. */
  pause() {
    const e = this.engine;
    if (!e || !ACTIVE.has(e.state().phase)) return;
    const heard = Math.round(e.playheadAt(this.ctx.currentTime - e.outputDelaySec()));
    e.pause();
    this.cueFrame = Math.max(0, heard);
    this.cueBeat = framesToBeats(this.cueFrame, this.bpm);
    try { this.edit.setPlayhead(this.cueBeat); } catch { /* bookkeeping */ }
    this.#emit('transport');
  }

  /** Move the cue (stopped) or hand playback over to `beat` (playing). */
  seek(beat) {
    const frame = Math.max(0, beatsToFrames(beat, this.bpm));
    this.cueFrame = frame;
    this.cueBeat = Math.max(0, beat);
    try { this.edit.setPlayhead(this.cueBeat); } catch { /* bookkeeping */ }
    this.engine?.seek(frame);
    this.#emit('transport');
  }

  setLoop(startBeat, endBeat) {
    return this.apply({ name: 'setLoopRange', args: { startBeat, endBeat } });
  }

  setMonitorDb(db) {
    this.monitorDb = Math.max(-48, Math.min(0, db));
    if (this.monitor && this.ctx) {
      const g = this.monitor.gain;
      const now = this.ctx.currentTime;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(10 ** (this.monitorDb / 20), now + 0.05);
    }
  }

  async #retireEngine() {
    const e = this.engine;
    if (!e) return;
    if (ACTIVE.has(e.state().phase) || e.state().phase === 'stopping') {
      e.stop();
      for (let i = 0; i < 40 && !['stopped', 'failed'].includes(e.state().phase); i += 1) {
        await new Promise((r) => globalThis.setTimeout(r, 20));
      }
    }
    e.dispose();
    if (this.engine === e) { this.engine = null; this._engineEdit = null; }
  }

  /** Release the audio device entirely (also on page hide). */
  async closeAudio() {
    await this.#retireEngine();
    if (this.ctx && this.ctx.state !== 'closed') await this.ctx.close();
    this.ctx = null;
    this.monitor = null;
    this.#emit('transport');
  }

  // ---------------------------------------------------------------- persistence

  #savedDocument(variation = null) {
    const engine = variation ? this.edit.scratch() : this.edit;
    if (variation) {
      for (let i = 0; i < variation.length; i += 64) {
        engine.run({ name: 'batch', args: { commands: variation.slice(i, i + 64) } });
      }
    }
    const doc = JSON.parse(engine.serialize());
    if (variation) {
      const used = new Set(doc.clips.map(c => c.assetId));
      for (const id of Object.keys(doc.assets)) if (!used.has(id)) delete doc.assets[id];
    }
    doc.transport.isPlaying = false;
    return doc;
  }

  // Stage missing PCM privately. Check even a cached source against storage
  // so a deleted stem cannot silently land in the next saved arrangement.
  async prepareSnapshot(project, alive) {
    const state = EditEngine.deserialize(JSON.stringify(project)).state;
    const token = this.claim([]);
    const staged = new Map();
    const limits = Object.values(state.assets).some(a => a.source?.section === 'full')
      ? DECODE_LIMITS.full : DECODE_LIMITS.section;
    for (const asset of Object.values(state.assets)) {
      const url = asset.bufferReference;
      if (!alive() || !this.current(token)) throw new Error('The project changed.');
      try {
        if (this.buffers[url]) {
          const response = await this.deps.fetchImpl(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
          await response.body?.cancel();
          if (!response.ok) throw new Error('source missing');
        } else {
          await this.#decode(url, limits, undefined, token, { stage: staged, alive });
        }
      } catch (err) {
        throw new Error(`Cannot load ${asset.name || asset.id}. ${errorText(err)}`);
      }
    }
    if (!alive() || !this.current(token)) throw new Error('The project changed.');
    return { state, staged, token, limits };
  }

  restoreSnapshot({ state, staged, token, limits }) {
    if (!this.current(token)) throw new Error('The project changed.');
    const added = [...staged.keys()].filter(url => !this.buffers[url]);
    const bytes = added.reduce((sum, url) => sum + staged.get(url).bytes, this.decodedBytes);
    if (!this.unlimitedArrangementAudio && bytes > limits.total) throw new Error('Insufficient decoded audio budget to keep Undo available.');
    for (const url of added) this.#publish(url, staged.get(url));
    const result = this.apply({ name: 'restoreSnapshot', args: { project: state } });
    if (!result.ok) {
      this.unpublish(added);
      throw result.error;
    }
  }

  async listSaved() {
    const res = await this.deps.fetchImpl('/api/arrangements');
    if (!res.ok) throw new Error(`listing saved arrangements answered ${res.status}`);
    return (await res.json()).items ?? [];
  }

  /**
   * Save the open arrangement. With no options this is the musician's Save:
   * it writes the open arrangement's own id (or a fresh one the first time).
   *   { newId: true }  SAVE AS: write a NEW id and refuse if that id already
   *                    exists, so no saved arrangement is ever overwritten.
   *   { id }           overwrite THAT saved arrangement (a confirmed save-over).
   *   { alive }        the calling turn's liveness: asked after the id lookup
   *                    and immediately before the PUT, so a retired turn (Stop,
   *                    a newer Send, New, Open) writes nothing.
   * Either way the open arrangement becomes the one just written.
   */
  async save(name = this.projectName, { newId = false, id: overwriteId = null, alive = null, variation = null } = {}) {
    if (variation && (!newId || overwriteId || !alive)) throw new Error('A variation requires a fresh save and a current project.');
    const label = String(name || '').trim() || 'Untitled arrangement';
    const rand = this.deps.randomId ?? (() => Math.random().toString(36).slice(2, 8));
    const live = () => typeof alive !== 'function' || alive();
    const retired = () => Object.assign(new Error('you had moved on to a newer request'), { code: 'RETIRED_TURN' });
    // FIRST HEARING BLOCKER 2: explicit initiating-project identity and
    // operation generation. A save (including the save inside Export) may
    // update active project metadata ONLY while the exact project it began for
    // is still the active one and no Open/New has started. Checked when the
    // response arrives, not inferred from callback completion order.
    const initiatingEdit = this.edit;
    const generation = this.transitions;
    let id;
    if (overwriteId) id = overwriteId;
    else if (newId) {
      id = `${slug(label)}-${rand()}`;
      if ((await this.listSaved()).some((s) => s?.id === id)) {
        throw Object.assign(new Error(`a saved arrangement with the id ${id} already exists, so I did not overwrite it`), { code: 'SAVE_EXISTS' });
      }
      if (!live()) throw retired();
    } else id = this.projectId ?? `${slug(label)}-${rand()}`;
    if (!live()) throw retired();
    // Golden Ear review #6: a Save As whose name lookup outlived a New or Open
    // must not write the replacement project under the old request's name.
    if (this.edit !== initiatingEdit || this.transitions !== generation || this.pendingTransitions > 0) {
      throw new Error('this save belongs to an arrangement that is no longer open');
    }
    const revision = this.edit.revision;
    const res = await this.deps.fetchImpl(`/api/arrangements/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: label, project: this.#savedDocument(variation) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error?.message || `save answered ${res.status}`);
    }
    if (this.edit !== initiatingEdit || this.transitions !== generation) {
      // A newer project owns this session. The stale response must not change
      // its id, source bindings, arrangement, undo history or Save target;
      // the export that depended on it fails clearly.
      throw new Error('this save belongs to an arrangement that is no longer open');
    }
    // Saving a separate variation never redirects subsequent Save or Export.
    if (variation) return { id, name: label, revision };
    this.projectId = id;
    this.projectName = label;
    this.savedRevision = revision;
    this.say('notice', 'SAVED', `Saved “${label}”.`);
    this.#emit('saved');
    return { id, name: label, revision };
  }

  /** Reopen a saved arrangement: validated restore, then its stems decoded. */
  async open(id) {
    this.generation += 1; // synchronously, before any await: every claim made so far is retired
    const token = this.#beginTransition();
    try {
      return await this.#openNow(id, token);
    } finally {
      this.#endTransition(token);
    }
  }

  /**
   * Start an Open or New. `pendingTransitions` is 1 while the LATEST
   * transition is loading and 0 otherwise (Golden Ear review #4): a superseded
   * Open that is still waiting on its fetch can install nothing, so it must
   * not keep Play refused on the project that replaced it. Returns the
   * transition's own claim, the only token current while it is pending.
   */
  #beginTransition() {
    this.transitions += 1;
    this.pendingTransitions = 1;
    this._sourceAbort.abort();
    this._sourceAbort = new AbortController();
    const token = this.claim([]);
    token.transition = this.transitions;
    return token;
  }

  #endTransition(token) {
    if (token.transition === this.transitions) this.pendingTransitions = 0;
  }

  async #openNow(id, token) {
    const res = await this.deps.fetchImpl(`/api/arrangements/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`opening answered ${res.status}`);
    const envelope = await res.json();
    const restored = EditEngine.deserialize(JSON.stringify(envelope.project)); // throws on invalid
    const refs = [...new Set(Object.values(restored.state.assets).map((a) => a.bufferReference))];
    const usesFull = Object.values(restored.state.assets).some((a) => a.source?.section === 'full');
    const limits = usesFull ? DECODE_LIMITS.full : DECODE_LIMITS.section;
    if (!this.current(token)) return null; // a newer New or Open took over
    await this.#retireEngine();
    if (!this.current(token)) return null;
    // Release the previous project's decoded audio before decoding this one.
    for (const key of Object.keys(this.buffers)) delete this.buffers[key];
    this.decodedBytes = 0;
    for (const ref of refs) {
      await this.#decode(ref, limits, undefined, token);
      if (!this.current(token)) return null;
    }
    this.edit.onStateChange = null;
    this.edit = restored;
    this.tempoEntered = true;
    this.#watch(restored);
    this.bankRevision.A += 1; // a claim taken while this Open was loading owns nothing now
    this.bankRevision.B += 1;
    this.#bumpLanes();
    this.projectId = envelope.id;
    this.projectName = envelope.name;
    this.savedRevision = this.edit.revision;
    this.cueBeat = restored.state.transport.playheadBeat;
    this.cueFrame = beatsToFrames(this.cueBeat, this.bpm);
    this.say('notice', 'OPENED', `Opened “${envelope.name}” (${restored.state.clips.length} clips). Undo history starts fresh after opening.`);
    this.#emit('opened');
    return envelope;
  }

  /** Start a new, empty arrangement (the current one is left as saved). */
  async newProject() {
    this.generation += 1; // synchronously, before any await
    const token = this.#beginTransition();
    try {
      await this.#newNow(token);
    } finally {
      this.#endTransition(token);
    }
  }

  async #newNow(token) {
    await this.#retireEngine();
    if (!this.current(token)) return;
    this.edit.onStateChange = null;
    this.edit = new EditEngine();
    this.tempoEntered = false;
    this.#watch(this.edit);
    this.bankRevision.A += 1;
    this.bankRevision.B += 1;
    this.#bumpLanes();
    this.projectId = null;
    this.projectName = 'Untitled arrangement';
    this.savedRevision = null;
    this.cueFrame = 0;
    this.cueBeat = 0;
    this.#emit('opened');
  }

  // ---------------------------------------------------------------- export

  /**
   * Export: SAVE first, then render that saved state through the accepted
   * offline bounce (shared plan, Signalsmith, limiter) and encode 24-bit WAV.
   * Nothing is uploaded or written over any source; the caller offers the
   * file to the musician as a download.
   */
  async exportMix() {
    if (!this.edit.state.clips.length) throw new Error('there is nothing on the lanes to export');
    if (this.edit.state.clips.length > EXPORT_CLIP_LIMIT) {
      throw new Error(`the offline bounce renders at most ${EXPORT_CLIP_LIMIT} clips at once; this arrangement has ${this.edit.state.clips.length}`);
    }
    // One state for both: save() serialises the project synchronously before
    // its first await, so this snapshot is exactly what is saved. An edit made
    // while the save is in flight is not bounced into a file named for it.
    const state = this.edit.snapshot();
    const saved = await this.save();
    const { wav, report } = await this.#bounce(state, this.buffers);
    Object.assign(report, { arrangementId: saved.id, name: saved.name, revision: saved.revision });
    this.lastExport = report;
    this.say('notice', 'EXPORTED', `Exported “${saved.name}”: ${report.durationSec.toFixed(2)} s, ${report.channels} channels, ${SAMPLE_RATE} Hz, 24-bit, peak ${report.peakDbfs.toFixed(2)} dBFS.`);
    this.#emit('exported');
    return { wav, report, fileName: `${slug(saved.name)}.wav` };
  }

  // A candidate is detached before the first await. No Save, transport or history mutation.
  async renderAudition(project = this.edit.snapshot(), buffers = this.buffers) {
    const state = EditEngine.deserialize(JSON.stringify(project)).snapshot();
    if (!state.clips.length || state.clips.length > EXPORT_CLIP_LIMIT) {
      throw new Error(`An audition needs 1 to ${EXPORT_CLIP_LIMIT} clips.`);
    }
    const sources = { ...buffers };
    for (const clip of state.clips) {
      if (!sources[state.assets[clip.assetId].bufferReference]) throw new Error('Missing audition audio.');
    }
    const { wav, report } = await this.#bounce(state, sources);
    if (report.nonFiniteSamples) throw new Error('Invalid samples in audition.');
    return { project: state, wav, report };
  }

  // A future Producer or MCP caller can supply a different base and ordinary edit
  // commands. Keep any extra decoded sources private until the render completes.
  async createAudition(name, { project = this.edit.snapshot(), commands = [], alive: current = () => true } = {}) {
    const scratch = EditEngine.deserialize(JSON.stringify(project));
    if (commands.length) scratch.batch(commands);
    const state = scratch.snapshot();
    if (!state.clips.length || state.clips.length > EXPORT_CLIP_LIMIT) {
      throw new Error(`An audition needs 1 to ${EXPORT_CLIP_LIMIT} clips.`);
    }
    const generation = this.generation;
    const alive = () => current() && !this._disposed && generation === this.generation && !this.pendingTransitions;
    if (!alive()) throw new Error('Wait for the arrangement to finish opening.');
    const sources = { ...this.buffers };
    if (state.clips.some(c => !sources[state.assets[c.assetId].bufferReference])) {
      const { staged } = await this.prepareSnapshot(state, alive);
      for (const [url, record] of staged) sources[url] = record;
    }
    const draft = await this.renderAudition(state, sources);
    if (!alive()) throw new Error('The project changed during the audition.');
    const form = new FormData();
    form.append('name', name || 'Untitled audition');
    form.append('project', JSON.stringify(draft.project));
    form.append('audio', new Blob([draft.wav], { type: 'audio/wav' }), 'audition.wav');
    const response = await this.deps.fetchImpl('/api/auditions', { method: 'POST', body: form });
    if (!response.ok) throw new Error((await response.json()).error?.message || 'Could not store audition.');
    return response.json();
  }

  async #bounce(state, buffers) {
    const tailFrames = Math.round(EXPORT_TAIL_SEC * SAMPLE_RATE);
    const plan = compileRenderPlan(state, { tailFrames });
    const { audioBuffer, limiterStats } = await this.deps.renderOffline(plan, buffers, {
      ...this.deps.modules,
      StretchFactory: this.deps.StretchFactory,
    });
    const channels = [audioBuffer.getChannelData(0), audioBuffer.getChannelData(1)];
    let peak = 0;
    let nonFinite = 0;
    for (const ch of channels) {
      for (let i = 0; i < ch.length; i += 1) {
        const v = ch[i];
        if (!Number.isFinite(v)) nonFinite += 1;
        else if (Math.abs(v) > peak) peak = Math.abs(v);
      }
    }
    const wav = encodeWav24(channels, SAMPLE_RATE);
    const report = {
      sampleRate: SAMPLE_RATE,
      channels: channels.length,
      frames: channels[0].length,
      durationSec: channels[0].length / SAMPLE_RATE,
      arrangementEndSec: plan.output.arrangementEndFrame / SAMPLE_RATE,
      tailSec: EXPORT_TAIL_SEC,
      peakDbfs: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
      ceilingDbfs: LIMITER_CEILING_DB,
      nonFiniteSamples: nonFinite + limiterStats.reduce((n, s) => n + (s.nonFiniteCount || 0), 0),
      clips: plan.clips.length,
      bytes: wav.byteLength,
    };
    return { wav, report };
  }

  /**
   * Add to Library: SAVE first, then render that saved state five times
   * through the export bounce (the full mix, and one render per stem role,
   * each keeping only the clips cut from that role's stems), stage the five
   * WAVs and ask the server to store them as a Library track with an
   * imported stem set. Nothing is separated and no model is called. A clip
   * whose source role is not vocals, drums or bass goes to other
   * (percussion to drums). Each render has its own limiter, so the four
   * stems summed can differ slightly from the mix at its loudest moments.
   */
  async addToLibrary() {
    if (!this.edit.state.clips.length) throw new Error('there is nothing on the lanes to add');
    if (this.edit.state.clips.length > EXPORT_CLIP_LIMIT) {
      throw new Error(`the offline bounce renders at most ${EXPORT_CLIP_LIMIT} clips at once; this arrangement has ${this.edit.state.clips.length}`);
    }
    const state = this.edit.snapshot();
    const saved = await this.save();
    const tailFrames = Math.round(EXPORT_TAIL_SEC * SAMPLE_RATE);
    const plan = compileRenderPlan(state, { tailFrames });
    const roles = new Map(plan.clips.map((c) => [c.clipId, libraryRoleOf(state.assets[c.assetId])]));
    const render = async (role) => {
      const { audioBuffer } = await this.deps.renderOffline(plan, this.buffers, {
        ...this.deps.modules,
        StretchFactory: this.deps.StretchFactory,
        clipFilter: role ? (clip) => roles.get(clip.clipId) === role : null,
      });
      return encodeWav24([audioBuffer.getChannelData(0), audioBuffer.getChannelData(1)], SAMPLE_RATE);
    };
    const base = slug(saved.name);
    const stage = async (wav, fileName) => {
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), fileName);
      const res = await this.deps.fetchImpl('/api/stems/stage', { method: 'POST', body: form });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error?.message || `staging answered ${res.status}`);
      return body.staging_key;
    };
    const staged = [];
    try {
      const mixKey = await stage(await render(null), `${base}.wav`);
      staged.push(mixKey);
      const stems = [];
      for (const role of LIBRARY_ROLES) {
        const key = await stage(await render(role), `${base}-${role}.wav`);
        staged.push(key);
        stems.push({ role, staging_key: key, original_name: `${base}-${role}.wav` });
      }
      const res = await this.deps.fetchImpl(`/api/arrangements/${encodeURIComponent(saved.id)}/library`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mix_staging_key: mixKey, stems }),
      });
      const body = await res.json().catch(() => null);
      staged.length = 0; // the server owns (and cleans) every key it was given
      if (!res.ok) throw new Error(body?.error?.message || `adding to the Library answered ${res.status}`);
      const counts = LIBRARY_ROLES.map((r) => `${[...roles.values()].filter((x) => x === r).length} ${r}`).join(', ');
      this.say('notice', 'ADDED_TO_LIBRARY', body.existing
        ? `“${saved.name}” is already in the Library as this exact render; nothing new was added.`
        : `Added “${saved.name}” to the Library with four stems (clips: ${counts}). It is in Library, the Crate and Bring in stems; nothing was separated.`);
      return { trackId: body.track?.id, existing: !!body.existing, name: saved.name };
    } finally {
      if (staged.length) {
        await this.deps.fetchImpl('/api/stems/stage/discard', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ staging_keys: staged }),
        }).catch(() => {});
      }
    }
  }

  /**
   * OPERATION FIRST HEARING: bounce a CANDIDATE ProjectState (never this
   * session's own state object, and nothing is written to it) through the
   * export path — the same compileRenderPlan, renderOffline, Signalsmith and
   * limiter. Render from frame zero through endBeat to preserve effect
   * history, then copy only the requested span for late starts. The prefix
   * plus limiter lookahead must fit maxRenderSeconds. Filter tracks after
   * compiling the complete mix so global solo remains effective.
   */
  async renderExcerpt(state, {
    startBeat = 0, endBeat, tracks = null, staged = null, maxRenderSeconds = null,
  } = {}) {
    if (state === this.edit.state) throw new Error('render a candidate copy, not the live project');
    if (!state.clips.length) throw new Error('there is nothing on the lanes to measure');
    if (state.clips.length > EXPORT_CLIP_LIMIT) {
      throw new Error(`the offline bounce renders at most ${EXPORT_CLIP_LIMIT} clips at once; this candidate has ${state.clips.length}`);
    }
    if (!Number.isFinite(startBeat) || startBeat < 0) throw new RangeError('startBeat must be a non-negative number');
    if (!Number.isFinite(endBeat) || endBeat <= startBeat) throw new RangeError('endBeat must be later than startBeat');
    const plan = compileRenderPlan(state);
    const bpm = state.transport.masterBpm;
    const startFrame = Math.round(beatsToSeconds(startBeat, bpm) * plan.sampleRate);
    const endFrame = Math.max(startFrame + 1, Math.round(beatsToSeconds(endBeat, bpm) * plan.sampleRate));
    if (maxRenderSeconds !== null) {
      const maxFrames = Math.floor(maxRenderSeconds * Math.min(SAMPLE_RATE, plan.sampleRate));
      if (endFrame + limiterLookaheadFrames(plan) > maxFrames) {
        throw new Error(`rendering from the arrangement start through this excerpt would exceed the ${maxRenderSeconds}-second render limit`);
      }
    }
    plan.output = { ...plan.output, totalFrames: endFrame };
    const keep = tracks ? new Set(tracks) : null;
    // `staged` (a Map url -> record, from loadSource with `stage`) lets a
    // composition be measured BEFORE its PCM is published or charged.
    const buffers = staged && staged.size ? { ...this.buffers, ...Object.fromEntries(staged) } : this.buffers;
    const { audioBuffer, wallMs } = await this.deps.renderOffline(plan, buffers, {
      ...this.deps.modules,
      StretchFactory: this.deps.StretchFactory,
      clipFilter: keep ? (clip) => keep.has(clip.trackIndex) : null,
    });
    const channel = index => {
      const pcm = audioBuffer.getChannelData(index);
      return startFrame ? pcm.slice(startFrame, endFrame) : pcm;
    };
    return { l: channel(0), r: channel(1), sampleRate: plan.sampleRate, startFrame, endFrame, wallMs };
  }

  async dispose() {
    this.generation += 1;
    this._disposed = true;
    await this.closeAudio().catch(() => {});
  }
}
