// A preview is data inside a fixed, self-contained player. The Producer never
// supplies markup, source URLs, PCM or a destination path.
import { encodeWav24 } from './wav.js';

// BS.1770 stereo K weighting at the export engine's 48 kHz. Accumulate
// 100 ms bins, then gate overlapping 400 ms blocks at -70 LUFS and -10 LU.
export function integratedLevel(channels) {
  const bins = new Float64Array(Math.floor(channels[0].length / 4800));
  for (const channel of channels) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    for (let i = 0; i < bins.length * 4800; i++) {
      const x = channel[i];
      const y = 1.53512485958697*x - 2.69169618940638*x1 + 1.19839281085285*x2
        + 1.69065929318241*y1 - 0.73248077421585*y2;
      const z = y - 2*y1 + y2 + 1.99004745483398*z1 - 0.99007225036621*z2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; z2 = z1; z1 = z;
      bins[Math.floor(i / 4800)] += z*z;
    }
  }
  const blocks = [];
  for (let i = 3; i < bins.length; i++) {
    const power = (bins[i] + bins[i-1] + bins[i-2] + bins[i-3]) / 19200;
    if (-0.691 + 10 * Math.log10(power) > -70) blocks.push(power);
  }
  if (!blocks.length) throw new Error('The preview is silent or too short.');
  const mean = values => values.reduce((a,b) => a+b, 0) / values.length;
  const gate = mean(blocks) / 10;
  return -0.691 + 10 * Math.log10(mean(blocks.filter(power => power > gate)));
}

function embed({ label, l, r }, start, end) {
  if (l.length < end || r.length < end) throw new Error('Incomplete preview audio.');
  const channels = [l.subarray(start, end), r.subarray(start, end)];
  const level = integratedLevel(channels);
  const bytes = new Uint8Array(encodeWav24(channels, 48000));
  const chunks = [];
  // Multiples of three avoid padding inside the base64 stream.
  for (let i = 0; i < bytes.length; i += 24576) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i+24576))));
  }
  return { name: label, level, audio: chunks.join('') };
}

export function previewPage(template, { title, sampleRate, takes, span }) {
  const { startFrame, endFrame } = span;
  if (sampleRate !== 48000 || ![1,2].includes(takes.length) || startFrame < 0
      || endFrame - startFrame > 30 * sampleRate || !template.includes('null /*DATA*/')) {
    throw new Error('Unsupported preview format.');
  }
  const clips = takes.map(take => embed(take, startFrame, endFrame));
  if (clips.length === 2 && clips[0].audio === clips[1].audio) throw new Error('These takes are identical.');
  const payload = JSON.stringify([title, ...clips]).replaceAll('<', '\\u003c');
  return new Blob([template.replace('null /*DATA*/', () => payload)], { type: 'text/html;charset=utf-8' });
}
