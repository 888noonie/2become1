import { EditEngine } from './edit-api.js';
import { trackAudible } from './render-plan.js';

// A creative comparison has no automatic winner. Both scratches start from
// the same snapshot, and the only command offered later is the one rendered.
export async function interpretations(session, region, valid) {
  const { edit, transitions } = session;
  const revision = edit.revision;
  function checkCurrent() {
    if (!valid() || session.pendingTransitions || session.transitions !== transitions
        || edit !== session.edit || edit.revision !== revision) {
      throw new Error('The arrangement or selection changed. Ask for a fresh pair.');
    }
  }
  checkCurrent();
  const state = edit.snapshot();
  const { startBeat, endBeat, trackIndices } = region ?? {};
  if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || startBeat >= endBeat) {
    throw new Error('Select a passage on the Arrangement ruler first.');
  }
  if (!state.tracks.every((_, i) => trackIndices?.includes(i))) {
    throw new Error('Choose all lanes under “Range on” for a full mix.');
  }
  if (endBeat - startBeat > state.transport.masterBpm / 2) {
    throw new Error('Select a passage of up to 30 seconds.');
  }

  // Names are editable, and a vocal may be placed on any lane.
  const solo = state.tracks.some(t => t.solo);
  const active = state.clips.filter(c => trackAudible(state.tracks[c.trackIndex], solo));
  const role = c => state.assets[c.assetId]?.source?.role;
  if (!active.some(c => role(c) === 'vocals' && c.timelineStartBeat < endBeat
      && c.timelineStartBeat + c.durationBeats > startBeat)) {
    throw new Error('Include a vocal clip on an audible lane in the selection.');
  }
  const drums = active.filter(c => role(c) === 'drums' && Math.abs(c.timelineStartBeat - startBeat) < 1e-6)
    .sort((a,b) => a.trackIndex - b.trackIndex);
  if (!drums.length) throw new Error('Choose a passage with a drums clip starting at its first beat on an audible lane.');
  const drum = drums[0];
  if (drums[1]?.trackIndex === drum.trackIndex) throw new Error('Choose a single drum entrance on that lane.');
  const bar = state.transport.timeSignature[0];
  const lane = drum.trackIndex + 1;
  const versions = [
    { style: 'spacious', fade: bar, label: `Spacious · Lane ${lane} drums build over one bar (${bar} beats) to leave room for the vocal.` },
    { style: 'driving', fade: 0.25, label: `Driving · Lane ${lane} drums rise in a quarter beat for a sharper attack.` },
  ];
  const candidates = versions.map(({ style, fade, label }) => {
    if (Math.abs(drum.fadeInBeats - fade) < 1e-6) {
      throw new Error(`Lane ${lane} already has the ${style} fade, so that version would be unchanged.`);
    }
    if (fade + drum.fadeOutBeats > drum.durationBeats) {
      throw new Error(`The drum clip is too short for a ${style} fade with its current fade-out.`);
    }
    const command = { name: 'setClipFades', args: { clipId: drum.id, fadeInBeats: fade, fadeOutBeats: drum.fadeOutBeats } };
    const scratch = new EditEngine({ project: state });
    scratch.run(command);
    return { style, label, commands: [command], project: scratch.snapshot() };
  });

  const takes = [];
  for (const { project, ...version } of candidates) {
    checkCurrent();
    const { l, r, sampleRate } = await session.renderExcerpt(project, { startBeat, endBeat, maxRenderSeconds: 90 });
    checkCurrent();
    if (!l.some(Math.abs) && !r.some(Math.abs)) throw new Error(`The ${version.style} render is silent.`);
    takes.push({ ...version, l, r, sampleRate });
  }
  // Eclipse also checks for identical 24-bit WAVs after quantisation.
  if (['l', 'r'].every(ch => takes[0][ch].every((v,i) => v === takes[1][ch][i]))) {
    throw new Error('The versions rendered identically. Choose a different drum entrance.');
  }
  return takes;
}
