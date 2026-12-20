// node --test dev/compression.test.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
global.window = {};
require("../extension/src/convert.js");
const { motionPlan, pixelRect, buildAnimatedWebp, readChunks, buildOggOpus } = window.WAAS._internals;

function frame(value) {
  const fp = new Uint8ClampedArray(32 * 32 * 4);
  fp[(32 * 7 + 11) * 4] = value;
  return { fp };
}

test("60 fps conserva los 960 intervalos y suma 16 segundos", () => {
  const still = frame(0);
  const frames = Array(960).fill(still);
  const steps = motionPlan(frames, 16, 60, 60, "fluid");
  assert.equal(steps.length, 960);
  assert.equal(steps.reduce((n, step) => n + step.durationMs, 0), 16000);
  assert.ok(steps.every(step => [16, 17].includes(step.durationMs)));
});

test("el cambio lento se acumula y los parches tienen origen par", () => {
  const steps = motionPlan([0, 4, 8, 12, 16].map(frame), 0.5, 10, 10, "long");
  assert.deepEqual(steps.map(step => step.durationMs), [300, 200]);
  const rect = pixelRect(steps[1].box, 112);
  assert.equal(rect.x % 2 + rect.y % 2, 0);
  assert.ok(rect.w < 112 && rect.h < 112);
  const bytes = buildAnimatedWebp(steps.map((step, i) => ({
    payload: new Uint8Array(), durationMs: step.durationMs, rect: i ? rect : null,
  })), null, 112);
  const patch = readChunks(bytes).filter(c => c.fourcc === "ANMF")[1].data;
  assert.equal(patch[0] * 2, rect.x);
  assert.equal(patch[3] * 2, rect.y);
  assert.equal(patch[6] + 1, rect.w);
  assert.equal(patch[9] + 1, rect.h);
  assert.equal(patch[15], 2);
});

test("la transparencia se actualiza incluso en modo extremo", () => {
  const a = frame(0), b = frame(0);
  b.fp[3] = 1;
  assert.equal(motionPlan([a,b], 0.2, 10, 10, "extreme").length, 2);
});

test("las páginas Opus intermedias no suman el retardo inicial", () => {
  const ogg = buildOggOpus(Array(51).fill(Uint8Array.of(1)), 312, 48000);
  const pages = [];
  for (let i = 0; i < ogg.length;) {
    pages.push(Number(new DataView(ogg.buffer).getBigInt64(i + 6, true)));
    const n = ogg[i + 26];
    i += 27 + n + ogg.slice(i + 27, i + 27 + n).reduce((a,b) => a+b, 0);
  }
  assert.deepEqual(pages, [0, 0, 48000, 48312]);
});

test("512 px mantiene el lienzo, omite márgenes y respeta los cuadros repetidos", async (t) => {
  const { highResPlan } = window.WAAS._internals;
  // Simula solo la lectura del lienzo. El navegador se comprueba por separado.
  const original = global.OffscreenCanvas;
  t.after(() => {
    if (original) global.OffscreenCanvas = original;
    else delete global.OffscreenCanvas;
  });
  global.OffscreenCanvas = class {
    getContext() { return this; }
    clearRect() {}
    drawImage(bmp) { this.bmp = bmp; }
    getImageData(x, y, width, height) {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let i = width * height * 7 / 32; i < width * height * 25 / 32; i++) data[i * 4 + 3] = 255;
      data[width * height * 7 / 32 * 4] = this.bmp.red;
      return { data };
    }
  };
  const frames = [0, 100, 100].map(red => ({ bmp: { width: 512, red } }));
  const steps = await highResPlan(frames, 0.05, 60, 60, undefined, true);
  assert.equal(steps.length, 3);
  assert.equal(steps[0].box, undefined);
  const rect = pixelRect(steps[1].box, 512);
  assert.equal(rect.y, 112);
  assert.equal(rect.x, 0);
  assert.equal(steps[2].repeat, true);
  assert.equal(steps.reduce((n, step) => n + step.durationMs, 0), 50);
  await assert.rejects(highResPlan(frames, 0.05, 60, 60, AbortSignal.abort(), false),
    { name: "AbortError" });
});

test("muestrear parches repetidos no cambia la duración a 60 FPS", () => {
  const { samplingTimeline, plan } = window.WAAS._internals;
  const steps = plan(960, 16, 60, 60);
  for (let i = 0; i < steps.length; i++) {
    steps[i].repeat = i % 3 !== 0;
    Object.freeze(steps[i]);
  }
  const sample = samplingTimeline(Object.freeze(steps));
  assert.equal(sample[2], steps[0]);
  assert.equal(steps[1].durationMs, 16);
  assert.equal(steps.reduce((n, step) => n + step.durationMs, 0), 16000);
});

test("la recomendación cambia de prioridad sin tocar las mediciones", () => {
  const cells = Object.freeze([
    Object.freeze({ side: 512, fps: 8, estado: "baja", score: 55 }),
    Object.freeze({ side: 192, fps: 25, estado: "ok", score: 110 }),
    Object.freeze({ side: 128, fps: 60, estado: "baja", score: 90 }),
  ]);
  const an = { cells, profile: "hd" };
  assert.equal(window.WAAS.recommend(an, "fps"), cells[2]);
  assert.equal(window.WAAS.recommend(an, "pixels"), cells[0]);
  assert.equal(window.WAAS.recommend(an, "detail"), cells[1]);
  assert.equal(window.WAAS.recommend({ cells, profile: "balanced" }, "fps"), cells[1]);
});
