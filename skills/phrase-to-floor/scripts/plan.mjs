// Offline. Read a cue sheet from stdin and emit an EditEngine batch for a blank project.
import { readFileSync } from 'node:fs';
import { secondsToBeats } from '../../../src/twobecomeone/studio_static/js/arrangement/time-math.js';
import { EditEngine } from '../../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';

const { bpm, lanes } = JSON.parse(readFileSync(0, 'utf8'));
if (!Number.isFinite(bpm) || bpm <= 0 || !Array.isArray(lanes) || !lanes.length || lanes.length > 8)
  throw Error('Expected positive bpm and 1–8 lanes');
const beats = seconds => secondsToBeats(seconds, bpm);
const commands = [];
const add = (name, args) => commands.push({ name, args });
add('setMasterBpm', { masterBpm: bpm });
let count = 0;
for (const [trackIndex, { asset, cues, db = 0 }] of lanes.entries()) {
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(asset.durationSec))
    throw Error('Each lane needs cues and a known asset duration');
  add('setTrackName', { trackIndex, name: asset.name });
  add('setTrackVolume', { trackIndex, volumeDb: db });
  let previousEnd = 0;
  for (const [index, cue] of cues.entries()) {
    const [target, anchor, start, end, attack, release] = cue;
    const clipId = `phrase-${trackIndex}-${index}`;
    if (cue.length !== 6 || !cue.every(Number.isFinite) || start < 0 || start > anchor ||
        anchor >= end || end > asset.durationSec || Math.min(attack, release) < 0 ||
        attack + release > end - start) throw Error(clipId + ': check source bounds and fades');
    const startBeat = target - beats(anchor - start);
    const durationBeats = beats(end - start);
    if (startBeat < 0 || startBeat < previousEnd - 1e-8)
      throw Error(clipId + ': pickup before zero, unsorted cues or overlap on lane');
    previousEnd = startBeat + durationBeats;
    if (++count > 32) throw Error('Studio bounce allows 32 clips');
    add('loadStemToTrack', { trackIndex, audioFile: asset, startBeat, durationBeats,
      sourceOffsetSec: start, naturalSpeed: true, reuseAsset: true, newClipId: clipId });
    add('setClipFades', { clipId, fadeInBeats: beats(attack), fadeOutBeats: beats(release) });
  }
}
const engine = new EditEngine();
const batches = [];
for (let i = 0; i < commands.length; i += 64) {
  const batch = commands.slice(i, i + 64);
  const proposal = engine.propose({ name: 'batch', args: { commands: batch } });
  if (proposal.status !== 'pending') throw Error(JSON.stringify(proposal.errors));
  engine.run(proposal.command);
  batches.push(batch);
}
console.log(JSON.stringify(batches, null, 2));
