import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanCloudAlpha,
  cloudScore,
  composeCloudAlpha,
  fillCloudGaps,
  isNodata,
  staticLuminanceAlpha,
} from '../src/clouds.js';
import { TILE_LAYOUT, tileDestRect, worldSize } from '../src/gibs.js';

test('a bright white pixel over dark ocean is cloud', () => {
  assert.ok(cloudScore(250, 250, 250, 2, 5, 20) > 0.6);
});

test('desert that matches the cloud-free base is not painted as cloud', () => {
  assert.ok(cloudScore(203, 165, 120, 200, 160, 115) < 0.2);
});

test('empty swath pixels are treated as missing data', () => {
  assert.equal(isNodata(0, 0, 0), true);
  assert.equal(isNodata(2, 5, 20), false);
});

test('ice that is already bright in the base map is not painted as cloud', () => {
  assert.ok(cloudScore(250, 250, 250, 240, 240, 240) < 0.2);
});

test('thin scan streaks are softened and cloud masses remain', () => {
  const width = 64;
  const height = 24;
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    alpha[y * width + 8] = 220;
    for (let x = 30; x < 48; x += 1) alpha[y * width + x] = 200;
  }
  const cleaned = cleanCloudAlpha(alpha, width, height);
  assert.ok(cleaned[12 * width + 8] < 100);
  assert.ok(cleaned[12 * width + 38] > 150);
});

test('hard tile-boundary cloud blocks are softened instead of left as square chunks', () => {
  // Production cloud mosaics are built from abutting 512px GIBS tiles. A 1px
  // blur leaves those seams as visible rectangles on the globe.
  const width = 2560;
  const height = 48;
  const alpha = new Uint8Array(width * height);
  for (let y = 8; y < 40; y += 1) {
    for (let x = 0; x < 512; x += 1) alpha[y * width + x] = 220;
    for (let x = 1024; x < 1536; x += 1) alpha[y * width + x] = 220;
  }
  const cleaned = cleanCloudAlpha(alpha, width, height);
  let soft = 0;
  for (let x = 512 - 16; x <= 512 + 16; x += 1) {
    const value = cleaned[24 * width + x];
    if (value > 30 && value < 190) soft += 1;
  }
  assert.ok(
    soft >= 12,
    `expected a soft ramp across the 512px tile seam, found ${soft} midtones`,
  );
});

function rgbaCanvas(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const [r, g, b, a = 255] = fill(pixel % width, Math.floor(pixel / width));
    const index = pixel * 4;
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = b;
    data[index + 3] = a;
  }
  return data;
}

test('equator nodata swaths prefer a later satellite pass, then static fill', () => {
  const width = 32;
  const height = 16;
  const equatorY = 8;
  const base = rgbaCanvas(width, height, () => [2, 5, 20]);
  // First pass has a hard black rectangle through the equator band.
  const primary = rgbaCanvas(width, height, (x, y) => {
    if (y === equatorY && x >= 8 && x < 24) return [0, 0, 0];
    return [250, 250, 250];
  });
  // Second pass covers part of that gap; the rest stays nodata in every live frame.
  const secondary = rgbaCanvas(width, height, (x, y) => {
    if (y === equatorY && x >= 8 && x < 16) return [245, 245, 245];
    return [0, 0, 0];
  });
  const { alpha, gap } = composeCloudAlpha(base, [primary, secondary], width, height);
  assert.equal(gap[equatorY * width + 12], 0);
  assert.ok(alpha[equatorY * width + 12] > 100, 'overlap gap should become live cloud');
  assert.equal(gap[equatorY * width + 20], 1, 'uncovered equator strip is a true gap');
  assert.equal(alpha[equatorY * width + 20], 0);

  const fillRgb = rgbaCanvas(width, height, (_x, y) => (y === equatorY ? [200, 200, 200] : [0, 0, 0]));
  fillCloudGaps(alpha, gap, staticLuminanceAlpha(fillRgb, width, height));
  assert.ok(alpha[equatorY * width + 20] > 80, 'remaining equator gap should receive static clouds');
  assert.ok(alpha[equatorY * width + 4] > 100, 'primary cloud outside the gap remains');
});

test('north-pole nodata is filled from the static cloud map', () => {
  const width = 24;
  const height = 24;
  const base = rgbaCanvas(width, height, () => [2, 5, 20]);
  // Live VIIRS has no daylight at the pole (polar night / missing swath).
  const live = rgbaCanvas(width, height, (_x, y) => (y < 6 ? [0, 0, 0] : [240, 240, 240]));
  const { alpha, gap } = composeCloudAlpha(base, [live], width, height);
  assert.equal(gap[2 * width + 12], 1);
  assert.equal(alpha[2 * width + 12], 0);

  const fillRgb = rgbaCanvas(width, height, (_x, y) => (y < 6 ? [180, 180, 180] : [0, 0, 0]));
  const fill = staticLuminanceAlpha(fillRgb, width, height);
  fillCloudGaps(alpha, gap, fill);
  assert.ok(alpha[2 * width + 12] > 80, 'north pole gap should receive static clouds');
  // Clear-sky live pixels below the pole must not be overwritten by the fill.
  assert.ok(alpha[12 * width + 12] > 100);
  const clearGap = gap[12 * width + 12];
  assert.equal(clearGap, 0);
});

test('GIBS edge tiles clip to the equirectangular world, including polar rows', () => {
  // Level 2 world is 2560×1280 while the tile matrix is 5×3 of 512px tiles, so
  // the southern row overhangs. Drawing the full tile without clipping would
  // paint black padding into the canvas if the canvas were taller, and documents
  // the polar valid-height used when compositing.
  assert.deepEqual(tileDestRect(2, 0, 0), { x: 0, y: 0, width: 512, height: 512 });
  assert.deepEqual(tileDestRect(2, 2, 0), { x: 0, y: 1024, width: 512, height: 256 });
  assert.deepEqual(tileDestRect(0, 0, 1), { x: 512, y: 0, width: 128, height: 320 });
  assert.equal(TILE_LAYOUT[2].rows * 512 > worldSize(2).height, true);
  // North pole is the top of row 0 — fully inside the world, never clipped away.
  assert.equal(tileDestRect(2, 0, 2).y, 0);
  assert.equal(tileDestRect(2, 0, 2).height, 512);
});
