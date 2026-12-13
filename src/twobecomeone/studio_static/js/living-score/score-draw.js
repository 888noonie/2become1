// js/living-score/score-draw.js — how one bar of one lane is drawn on a canvas.
//
// OPERATION THE LIVING SCORE, ticket 2D. Pure drawing: it takes cell bytes that
// score-matrix.js (buildScore) already produced and paints them. It reads no
// peaks, computes no level, and knows no timing: a cell is a quarter of a beat,
// a bar row holds `cellsPerBar` of them, left to right.
//
// The mapping (also printed in the score's legend):
//   * HEIGHT is the peak LEVEL digit (0..9, 6 dB steps). Digit 0 is "a clip is
//     here and it is inaudible": a hairline. Digits 1..9 grow to the full row.
//   * OPACITY is the DENSITY digit (0..9): how much of the cell is above
//     -36 dBFS. A tall faint bar is one loud hit; a tall solid bar is sustained.
//   * A cell with no reading ('.', NO_CELL) draws nothing. Where a clip covers
//     it and its peaks never loaded, a diagonal hatch says "not loaded".
//   * A muted lane is dimmed. Ghost lanes are quiet colour silhouettes drawn
//     first, so the lane's own silhouette is always in front.
//   * Onset ticks (drum lanes) are an energy-rise ESTIMATE from the matrix.

import { NO_CELL } from '../arrangement/score-matrix.js';

/** One bar row's height in CSS pixels. The grid rows and the canvas agree on it. */
export const ROW_H = 72;
/** The canvas is the cell's padding box: the grid row is ROW_H with a 1 px bottom border. */
export const CANVAS_H = ROW_H - 1;
export const GHOST_ALPHA = 0.3;
export const MUTED_ALPHA = 0.32;

/** CSS height of a cell's silhouette (centred in `h`). Level 0 is a hairline. */
export function levelHeight(level, h) {
  if (level === 0) return 1.5;
  return Math.max(2, (level / 9) * (h - 8));
}

/** Fill opacity for a density digit. Density 0 is still visible: something sounds. */
export function densityAlpha(density) {
  if (density === NO_CELL || density === undefined) return 0.2;
  return 0.2 + 0.8 * (density / 9);
}

/**
 * @param {CanvasRenderingContext2D} g
 * @param {object} spec
 *   width,height  CSS pixels
 *   dpr           device pixel ratio of the HOST window
 *   bar           zero-based bar row
 *   cellsPerBar   quarter cells in one row
 *   own           { level, density, color, muted, hatch, spans, onsets } (the lane's own reading)
 *   ghosts        [{ level, density, color }] drawn behind
 *   inkColor      hatch/tick fallback colour
 */
export function drawBar(g, spec) {
  const { width: w, height: h, dpr = 1, bar, cellsPerBar, own, ghosts = [] } = spec;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const cw = w / cellsPerBar;
  const gap = cw >= 5 ? 1.5 : 0;
  const mid = h / 2;
  const base = bar * cellsPerBar;
  const silhouette = (lane, color, alphaOf) => {
    g.fillStyle = color;
    for (let q = 0; q < cellsPerBar; q += 1) {
      const lv = lane.level[base + q];
      if (lv === undefined || lv === NO_CELL) continue;
      const d = lane.density[base + q];
      const bh = levelHeight(lv, h);
      g.globalAlpha = alphaOf(d);
      g.fillRect(q * cw + gap / 2, mid - bh / 2, Math.max(1, cw - gap), bh);
    }
  };
  for (const ghost of ghosts) silhouette(ghost, ghost.color, (d) => GHOST_ALPHA * (0.35 + 0.65 * (d === NO_CELL ? 0 : d / 9)));
  if (own) {
    const dim = own.muted ? MUTED_ALPHA : 1;
    silhouette(own, own.color, (d) => densityAlpha(d) * dim);
    if (own.hatch) drawHatch(g, own, base, cellsPerBar, cw, h, spec.inkColor ?? own.color);
    if (own.onsets?.length) {
      g.globalAlpha = own.muted ? MUTED_ALPHA : 0.95;
      g.fillStyle = spec.inkColor ?? own.color;
      for (const frac of own.onsets) g.fillRect(Math.min(w - 1.5, Math.max(0, frac * w - 0.75)), h * 0.08, 1.5, h * 0.24);
    }
  }
  g.globalAlpha = 1;
}

/** Diagonal hatch over every cell that a clip covers but the matrix could not read. */
function drawHatch(g, own, base, cellsPerBar, cw, h, color) {
  g.save();
  g.beginPath();
  let any = false;
  for (let q = 0; q < cellsPerBar; q += 1) {
    const c = base + q;
    if (own.level[c] !== NO_CELL || !(own.spans ?? []).some(([a, b]) => c >= a && c < b)) continue;
    g.rect(q * cw, 0, cw, h);
    any = true;
  }
  if (any) {
    g.clip();
    g.globalAlpha = 0.45;
    g.strokeStyle = color;
    g.lineWidth = 1;
    g.beginPath();
    const w = cw * cellsPerBar;
    for (let x = -h; x < w; x += 7) { g.moveTo(x, h); g.lineTo(x + h, 0); }
    g.stroke();
  }
  g.restore();
}
