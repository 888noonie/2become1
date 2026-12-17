import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, teardownDom } from './helpers/dom.js';
import {
  createCompass,
  stretchCompass,
} from '../../src/twobecomeone/studio_static/js/components/emotional-compass.js';
import { producerTeam } from '../../src/twobecomeone/studio_static/js/components/producer-team.js';

test('Compass distinguishes opposing intensities, recalls a score marker and shares only on request', () => {
  const dom = setupDom();
  try {
    const compass = createCompass(document);
    const team = producerTeam(() => assert.fail('Unexpected model request'));
    let selection = null;
    compass.bind(() => selection, team);
    const score = document.createElement('div');
    const off = compass.journey(score, null);
    const click = (text) =>
      [...compass.root.querySelectorAll('button')].find((b) => b.textContent === text).click();
    const brief = team.root.querySelector('textarea');
    brief.value = 'Keep the pulse';
    click('Classic');
    click('Apply to selection');
    assert.match(compass.root.textContent, /Select a range/);
    for (const [i, input] of compass.root.querySelectorAll('input').entries()) {
      input.value = i % 2 ? 33 : 66;
      input.dispatchEvent(new window.Event('input'));
    }
    assert.match(compass.root.textContent, /49.5%.*100%/);
    selection = { startBeat: 8, endBeat: 16 };
    click('Apply to selection');
    click('Clear all');
    assert.match(compass.root.textContent, /Open direction/);
    assert.equal(team.start('both').brief, 'Keep the pulse');
    window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    score.querySelector('button').click();
    document.querySelector('.ec-dialog .ec-row button:last-child').click();
    selection = null;
    click('Elastic');
    click('Add to brief');
    assert.match(team.start('both').brief, /Keep the pulse\nBeats 9 to 17 .*Tension 66%.*Energy 33%/);
    brief.value = 'x'.repeat(400);
    click('Add to brief');
    assert.equal(brief.value, 'x'.repeat(400));
    assert.match(compass.root.textContent, /Nothing added/);
    compass.reset();
    assert.equal(score.querySelector('button'), null);
    off();
    compass.dispose();
  } finally {
    teardownDom(dom);
  }
});

test('Elastic pulls rotate symmetrically and keep both extremes bounded', () => {
  const start = Array(8).fill(50);
  for (let axis = 0; axis < 8; axis++) {
    for (const sign of [-1, 1]) {
      const result = stretchCompass(start, axis, sign * 500);
      assert.equal(result[axis], sign > 0 ? 100 : 1);
      assert.equal(result[(axis + 1) % 8], result[(axis + 7) % 8]);
      assert.ok(sign * (result[(axis + 1) % 8] - 50) > 0);
      assert.ok(sign * (result[(axis + 4) % 8] - 50) < 0);
      assert.ok(result.every((v) => v >= 1 && v <= 100));
    }
  }
  assert.deepEqual(start, Array(8).fill(50));
});

test('Elastic retains its base and puck across Classic and reaches every corner by fader', () => {
  const dom = setupDom();
  try {
    const compass = createCompass(document);
    const svg = compass.root.querySelector('svg');
    const key = (key, altKey = false) => svg.onkeydown({ key, altKey, preventDefault() {} });
    const buttons = [...compass.root.querySelectorAll('button')];
    const inputs = [...compass.root.querySelectorAll('input')];
    const read = () => inputs.map((i) => Number(i.value));
    assert.deepEqual(read(), Array(8).fill(12));
    for (let i = 0; i < 20; i++) key('ArrowRight', true);
    const foundation = read();
    assert.ok(foundation[0] > 12);
    for (let i = 0; i < 20; i++) key('ArrowUp');
    assert.equal(read()[6], 100);
    assert.equal(read()[2], 1);
    const steered = read();
    buttons.find((b) => b.textContent === 'Classic').click();
    assert.deepEqual(read(), steered);
    buttons.find((b) => b.textContent === 'Elastic').click();
    assert.deepEqual(read(), steered);
    buttons.find((b) => b.textContent === 'Centre puck').click();
    assert.deepEqual(read(), foundation);
    for (let mask = 0; mask < 256; mask++) {
      const target = inputs.map((_, i) => (mask & (1 << i) ? 100 : 1));
      inputs.forEach((input, i) => {
        if (+input.value === target[i]) return;
        input.value = target[i];
        input.dispatchEvent(new window.Event('input'));
      });
      assert.deepEqual(read(), target);
    }
    compass.dispose();
  } finally {
    teardownDom(dom);
  }
});

test('A mode change carries the edited mix both ways and preserves untouched Classic zeros', () => {
  const dom = setupDom();
  try {
    const compass = createCompass(document);
    const inputs = [...compass.root.querySelectorAll('input')];
    const click = (text) =>
      [...compass.root.querySelectorAll('button')].find((b) => b.textContent === text).click();
    const read = () => inputs.map((input) => Number(input.value));
    const set = (i, value) => {
      inputs[i].value = value;
      inputs[i].dispatchEvent(new window.Event('input'));
    };
    const mix = [20, 25, 72, 57, 61, 62, 47, 34];
    mix.forEach((value, i) => set(i, value));
    click('Classic');
    assert.deepEqual(read(), mix);
    set(0, 0);
    click('Elastic');
    assert.deepEqual(read(), [1, ...mix.slice(1)]);
    click('Classic');
    assert.deepEqual(read(), [0, ...mix.slice(1)]);
    click('Elastic');
    set(1, 85);
    click('Classic');
    assert.deepEqual(read(), [1, 85, ...mix.slice(2)]);
    compass.reset();
    click('Classic');
    assert.deepEqual(read(), Array(8).fill(12));
    compass.dispose();
  } finally {
    teardownDom(dom);
  }
});
