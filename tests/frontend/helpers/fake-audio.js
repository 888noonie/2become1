// A recording stand-in for AudioContext: Compare by ear's tests read what was scheduled.
export class FakeContext {
  constructor() { this.currentTime = 1; this.state = 'running'; this.sources = []; this.gains = []; this.closed = false; this.destination = {}; }
  createBuffer(channels, length, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { length, sampleRate, numberOfChannels: channels, data, copyToChannel: (arr, ch) => data[ch].set(arr) };
  }
  createBufferSource() {
    const src = { buffer: null, loop: false, startedAt: null, stopped: false, connect: (g) => g, start: (t) => { src.startedAt = t; }, stop: () => { src.stopped = true; } };
    this.sources.push(src);
    return src;
  }
  createGain() {
    const g = { gain: { value: 1, target: null, cancelScheduledValues() {}, setTargetAtTime(v) { g.gain.target = v; } }, connect: (d) => d };
    this.gains.push(g);
    return g;
  }
  async resume() { this.state = 'running'; }
  async close() { this.closed = true; }
}
