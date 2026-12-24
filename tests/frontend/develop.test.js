import { checkDevelopmentTiming, development, readMoment, variationCommands } from '../../src/twobecomeone/studio_static/js/arrangement/develop.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted, wait } from './helpers/abracadabra.js';
import { setupDom, teardownDom } from './helpers/dom.js';

test('Inspect and Develop use local score timing and save a separate vocal cut', async () => {
  const dom = setupDom();
  try {
    const m = await mounted({});
    for (const [id, trackIndex, startBeat] of [['out',0,152],['in',4,159.35],['other',0,8]]) {
      const stem = trackIndex ? 'lead' : 'second';
      const result = m.s.apply({name:'loadStemToTrack', args:{trackIndex, startBeat, durationBeats:id === 'other' ? 9 : 8,
        audioFile:{name:stem, bufferReference:'/api/stems/'+stem+'/audio?name=vocals',durationSec:30,
          source:{role:'vocals', title:stem, stemSetId:stem}},newClipId:id}});
      assert.ok(result.ok);
    }
    const original = m.s.edit.serialize();
    const moment = readMoment(m.s.state, { bar:40, beat:4, tick:480 }, {});
    const recipe = development(m.s.state, moment);
    assert.equal(recipe.plan.slots[0].drums, 0);
    const slot = recipe.plan.slots[0];
    assert.deepEqual(slot.density, {early:0, late:0});
    assert.deepEqual(slot.choices[0].density, {early:null, late:null});
    const withPeaks = readMoment(m.s.state, {bar:40, beat:4, tick:480}, {
      peaksFor: () => ({bins:30, peaks:Array.from({length:30}, () => [-0.8, 0.8])}),
    });
    assert.deepEqual(development(m.s.state, withPeaks).plan.slots[0].choices[0].density,
      {early:9, late:9});
    const fill = {slot:0, choice:0, db:-4, delay:0.5};
    const commands = variationCommands(m.s.edit, recipe, [fill]);
    const copy = m.s.edit.scratch();
    copy.run({name:'batch', args:{commands}});
    assert.equal(copy.state.clips.find(c => c.id.startsWith('return-')).timelineStartBeat, 8.5);
    assert.throws(() => variationCommands(m.s.edit, recipe, [{...fill, delay:0.25}]));
    assert.match(await m.tell('Inspect 40 · 4 · 480'), /lead vocals/);
    assert.match(await m.tell('Develop 40 · 4 · 480'), /Keep “lead”/);
    const auditions = [];
    m.s.createAudition = async (name, options) => {
      const engine = m.s.edit.scratch();
      engine.batch(options.commands);
      auditions.push(engine.snapshot());
    };
    m.btn('Audition variation').click();
    await wait(20);
    assert.equal(auditions.length, 1);
    assert.equal(original, m.s.edit.serialize());
    assert.ok(!m.calls.some(c => c.method === 'PUT'));
    m.btn('Save separate version').click();
    await wait(20);
    const saved = m.calls.find(c => c.method === 'PUT' && c.url.startsWith('/api/arrangements/'));
    assert.deepEqual(saved.body.project.clips, auditions[0].clips);
    assert.equal(saved.body.project.clips.length, 2);
    assert.equal(Object.keys(saved.body.project.assets).length, 1);
    assert.equal(original, m.s.edit.serialize());
    assert.equal(m.agent().length, 0);
    await m.tell('Develop 40.4.480');
    m.s.apply({ name: 'setMasterBpm', args: {masterBpm: 125} });
    for (const action of m.lines().at(-1).querySelectorAll('button')) action.click();
    assert.equal(auditions.length, 1);
    assert.match(m.lastLine(), /expired/);
    m.api.dispose();
  } finally { teardownDom(dom); }
});

test('solo recuts keep the marker, use a word gap and never stack a second octave shift', async () => {
  const dom = setupDom();
  try {
    const m = await mounted({});
    for (const [id, startBeat] of [['anchor', 0], ['answer', 12], ['echo', 24]]) {
      assert.ok(m.s.apply({name:'loadStemToTrack', args:{trackIndex:0, startBeat, durationBeats:8,
        audioFile:{name:'lead', bufferReference:'/api/stems/lead/audio?name=vocals',durationSec:30,
          source:{role:'vocals', title:'lead', stemSetId:'lead'}},newClipId:id}}).ok);
    }
    m.s.apply({name:'setClipPitch', args:{clipId:'echo', semitones:-12, preserveFormants:false}});
    const original = m.s.edit.serialize();
    const moment = readMoment(m.s.state, {bar:1, beat:1, tick:0}, {});
    moment.lanes.get(0).words.push(
      {clipId:'answer', startBeat:12, endBeat:14.5, w:'private'},
      {clipId:'answer', startBeat:15.5, endBeat:19},
    );
    const recipe = development(m.s.state, moment);
    assert.equal(recipe.plan.solo, true);
    assert.equal(JSON.stringify(recipe.plan).includes('private'), false);
    assert.equal(recipe.slots.length, 2);
    assert.equal(recipe.slots[1].choices.length, 2);
    assert.throws(() => variationCommands(m.s.edit, recipe, []));
    const commands = variationCommands(m.s.edit, recipe, [{slot:0, choice:3, delay:0.5, db:-4}]);
    const copy = m.s.edit.scratch();
    copy.run({name:'batch', args:{commands}});
    assert.equal(copy.state.clips.length, 3);
    const answer = copy.state.clips.find(c => c.id === 'answer');
    assert.equal(answer.durationBeats, 5);
    assert.equal(answer.pitchSemitones, -12);
    assert.equal(answer.timelineStartBeat, 12.5);
    assert.ok(Math.abs(answer.sourceOffsetSec - 180 / m.s.state.transport.masterBpm) < 1e-5);
    assert.deepEqual(copy.state.clips.filter(c => c.id !== 'answer'), m.s.state.clips.filter(c => c.id !== 'answer'));
    assert.equal(original, m.s.edit.serialize());
    assert.match(await m.tell('Develop 1.1.0'), /Recut 2 vocal responses/);
    m.api.dispose();
  } finally { teardownDom(dom); }
});

test('first ordinary chat after Open waits for saved timings and keeps timing-only privacy', async () => {
  const dom = setupDom();
  let m;
  try {
    let finish;
    const loading = new Promise(resolve => { finish = resolve; });
    m = await mounted({fetchHook: url => url.endsWith('/cold-chat/lyrics') ? loading : null});
    assert.ok(m.s.apply({name:'loadStemToTrack', args:{trackIndex:0, startBeat:0, durationBeats:8,
      audioFile:{name:'lead', bufferReference:'/api/stems/cold-chat/audio?name=vocals',durationSec:30,
        source:{role:'vocals', title:'lead', stemSetId:'cold-chat'}},newClipId:'cold'}}).ok);
    const turn = m.tell('Find a matching bass for my lead');
    await wait();
    assert.equal(m.agent().length, 0);
    finish({ok:true, json:async () => ({words:[{start:0.2, end:1, w:'confidential', p:1}]})});
    await turn;
    assert.equal(m.agent().length, 1);
    const body = m.agent()[0].body;
    assert.equal(body.score.phrases.length, 1);
    assert.ok(!JSON.stringify(body).includes('confidential'));
  } finally { m?.api.dispose(); teardownDom(dom); }
});

test('tempo checks use effective rates, audible overlaps and the final vocal placement', () => {
  const state = {
    tracks: [{}, {}], transport: { masterBpm: 120 },
    assets: { a: { nativeBpm: 120, source: { role: 'drums' } },
      b: { nativeBpm: 90, source: { role: 'bass' } } },
    clips: ['a', 'b'].map((assetId, trackIndex) => ({ assetId, trackIndex,
      timelineStartBeat: 0, durationBeats: 16, stretchMode: 'manual', customStretchRatio: 1 })),
  };
  const part = state.clips[1];
  part.timelineStartBeat = 16;
  checkDevelopmentTiming(state);
  part.timelineStartBeat = 15.5;
  checkDevelopmentTiming(state);
  part.timelineStartBeat = 15;
  assert.throws(() => checkDevelopmentTiming(state), /0.25 beats/);
  part.timelineStartBeat = 0.5;
  part.customStretchRatio = 120 / 90;
  checkDevelopmentTiming(state);
  part.stretchMode = 'beat_sync';
  checkDevelopmentTiming(state);
  part.stretchMode = 'manual';
  part.customStretchRatio = 1;
  state.tracks[1].mute = true;
  checkDevelopmentTiming(state);
  state.tracks[1].mute = false;
  state.assets.b.source.role = 'vocals';
  checkDevelopmentTiming(state);
  assert.throws(() => checkDevelopmentTiming(state, true), /drift/);
  state.assets.b.nativeBpm = null;
  assert.throws(() => checkDevelopmentTiming(state, true), /tempo information/);
});
