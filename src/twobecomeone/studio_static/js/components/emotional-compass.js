import { createElement as h } from '../dom.js';

// One radial pull couples neighbours and gently releases the opposite side.
// Read every frame from the gesture start so reversing a pull undoes clipping.
export function stretchCompass(start, index, delta) {
  const weights = [1, 0.4, 0.12, -0.1, -0.24, -0.1, 0.12, 0.4];
  const travel = Math.max(1 - start[index], Math.min(100 - start[index], delta));
  return start.map((v, i) =>
    Math.max(1, Math.min(100, Math.round(v + travel * weights[(i - index + 8) % 8]))),
  );
}

export function createCompass(doc) {
  const win = doc.defaultView;
  const button = (text, onclick) =>
    h('button', { type: 'button', class: 'button button--sm', text, onclick });
  const root = h('div', { class: 'ec-home' });
  const dialog = h('dialog', { class: 'ec-dialog', 'aria-label': 'Emotional Compass' });
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '-290 -245 580 490');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', 'Direction puck. Arrow keys move it. Home centres it.');
  const grid = draw(svg, 'g', {});
  const shape = draw(svg, 'polygon', { class: 'ec-shape' });
  const spokes = draw(svg, 'g', {});
  const puck = draw(svg, 'circle', { r: 16, class: 'ec-puck' });
  const hub = draw(svg, 'circle', { r: 30, class: 'ec-hub' });
  const handles = draw(svg, 'g', {});
  const controls = h('div');
  const status = h('strong');
  const load = h('div');
  const notice = h('div', { role: 'status' });
  const markers = h('div', { class: 'ec-markers' });
  const fine = h('details', {}, [h('summary', { text: 'Fine-tune intensities' }), controls]);
  const indicator = button('Emotional direction', expand);
  indicator.classList.add('ec-indicator');
  const returnButton = button('Bring Compass back', dock);
  returnButton.hidden = true;
  const expandButton = button('Expand', expand);
  const dockButton = button('Dock', dock);
  const popButton = button('Pop out', pop);
  const elasticButton = button('Elastic', () => switchMode(true));
  const classicButton = button('Classic', () => switchMode(false));
  const help = h('p');
  const clear = button('Reset shape', () => {
    base.fill(elastic ? 12 : 0);
    centre();
  });
  const editor = h('div', { class: 'ec' }, [
    h('div', { class: 'ec-row' }, [
      h('strong', { text: 'Emotional Compass' }),
      expandButton,
      popButton,
      dockButton,
    ]),
    h('div', { class: 'ec-row ec-modes' }, [elasticButton, classicButton]),
    h('div', { class: 'ec-layout' }, [
      h('div', {}, [svg, status, load]),
      h('div', {}, [
        fine,
        h('div', { class: 'ec-row' }, [
          button('Centre puck', () => move(0, 0)),
          button('Opposing forces', () => {
            base = [90, 0, 0, 0, 90, 0, 0, 0];
            base = base.map((v) => v || (elastic ? 1 : 0));
            centre();
          }),
          clear,
        ]),
      ]),
    ]),
    help,
    h('div', { class: 'ec-row' }, [button('Apply to selection', mark), button('Add to brief', add)]),
    notice,
    markers,
    h('p', {
      text: 'Markers use the ruler range. Add to brief copies the current direction as editable text. New, Open or refresh clears this session.',
    }),
  ]);
  let range = () => null,
    team,
    popup,
    wasOpen,
    current;
  const entries = new Map();
  const listeners = new Set();
  root.append(editor, returnButton);
  dockButton.hidden = true;
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    dock();
  });
  function wide(value) {
    if (value && !editor.classList.contains('ec-wide')) wasOpen = fine.open;
    fine.open = value || wasOpen;
    editor.classList.toggle('ec-wide', value);
    returnButton.hidden = !popup;
    expandButton.hidden = value;
    dockButton.hidden = !value;
    popButton.hidden = !!popup;
  }
  function dock() {
    const old = popup;
    popup = null;
    root.append(editor);
    wide(false);
    if (dialog.open) dialog.close();
    dialog.remove();
    old?.close();
    if (!root.closest('[hidden]')) expandButton.focus();
  }
  function expand() {
    if (popup) {
      popup.focus();
      return;
    }
    if (dialog.open) return;
    doc.body.append(dialog);
    dialog.append(editor);
    wide(true);
    dialog.showModal();
  }
  function pop() {
    const p = win.open('', '_blank', 'popup,width=950,height=760');
    if (!p) {
      expand();
      notice.textContent = 'Popup blocked. Expanded here.';
      return;
    }
    popup = p;
    p.document.title = '2B1 · Emotional Compass';
    for (const link of doc.querySelectorAll('link[rel="stylesheet"]')) {
      p.document.head.append(
        Object.assign(p.document.createElement('link'), { rel: 'stylesheet', href: link.href }),
      );
    }
    p.document.body.append(editor);
    wide(true);
    if (dialog.open) dialog.close();
    p.addEventListener(
      'pagehide',
      () => {
        if (popup === p) {
          popup = null;
          dock();
        }
      },
      { once: true },
    );
  }
  function describe(r) {
    return r
      ? 'Beats ' + (r.startBeat + 1) + ' to ' + (r.endBeat + 1) + ' (end excluded)'
      : 'Whole arrangement';
  }
  function add() {
    const text =
      describe(current || range()) + ' · ' + names.map((n, i) => n + ' ' + values[i] + '%').join(', ');
    notice.textContent = team.addDirection(text)
      ? 'Added to Creative Brief. Nothing sent. ' + describe(current || range())
      : 'Shorten the Creative Brief first. Nothing added.';
  }
  function mark() {
    const r = range();
    if (!r) {
      notice.textContent = 'Select a range on the Arrangement ruler first.';
      return;
    }
    const key = describe(r);
    entries.set(key, { key, r, ...snapshot(), title: status.textContent });
    current = null;
    refresh();
    notice.textContent = 'Marked ' + key;
  }
  function refresh() {
    const list = [...entries.values()].sort((a, b) => a.r.startBeat - b.r.startBeat);
    const recall = (item) =>
      button(item.key + ' · ' + item.title, () => {
        switchMode(item.elastic);
        restore(item);
        current = item.r;
        notice.textContent = 'Recalled ' + item.key;
        expand();
      });
    markers.replaceChildren(
      ...list.map((item) =>
        h('div', { class: 'ec-row' }, [
          recall(item),
          button('Remove', () => {
            entries.delete(item.key);
            current = null;
            refresh();
          }),
        ]),
      ),
    );
    for (const strip of listeners) {
      strip.hidden = !list.length;
      strip.replaceChildren('Emotion ', ...list.map(recall));
    }
  }
  function draw(parent, tag, attrs) {
    const node = doc.createElementNS(svg.namespaceURI, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    parent.append(node);
    return node;
  }
  const radius = 174;
  for (let r = 12; r <= radius; r += 3)
    draw(grid, 'circle', { r, fill: 'none', stroke: 'var(--color-action)', opacity: r % 15 ? 0.055 : 0.22 });
  const names = ['Tension', 'Darkness', 'Stillness', 'Sorrow', 'Tenderness', 'Hope', 'Euphoria', 'Energy'];
  const axes = names.map((name, i) => {
    const x = Math.cos((i * Math.PI) / 4),
      y = Math.sin((i * Math.PI) / 4);
    draw(grid, 'line', { x1: 0, y1: 0, x2: x * radius, y2: y * radius, stroke: 'var(--color-muted)' });
    const line = draw(spokes, 'line', { x2: x * radius, y2: y * radius, stroke: 'var(--color-anchor)' });
    draw(spokes, 'circle', { cx: x * radius, cy: y * radius, r: 5, fill: 'var(--color-anchor)' });
    draw(grid, 'text', {
      x: x * 231,
      y: y * 214 + 5,
      'text-anchor': 'middle',
      class: 'ec-long',
    }).textContent = name;
    draw(grid, 'text', {
      x: x * 191,
      y: y * 220 + (Math.abs(x) === 1 ? -22 : 10),
      'text-anchor': 'middle',
      class: 'ec-short',
    }).textContent = name;
    const handle = draw(handles, 'circle', { r: 9, class: 'ec-handle', 'data-axis': i });
    const label = h('label'),
      input = h('input'),
      out = h('output');
    input.type = 'range';
    input.setAttribute('aria-label', name);
    label.append(name, input, out);
    controls.append(label);
    input.oninput = () => {
      base = values.slice();
      base[i] = Number(input.value);
      centre();
    };
    return { x, y, line, input, out, handle };
  });
  let base = names.map(() => 0),
    values = [],
    px = 0,
    py = 0;
  let elastic = true,
    bx = 0,
    by = 0,
    drag;
  let previousMode;
  function snapshot() {
    return { elastic, base: base.slice(), px, py, bx, by };
  }
  function restore(state) {
    base = state.base.slice();
    bx = state.bx;
    by = state.by;
    move(state.px, state.py);
  }
  function centre() {
    bx = by = 0;
    move(0, 0);
  }
  function displayMode() {
    for (const { input } of axes) input.min = elastic ? 1 : 0;
    hub.style.display = handles.style.display = elastic ? '' : 'none';
    elasticButton.setAttribute('aria-pressed', String(elastic));
    classicButton.setAttribute('aria-pressed', String(!elastic));
    clear.textContent = elastic ? 'Reset shape' : 'Clear all';
    help.textContent = elastic
      ? 'Drag the lavender ring to shift the base, the peach puck to steer, or a mint point to stretch. Arrows steer, Alt + arrows shift the base. Faders set each strength independently from 1% to 100%.'
      : 'Drag the puck or use arrow keys. A fader keeps the mix and recentres the puck.';
  }
  function switchMode(next) {
    if (next === elastic) return;
    // The other mode can reconstruct the strengths but not the gesture.
    // Keep the exact controls until an edit replaces that shared direction.
    const source = snapshot();
    const scope = current;
    const target = previousMode;
    const hasZeros = next && values.includes(0);
    elastic = next;
    displayMode();
    if (target) restore(target);
    else {
      base = values.map((v) => Math.max(next ? 1 : 0, v));
      centre();
    }
    current = scope;
    previousMode = source;
    if (hasZeros) notice.textContent = 'Elastic shows Classic zeros at its 1% minimum.';
  }
  function shiftBase(x, y) {
    const scale = Math.max(1, Math.hypot(x, y) / 0.75);
    bx = x / scale;
    by = y / scale;
    move(px, py);
  }
  function move(x, y) {
    previousMode = null;
    current = null;
    notice.textContent = '';
    const length = Math.max(1, Math.hypot(x, y));
    px = x / length;
    py = y / length;
    puck.setAttribute('cx', px * radius);
    puck.setAttribute('cy', py * radius);
    const floor = elastic ? 1 : 0;
    hub.setAttribute('cx', bx * radius);
    hub.setAttribute('cy', by * radius);
    let sx = 0,
      sy = 0,
      total = 0;
    const points = axes.map(({ x, y, line, input, out, handle }, i) => {
      const foundation = bx * x + by * y;
      const resting = base[i] + foundation * (foundation > 0 ? 100 - base[i] : base[i] - floor);
      const dot = px * x + py * y;
      const v = Math.round(resting + dot * (dot > 0 ? 100 - resting : resting - floor));
      values[i] = v;
      input.value = v;
      out.value = v + '%';
      line.setAttribute('x1', px * radius);
      line.setAttribute('y1', py * radius);
      line.setAttribute('opacity', 0.14 + 0.008 * v);
      line.setAttribute('stroke-width', 1 + v / 40);
      sx += x * v;
      sy += y * v;
      total += v;
      // Reserve a central grip area even at the minimum strength.
      const distance = elastic ? 50 + ((radius - 50) * (v - 1)) / 99 : (radius * v) / 100;
      handle.setAttribute('cx', x * distance);
      handle.setAttribute('cy', y * distance);
      return [x * distance, y * distance].join(',');
    });
    shape.setAttribute('points', points.join(' '));
    const pull = Math.hypot(sx, sy);
    const index = (Math.round((Math.atan2(sy, sx) * 4) / Math.PI) + 8) % 8;
    status.textContent = !total
      ? 'Open direction'
      : pull < 0.01
        ? 'Balanced forces'
        : 'Towards ' + names[index];
    load.textContent =
      'MEAN ' +
      (total / 8).toFixed(1) +
      '%   ·   OPPOSITION ' +
      (total ? Math.round(100 * (1 - pull / total)) + '%' : '—');
    indicator.textContent = 'Edit Compass · ' + status.textContent + ' · ' + load.textContent;
  }
  function point(e) {
    const p = new win.DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    if (drag.axis !== null) {
      const { x, y } = axes[drag.axis];
      const travel = (p.x - drag.x) * x + (p.y - drag.y) * y;
      if (Math.abs(travel) < 0.5) {
        restore(drag.origin);
        return;
      }
      base = stretchCompass(drag.start, drag.axis, (travel * 99) / (radius - 50));
      centre();
    } else if (drag.hub) {
      shiftBase(drag.bx + (p.x - drag.x) / radius, drag.by + (p.y - drag.y) / radius);
    } else {
      move(p.x / radius, p.y / radius);
    }
  }
  svg.onpointerdown = (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    const p = new win.DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    drag = {
      x: p.x,
      y: p.y,
      bx,
      by,
      origin: snapshot(),
      start: values.slice(),
      hub: e.target === hub,
      axis: e.target.hasAttribute('data-axis') ? Number(e.target.dataset.axis) : null,
    };
    svg.setPointerCapture(e.pointerId);
    if (!drag.hub && drag.axis === null) point(e);
  };
  svg.onpointermove = (e) => {
    if (drag && svg.hasPointerCapture(e.pointerId)) point(e);
  };
  svg.onlostpointercapture = () => {
    drag = null;
  };
  svg.onkeydown = (e) => {
    const step = e.shiftKey ? 0.01 : 0.05;
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[
      e.key
    ];
    if (Array.isArray(delta)) {
      e.preventDefault();
      if (elastic && e.altKey) shiftBase(bx + delta[0], by + delta[1]);
      else move(px + delta[0], py + delta[1]);
    }
    if (e.key === 'Home') {
      e.preventDefault();
      centre();
    }
  };

  function reset() {
    entries.clear();
    elastic = true;
    displayMode();
    base.fill(12);
    centre();
    refresh();
  }
  reset();
  const unload = () => popup?.close();
  win.addEventListener('pagehide', unload);
  return {
    root,
    reset,
    bind(getRange, producer) {
      range = getRange;
      team = producer;
      team.root.querySelector('summary').after(indicator);
    },
    journey(parent, before) {
      const strip = h('div', { class: 'ec-journey' });
      parent.insertBefore(strip, before);
      listeners.add(strip);
      refresh();
      return () => listeners.delete(strip);
    },
    dispose() {
      win.removeEventListener('pagehide', unload);
      if (popup || dialog.open) dock();
      listeners.clear();
    },
  };
}
