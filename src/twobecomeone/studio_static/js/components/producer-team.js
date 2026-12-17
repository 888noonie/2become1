import { createElement as h } from '../dom.js';

// The musician chooses recipients. Advice never enters the chat history or an edit parser.
export function producerTeam(run) {
  const button = (text, onclick) => h('button', { type: 'button', class: 'button', text, onclick });
  const field = (name, placeholder) => h('textarea', {
    class: 'daw__brief-input', rows: 3, maxlength: 400, 'aria-label': name, placeholder,
  });
  const brief = field('Creative Brief', 'Feeling, what to preserve, what to change, where to peak, past decisions…');
  const direction = field('Question for Producers', 'Where could the backing give the vocal more space?');
  const mode = h('select', { class: 'daw__chat-select', 'aria-label': 'Producer for advice and model variations' }, [
    h('option', { value: 'junior', text: 'Junior · selected model' }),
    h('option', { value: 'astra', text: 'Switch to Astra' }),
    h('option', { value: 'both', text: 'Collaborate · both' }),
  ]);
  const results = h('div', { role: 'status' });
  let lastQuestion = '';
  let draft = false;
  direction.addEventListener('input', () => { draft = true; });
  const ask = (target = mode.value) => {
    if (!direction.value.trim()) { direction.focus(); return; }
    run(direction.value.trim(), target);
  };
  const consult = button('Consult Astra once', () => ask('astra'));
  const actions = h('div', { class: 'daw__ins-actions' }, [
    button('Ask for advice', () => ask()), consult,
  ]);
  const offer = h('div');
  const summary = h('summary');
  const root = h('details', { class: 'daw__ins-sub' }, [
    summary,
    h('p', { text: 'Advice and “Develop … with model” share this brief until New, Open or refresh. Ordinary chat stays with Junior.' }),
    h('label', {}, ['Creative Brief', brief]),
    h('label', {}, ['Producer for advice and model variations ', mode]),
    h('p', { text: 'Astra uses Codex CLI in the cloud. Junior may use a cloud model. Send only text you want shared. Each receives your direction, brief and score data. No audio, transcript or chat history.' }),
    h('label', {}, ['Question for Producers', direction]), actions, results, offer,
  ]);
  function update() {
    summary.textContent = 'Creative Brief · ' + ({ junior: 'Junior', astra: 'Astra', both: 'Collaborate' })[mode.value];
    consult.hidden = mode.value === 'astra' || offer.childElementCount > 0;
  }
  mode.addEventListener('change', update);
  update();
  function suggest(question, reason, other = 'astra') {
    root.open = true;
    if (!draft || !direction.value.trim() || direction.value === question) direction.value = question;
    else reason += ' Your draft is still in the question box. Check it before sending.';
    const name = other === 'astra' ? 'Astra' : 'Junior';
    const dismiss = () => { offer.replaceChildren(); update(); };
    consult.hidden = true;
    offer.replaceChildren(h('p', { text: reason + ' Ask ' + name + ' for an independent opinion?' }),
      h('div', { class: 'daw__ins-actions' }, [
        button('Ask ' + name + ' once', () => ask(other)),
        button('Switch to ' + name, () => { mode.value = other; update(); ask(); }),
        button('Continue with ' + (other === 'astra' ? 'Junior' : 'Astra'), dismiss),
        button('Type another direction', () => { dismiss(); direction.focus(); direction.select(); }),
      ]));
  }
  return {
    root, suggest,
    addDirection(text) {
      const next = [brief.value.trim(), text].filter(Boolean).join('\n');
      if (next.length > brief.maxLength) return false;
      brief.value = next;
      root.open = true;
      return true;
    },
    busy(value) {
      for (const control of root.querySelectorAll('button, select, textarea')) control.disabled = value;
    },
    reset() {
      direction.value = brief.value = lastQuestion = '';
      draft = false;
      mode.value = 'junior';
      root.open = false;
      results.replaceChildren();
      offer.replaceChildren();
      update();
    },
    start(target) {
      offer.replaceChildren();
      update();
      if (target) {
        draft = false;
        const key = JSON.stringify([direction.value, brief.value]);
        if (key !== lastQuestion || target === 'both') results.replaceChildren();
        lastQuestion = key;
      }
      const recipient = target || mode.value;
      return { brief: brief.value.trim(), recipients: recipient === 'both' ? ['junior', 'astra'] : [recipient] };
    },
    show(text, author = 'Studio') {
      const row = h('p', { text, dataset: { author } });
      const previous = [...results.children].find(item => item.dataset.author === author);
      if (previous) previous.replaceWith(row);
      else results.append(row);
    },
  };
}
