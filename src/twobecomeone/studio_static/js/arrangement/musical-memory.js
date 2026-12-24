import { libraryRoleOf } from './daw-session.js';
import { MIN_CLIP_GAIN_DB, MAX_CLIP_GAIN_DB } from './project-state.js';

export function memoryCommands(project, levels) {
  const commands = [];
  for (const clip of project.clips) {
    const role = libraryRoleOf(project.assets[clip.assetId]);
    const delta = levels[role];
    if (clip.muted || ![-1, 1].includes(delta)) continue;
    const gainDb = Math.max(MIN_CLIP_GAIN_DB, Math.min(MAX_CLIP_GAIN_DB, clip.clipGainDb + delta));
    if (gainDb !== clip.clipGainDb) commands.push({ name: 'setClipGain', args: { clipId: clip.id, gainDb } });
  }
  return commands;
}
