// js/living-score/score-model.js — the Living Score canvas's one reading of score-matrix.
//
// Pure (no DOM). It calls buildScore once per refresh and reshapes the lanes
// into columns. It never computes timing, levels or peaks of its own: every
// byte of silhouette, every word and every onset is the matrix's. The one
// extra call is for a lane that is not heard: the matrix keeps those cells '.'
// (a muted lane is "not heard", not "empty"), so to dim what is WRITTEN there
// the same buildScore is asked once more about an unmuted view of the project.
// That view is a shallow copy; the real ProjectState is never touched.

import { buildScore as realBuildScore, LABEL } from '../arrangement/score-matrix.js';
import { roleToken } from '../stem-roles.js';

export const MAX_BARS = 512;
export const QUARTERS_PER_BEAT = 4;

export const bankOf = (laneIndex) => (laneIndex < 4 ? 'A' : 'B');

const fnv = (hash, byte) => Math.imul(hash ^ byte, 16777619) >>> 0;
function hashBytes(hash, bytes) {
  let h = hash;
  for (let i = 0; i < bytes.length; i += 1) h = fnv(h, bytes[i]);
  return h;
}

/** Quarter-cell ranges [from, to) that clips cover, so a hatch is only drawn where a clip is. */
function spansOf(clips) {
  return clips.map((c) => [Math.floor(c.startBeat * QUARTERS_PER_BEAT + 1e-6), Math.ceil(c.endBeat * QUARTERS_PER_BEAT - 1e-6)]);
}

function laneNote(notes, lane, code) {
  return notes.find((n) => n.lane === lane && n.code === code) ?? null;
}

function column({ id, lane, bank, assetOf, labelFor, cellsLane, notes, bpb, mode, refs = [], peaksFor }) {
  const role = lane.role ?? null;
  const tok = roleToken(role ?? 'unknown');
  const asset = assetOf(lane);
  const stemSetId = lane.source?.stemSetId ?? null;
  const title = lane.source?.title ?? null;
  const name = (labelFor?.(stemSetId, asset)) || title || tok.label;
  const muted = mode === 'arrangement' && lane.track?.audible === false && lane.clips.length > 0;
  const words = mode === 'arrangement' ? lane.words : [];
  const byBar = new Map();
  for (const w of words) {
    const bar = Math.floor(w.startBeat / bpb);
    if (!byBar.has(bar)) byBar.set(bar, []);
    byBar.get(bar).push(w);
  }
  const onsetsByBar = new Map();
  for (const o of lane.onsets ?? []) {
    const bar = Math.floor(o.beat / bpb);
    if (!onsetsByBar.has(bar)) onsetsByBar.set(bar, []);
    onsetsByBar.get(bar).push((o.beat - bar * bpb) / bpb);
  }
  const noPeaks = Boolean(laneNote(notes, lane.index, 'NO_PEAKS'));
  const noTranscript = laneNote(notes, lane.index, 'NO_TRANSCRIPT');
  const gridNote = laneNote(notes, lane.index, 'GRID_SECONDS');
  return {
    id,
    lane: lane.index,
    bank,
    role,
    roleToken: tok.token,
    roleLabel: tok.label,
    name,
    title,
    stemSetId,
    muted,
    muteText: lane.track?.mute === true ? 'muted' : 'not heard (another lane is soloed)',
    noPeaks,
    // References whose decoded peaks were not there at this reading; a later answer means re-read.
    missingRefs: refs.filter((r) => !(typeof peaksFor === 'function' && peaksFor(r))),
    vocal: role === 'vocals' || words.length > 0,
    drums: role === 'drums' || role === 'percussion',
    level: cellsLane.cells.level,
    density: cellsLane.cells.density,
    spans: mode === 'source' ? [[0, cellsLane.cells.level.length]] : spansOf(lane.clips),
    words,
    byBar,
    onsetsByBar,
    hasOnsets: Boolean(lane.onsets && lane.onsets.length),
    notes: [
      noTranscript ? noTranscript.text.split(';')[0] : null,
      gridNote ? 'no measured tempo: each row is a fixed span of the file' : null,
    ].filter(Boolean),
  };
}

/**
 * @param {object} state ProjectState (read-only)
 * @param {object} o
 *   basis      'arrangement' | 'source'
 *   peaksFor   (bufferReference) -> peaks | null   (the Studio's own cache)
 *   wordsFor   (stemSetId) -> words[]
 *   labelFor   (stemSetId, asset) -> string | null
 *   build      buildScore (injectable for tests)
 */
export function buildColumns(state, { basis = 'arrangement', peaksFor, wordsFor, labelFor, build = realBuildScore } = {}) {
  const bpb = state.transport?.timeSignature?.[0] || 4;
  const cellsPerBar = bpb * QUARTERS_PER_BEAT;
  const common = { peaksFor, wordsFor };
  const assetOfLane = (lane) => {
    const clip = [...(state.clips ?? [])].filter((c) => c.trackIndex === lane.index).sort((a, b) => a.timelineStartBeat - b.timelineStartBeat)[0];
    return clip ? state.assets?.[clip.assetId] ?? null : null;
  };

  const refsOfLane = (index) => [...new Set((state.clips ?? []).filter((c) => c.trackIndex === index)
    .map((c) => state.assets?.[c.assetId]?.bufferReference).filter(Boolean))];
  let cols = [];
  let notes = [];
  let label = LABEL;
  let gridKind = 'project-bars';
  let cellCount = 0;

  if (basis === 'source') {
    const indices = [...new Set((state.clips ?? []).map((c) => c.trackIndex))].sort((x, y) => x - y);
    for (const index of indices) {
      const asset = assetOfLane({ index });
      if (!asset || !(asset.durationSec > 0)) continue;
      const lane = { index, role: asset.source?.role ?? null };
      const m = build(state, {
        ...common,
        mode: 'source',
        resolution: 'quarter',
        source: {
          bufferReference: asset.bufferReference,
          assetId: asset.id,
          stemSetId: asset.source?.stemSetId ?? null,
          trackId: asset.source?.trackId ?? null,
          role: asset.source?.role ?? lane.role ?? null,
          title: asset.source?.title ?? null,
          durationSec: asset.durationSec,
          nativeBpm: asset.nativeBpm ?? null,
        },
      });
      const src = m.lanes[0];
      const laneLike = { ...src, index: lane.index, role: src.role ?? lane.role ?? null, track: null, clips: [], words: [], onsets: null };
      cols.push(column({ id: `L${lane.index}`, lane: laneLike, bank: bankOf(lane.index), assetOf: () => asset, labelFor, cellsLane: src, notes: m.notes.map((n) => ({ ...n, lane: lane.index })), bpb, mode: 'source', refs: [asset.bufferReference], peaksFor }));
      notes.push(...m.notes);
      label = m.label;
      gridKind = m.grid;
      cellCount = Math.max(cellCount, src.cells.level.length);
    }
  } else {
    const m = build(state, { ...common, mode: 'arrangement', resolution: 'quarter', onsets: true });
    notes = m.notes;
    label = m.label;
    const unheardLanes = m.lanes.filter((l) => l.clips.length > 0 && l.track?.audible === false).map((l) => l.index);
    let open = null;
    if (unheardLanes.length) {
      const view = { ...state, tracks: state.tracks.map((t) => ({ ...t, mute: false, solo: false })) };
      open = build(view, { ...common, mode: 'arrangement', resolution: 'quarter', onsets: true, lanes: unheardLanes });
      notes = [...notes, ...open.notes.filter((n) => n.code === 'NO_PEAKS' && !notes.some((x) => x.code === n.code && x.lane === n.lane))];
    }
    for (const lane of m.lanes) {
      const cellsLane = open?.lanes.find((l) => l.index === lane.index) ?? lane;
      cols.push(column({ id: `L${lane.index}`, lane, bank: bankOf(lane.index), assetOf: assetOfLane, labelFor, cellsLane, notes, bpb, mode: 'arrangement', refs: refsOfLane(lane.index), peaksFor }));
      cellCount = Math.max(cellCount, lane.cells.level.length);
    }
  }

  const wanted = Math.max(cols.length ? 1 : 0, Math.ceil(cellCount / cellsPerBar - 1e-9));
  const bars = Math.min(MAX_BARS, wanted);
  for (const col of cols) {
    // Duplicate names stay tellable apart.
    if (cols.filter((c) => c.name === col.name && c.bank === col.bank && c.role === col.role).length > 1) col.name = `${col.name} · lane ${col.lane + 1}`;
  }
  let hash = 2166136261;
  for (const c of cols) {
    hash = hashBytes(hash, c.level);
    hash = hashBytes(hash, c.density);
    hash = fnv(hash, c.muted ? 1 : 0);
    hash = fnv(hash, c.noPeaks ? 1 : 0);
    // Where the clips are matters even when every cell is unread (the hatch follows the clip).
    for (const [a, b] of c.spans) { hash = fnv(hash, a & 255); hash = fnv(hash, (a >> 8) & 255); hash = fnv(hash, b & 255); hash = fnv(hash, (b >> 8) & 255); }
    for (const [bar, fr] of c.onsetsByBar) { hash = fnv(hash, bar & 255); hash = fnv(hash, Math.round(fr.reduce((a, b) => a + b, 0) * 1000) & 255); }
  }
  return {
    basis, bpb, cellsPerBar, bars, capped: wanted > MAX_BARS, cols, notes, label, grid: gridKind,
    dataKey: `${hash}`,
  };
}
