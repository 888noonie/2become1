import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLE_LABELS,
  STEM_ROLES,
  normalizeStem,
  roleLabel,
  stemAudioPath,
  stemsFromVariants,
} from '../../src/twobecomeone/studio_static/js/stem-sleeve.js';
import { normalizeCrateItem } from '../../src/twobecomeone/studio_static/js/record-crate.js';

const percussion = {
  name: 'percussion',
  stem_set_id: 'set-perc',
  method: 'imported',
  model_name: 'sha256:abc',
  device: 'user',
  audio_url: stemAudioPath('set-perc', 'percussion'),
};

test('percussion is a validated stem role with a written label', () => {
  assert.ok(STEM_ROLES.includes('percussion'));
  assert.equal(ROLE_LABELS.percussion, 'Percussion');
  assert.equal(roleLabel('percussion'), 'Percussion');
});

test('a percussion stem keeps its explicit role and stable identity', () => {
  const stem = normalizeStem(percussion, { trackId: 'track-1', trackName: 'kit', available: true });
  assert.equal(stem.role, 'percussion');
  assert.equal(stem.key, 'set-perc:percussion');
  assert.equal(stem.audioUrl, stemAudioPath('set-perc', 'percussion'));
  assert.equal(stem.available, true);
});

test('a drums file is never relabelled percussion by the sleeve', () => {
  const drums = normalizeStem({ ...percussion, name: 'drums' }, {});
  assert.equal(drums.role, 'drums');
  assert.notEqual(drums.role, 'percussion');
});

test('a percussion-only set is listed but a quad still needs four roles', () => {
  const listed = stemsFromVariants({
    variants: [
      { name: 'full', audio_url: '/api/tracks/t1/audio' },
      percussion,
    ],
  }, { trackId: 'track-1', trackName: 'kit' });
  assert.deepEqual(listed.map((s) => s.role), ['percussion']);

  const item = normalizeCrateItem({
    track_id: 'track-1',
    name: 'kit',
    stems: { status: 'partial', roles: ['percussion'], quad: false },
  });
  assert.equal(item.stems.readiness, 'partial');
  assert.deepEqual(item.stems.roles, ['percussion']);
});
