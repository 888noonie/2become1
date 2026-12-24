import test from 'node:test';
import assert from 'node:assert/strict';
import { fadeAlternative } from '../../src/twobecomeone/studio_static/js/components/transition-review.js';

test('a revision changes one fade, respects its opposite and leaves A untouched', () => {
  const clip = { id: 'keys', durationBeats: 2, fadeInBeats: 1, fadeOutBeats: .75 };
  const project = { transport: { masterBpm: 120 }, clips: [clip] };
  const row = { clipId: 'keys', edge: 'in' };
  const longer = fadeAlternative(project, row, true);
  assert.deepEqual(longer.command, { name: 'setClipFades',
    args: { clipId: 'keys', fadeInBeats: 1.25, fadeOutBeats: .75 } });
  const shorter = fadeAlternative(project, { ...row, edge: 'out' }, false);
  assert.equal(shorter.command.args.fadeOutBeats, .375);
  assert.equal(clip.fadeInBeats, 1);
  assert.equal(clip.fadeOutBeats, .75);
  clip.durationBeats = 1.75;
  assert.equal(fadeAlternative(project, row, true), null);
});

import { setupDom, teardownDom } from './helpers/dom.js';
import { transitionReview } from '../../src/twobecomeone/studio_static/js/components/transition-review.js';

test('review renders B against the stored A and cues each preview three seconds early', async () => {
  const dom = setupDom();
  try {
    const project = { transport: { masterBpm: 120 },
      clips: [{ id: 'keys', durationBeats: 8, fadeInBeats: .2, fadeOutBeats: .1 }] };
    const row = { clipId: 'keys', lane: 'Piano', edge: 'in', at: 75.48, flags: ['Level step'],
      before: -36.5, after: -28.6, jump: 7.9, lowBefore: -40, lowAfter: -30, overlaps: ['Guitar'] };
    const previews = [];
    const stored = [];
    let args;
    const review = transitionReview({
      request: async path => path === '/a' ? { name: 'Original', project }
        : { items: [path === '/a/transitions' ? row : { ...row, jump: 3, after: -33.5 }] },
      session: { async createAudition(name, options) { args = options; return { id: 'b', name }; } },
      play: (id, title, sec) => previews.push([id, sec]), busy: () => {}, added: d => stored.push(d.id),
    });
    const button = name => [...review.root.querySelectorAll('button')].find(b => b.textContent === name);
    await review.show('a');
    assert.equal(previews.length, 0);
    button('Hear A').click();
    await button('Render B').onclick();
    assert.equal(args.project, project);
    assert.equal(args.commands[0].args.fadeInBeats, 1.2);
    assert.deepEqual(stored, ['b']);
    assert.match(review.root.textContent, /7.9 dB → B 3 dB/);
    button('Hear B').click();
    assert.deepEqual(previews, [['a', 72.48], ['b', 72.48]]);
  } finally { teardownDom(dom); }
});
