// Conversión en el navegador: video, GIF o imagen + audio -> sticker WebP + audio Ogg/Opus (formato de WhatsApp).
// No depende de WhatsApp; usa <video>, ImageDecoder (GIF), canvas (WebP), WebAudio y WebCodecs.
(() => {
  const WAAS = (window.WAAS = window.WAAS || {});
  const log = (lvl, ev, data) => (WAAS.log ? WAAS.log(lvl, ev, data) : console.log(ev, data));
  const T = (k, vars) => (WAAS.t ? WAAS.t(k, vars) : k);

  const SIDE = 512;                    // lado máximo (WhatsApp usa 512; más grande no se ve mejor y pesa 4 veces más)
  const MAX_STICKER_BYTES = 1_000_000; // el servidor de WhatsApp rechaza stickers más pesados (HTTP 413)
  const SAFE_BYTES = 900_000;          // margen para la estimación (verde = estimado ≤ 900 KB)
  const MAX_AUDIO_BYTES = 1_000_000;   // límite de WhatsApp Web para el audio del sticker
  const SAMPLE_RATE = 48000;
  const CAPTURE_MEM_BYTES = 320e6;     // memoria máxima para los cuadros capturados (10 s a 30 fps caben a 512 px)
  const SIDES = [512, 448, 384, 320, 256, 224, 192, 160, 144, 128, 112, 96, 80, 64];
  const FPS_LIST = [60, 30, 25, 20, 15, 12, 10, 8, 6, 5, 4, 3, 2];
  const MAX_REC_FPS = 25; // tope de la combinación recomendada
  const Q_MIN = 0.15;
  // Calidad WebP por lado: con menos píxeles conviene comprimir menos.
  const Q_BY_SIDE = { 512: 0.75, 448: 0.7, 384: 0.65, 320: 0.6, 256: 0.55, 224: 0.55, 192: 0.5, 160: 0.5, 144: 0.45, 128: 0.45, 112: 0.45, 96: 0.45, 80: 0.4, 64: 0.4 };

  // Preferencia para la opción automática: la fluidez pesa más que la resolución (en pantalla un
  // sticker es pequeño), pero sin bajar de ~160 px salvo que no quede otra.
  // Más de 20 fps casi no suma (solo desempata); bajar de 192 px penaliza.
  const FPS_SCORE = { 60: 102, 30: 101, 25: 100.5, 20: 100, 15: 80, 12: 55, 10: 40, 8: 25, 6: 12, 5: 5, 4: 3, 3: 2, 2: 1 };
  function score(side, fps) {
    return (FPS_SCORE[fps] || 0) + (40 * side) / 512 - (side < 192 ? (192 - side) / 3 : 0);
  }

  // Los perfiles de ahorro comparan contra la última región mostrada.
  // El perfil de 60 conserva cada instante incluso si se repite la imagen.
  const PROFILES = {
    quality:  { min: 0.25, threshold: 0, blur: 0 },
    balanced: { min: Q_MIN, threshold: 0, blur: 0 },
    long:     { min: 0.08, threshold: 9, blur: 0.65 },
    extreme:  { min: 0.03, threshold: 18, blur: 0.95 },
    hd:       { min: 0, threshold: 4, blur: 0 },
    fluid:    { min: 0.03, threshold: 4, blur: 0.65 },
  };

  // fps de captura según la duración: lo que puede llegar a caber en 1 MB.
  function captureFpsFor(dur) {
    return dur <= 10 ? 30 : dur <= 20 ? 25 : dur <= 40 ? 20 : dur <= 80 ? 15 : 12;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const te = new TextEncoder();

  function checkAbort(signal) {
    if (signal && signal.aborted) throw new DOMException("Cancelado por el usuario", "AbortError");
  }

  // ---------------------------------------------------------------- video
  function loadVideo(file) {
    return new Promise((resolve, reject) => {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.preload = "auto";
      const url = URL.createObjectURL(file);
      const timer = setTimeout(() => reject(new Error(T("conv.videoTimeout"))), 30000);
      v.onloadeddata = async () => {
        clearTimeout(timer);
        // Algunos videos recortados conservan marcas de tiempo que no empiezan en 0
        // (p. ej. empiezan en 130 s). Chrome se posiciona en el primer cuadro: ese es el desfase.
        v._waasOffset = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        if (v.readyState < 4) {
          await new Promise((r) => { const t = setTimeout(r, 5000); v.addEventListener("canplaythrough", () => { clearTimeout(t); r(); }, { once: true }); });
        }
        // Chrome solo corrige la duración cuando llega al final del archivo: se salta al final
        // mientras la duración siga creciendo, y luego se vuelve al inicio.
        const seekWait = (t) => new Promise((r) => {
          const to = setTimeout(r, 3000);
          v.addEventListener("seeked", () => { clearTimeout(to); r(); }, { once: true });
          v.currentTime = t;
        });
        const initialDuration = v.duration;
        for (let i = 0; i < 8 && Number.isFinite(v.duration); i++) {
          const d = v.duration;
          await seekWait(Math.max(0, d - 0.01));
          await sleep(40);
          if (!(v.duration > d + 0.01)) break;
        }
        await seekWait(v._waasOffset);
        if (v.duration !== initialDuration) log("info", "video:duracion-corregida", { inicial: initialDuration, final: v.duration, desfase: v._waasOffset });
        resolve(v);
      };
      v.onerror = () => {
        clearTimeout(timer);
        const e = v.error;
        reject(new Error(e ? T("conv.videoReadErrDetail", { code: e.code, msg: e.message || T("conv.unsupportedFormat") }) : T("conv.videoReadErr")));
      };
      v.src = url;
      v._waasUrl = url;
    });
  }

  function seek(v, t) {
    return new Promise((resolve, reject) => {
      if (Math.abs(v.currentTime - t) < 0.0005 && v.readyState >= 2) return resolve();
      const timer = setTimeout(() => { v.removeEventListener("seeked", done); reject(new Error(T("conv.seekTimeout", { sec: t.toFixed(2) }))); }, 8000);
      function done() { clearTimeout(timer); resolve(); }
      v.addEventListener("seeked", done, { once: true });
      v.currentTime = t;
    });
  }

  // Dimensiones de cualquier fuente dibujable: <video>, VideoFrame (GIF) o ImageBitmap (imagen).
  const srcW = (s) => s.videoWidth || s.displayWidth || s.width;
  const srcH = (s) => s.videoHeight || s.displayHeight || s.height;

  function drawFrame(ctx, v, mode, side, crop) {
    const vw = srcW(v), vh = srcH(v);
    const sx = crop ? Math.max(0, crop.x * vw) : 0;
    const sy = crop ? Math.max(0, crop.y * vh) : 0;
    const sw = crop ? Math.max(1, Math.min(vw - sx, crop.w * vw)) : vw;
    const sh = crop ? Math.max(1, Math.min(vh - sy, crop.h * vh)) : vh;
    ctx.clearRect(0, 0, side, side);
    const s = mode === "recortar" ? Math.max(side / sw, side / sh) : Math.min(side / sw, side / sh);
    const w = sw * s, h = sh * s;
    ctx.drawImage(v, sx, sy, sw, sh, (side - w) / 2, (side - h) / 2, w, h);
  }

  async function probeVideo(file) {
    const v = await loadVideo(file);
    try {
      const offset = v._waasOffset || 0;
      return { duration: v.duration - offset, offset, width: v.videoWidth, height: v.videoHeight };
    } finally {
      URL.revokeObjectURL(v._waasUrl);
    }
  }

  function makeSnapper(side, mode, crop) {
    const canvas = new OffscreenCanvas(side, side);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const fpCanvas = new OffscreenCanvas(32, 32);
    const fpCtx = fpCanvas.getContext("2d", { willReadFrequently: true });
    return (v) => {
      drawFrame(ctx, v, mode, side, crop);
      fpCtx.clearRect(0, 0, 32, 32);
      fpCtx.drawImage(canvas, 0, 0, 32, 32);
      const fp = fpCtx.getImageData(0, 0, 32, 32).data;
      return { bmpPromise: createImageBitmap(canvas), fp, used: false };
    };
  }

  // Captura reproduciendo el video y tomando cada cuadro mostrado (requestVideoFrameCallback).
  // Es mucho más rápida que saltar cuadro por cuadro en videos largos.
  function captureByPlayback(v, t0, dur, fps, side, mode, onProgress, signal, crop) {
    return new Promise((resolve, reject) => {
      if (typeof v.requestVideoFrameCallback !== "function") return reject(new Error(T("conv.noRvfc")));
      const n = Math.max(1, Math.round(dur * fps));
      const times = Array.from({ length: n }, (_, k) => t0 + (k + 0.5) / fps);
      const tEnd = t0 + dur;
      const slots = new Array(n);
      const snap = makeSnapper(side, mode, crop);
      let next = 0, last = null, pendingFirst = 0, done = false, presented = 0;
      // El elemento se adjunta al documento (casi invisible) para que Chrome componga sus cuadros.
      v.style.cssText = "position:fixed;right:0;bottom:0;width:4px;height:4px;opacity:0.01;pointer-events:none;z-index:-1";
      document.body.appendChild(v);
      let watchdog = setTimeout(() => finish(new Error(T("conv.playbackNoFrames"))), 4000);
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        v.pause();
        v.remove();
        if (err) {
          for (const s of new Set(slots.filter(Boolean).concat(last ? [last] : []))) s.bmpPromise.then((b) => b.close());
          return reject(err);
        }
        while (next < n && last) slots[next++] = last;
        if (last) last.used = true;
        resolve({ slots, presented });
      };
      const cb = (now, meta) => {
        if (done) return;
        if (signal && signal.aborted) return finish(new DOMException("Cancelado por el usuario", "AbortError"));
        clearTimeout(watchdog);
        watchdog = setTimeout(() => finish(new Error(T("conv.playbackStopped"))), 4000);
        presented++;
        const mt = meta.mediaTime;
        // Los puntos de muestreo anteriores a este cuadro pertenecen al cuadro previo.
        while (next < n && times[next] < mt - 1e-4) {
          if (last) { slots[next++] = last; last.used = true; } else { pendingFirst++; next++; }
        }
        if (last && !last.used) last.bmpPromise.then((b) => b.close());
        last = snap(v);
        if (pendingFirst) { for (let i = 0; i < pendingFirst; i++) slots[i] = last; last.used = true; pendingFirst = 0; }
        if (onProgress && presented % 10 === 0) onProgress(T("conv.readingFrames", { cur: next, total: n }), next / n);
        if (next >= n || mt >= tEnd || v.ended) return finish();
        v.requestVideoFrameCallback(cb);
      };
      v.addEventListener("ended", () => finish(), { once: true });
      seek(v, t0).then(() => {
        v.requestVideoFrameCallback(cb);
        v.playbackRate = 1;
        return v.play();
      }).catch((e) => finish(e));
    });
  }

  // Captura saltando cuadro por cuadro (respaldo, más lenta pero no depende de la reproducción).
  async function captureBySeeking(v, t0, dur, fps, side, mode, onProgress, signal, crop) {
    const n = Math.max(1, Math.round(dur * fps));
    const snap = makeSnapper(side, mode, crop);
    const maxT = Math.max(0, v.duration - 0.001);
    const slots = [];
    for (let i = 0; i < n; i++) {
      checkAbort(signal);
      // Se toma el cuadro en la mitad de cada intervalo: si el salto cae justo en el borde entre
      // dos cuadros, el navegador a veces devuelve el anterior y se pierden cuadros.
      await seek(v, Math.min(t0 + (i + 0.5) / fps, maxT));
      const s = snap(v);
      s.used = true;
      slots.push(s);
      if (onProgress && (i % 5 === 0 || i === n - 1)) onProgress(T("conv.readingFrames", { cur: i + 1, total: n }), (i + 1) / n);
    }
    return { slots, presented: n };
  }

  // Decodifica desde el fotograma clave anterior una sola vez, sin depender
  // de la frecuencia de la pantalla ni del reloj de reproducción.
  async function captureDecoded(file, t0, dur, fps, side, mode, onProgress, signal, crop) {
    const n = Math.max(1, Math.round(dur * fps));
    const times = Array.from({ length: n }, (_, k) => t0 + (k + 0.5) / fps);
    const snap = makeSnapper(side, mode, crop);
    const slots = [];
    let lastTime, presented = 0;
    try {
      checkAbort(signal);
      await WAAS.readVideo(file, times, async (frame, time) => {
        checkAbort(signal);
        if (time === lastTime && slots.length) slots.push(slots[slots.length - 1]);
        else {
          const slot = snap(frame);
          await slot.bmpPromise;
          slots.push(slot);
          lastTime = time;
          presented++;
        }
        if (onProgress && (slots.length % 10 === 0 || slots.length === n)) {
          onProgress(T("conv.readingFrames", { cur: slots.length, total: n }), slots.length / n);
        }
      }, signal);
      if (slots.length !== n) throw new Error("Incomplete video");
      return { slots, presented };
    } catch (e) {
      for (const slot of new Set(slots)) (await slot.bmpPromise).close();
      checkAbort(signal);
      throw e;
    }
  }

  async function captureFrames(file, start, dur, fps, side, mode, onProgress, signal, method = "saltos", crop = null) {
    const t0 = performance.now();
    let v = await loadVideo(file);
    try {
      if (!v.videoWidth || !v.videoHeight) throw new Error(T("conv.noVideoImage"));
      const offset = v._waasOffset || 0;
      const methods = method === "reproduccion" ? ["reproduccion", "saltos"] : ["saltos", "reproduccion"];
      if (WAAS.readVideo && typeof VideoDecoder !== "undefined" && method === "saltos") {
        methods.unshift("webcodecs");
      }
      let res, metodo;
      for (let i = 0; i < methods.length; i++) {
        metodo = methods[i];
        try {
          res = metodo === "webcodecs"
            ? await captureDecoded(file, offset + start, dur, fps, side, mode, onProgress, signal, crop)
            : metodo === "saltos"
            ? await captureBySeeking(v, offset + start, dur, fps, side, mode, onProgress, signal, crop)
            : await captureByPlayback(v, offset + start, dur, fps, side, mode, onProgress, signal, crop);
          break;
        } catch (e) {
          if ((e && e.name === "AbortError") || i === methods.length - 1) throw e;
          log("info", "video:captura-respaldo", { fallo: metodo, motivo: String(e && e.message || e) });
          if (metodo === "webcodecs") continue;
          URL.revokeObjectURL(v._waasUrl);
          v = await loadVideo(file);
        }
      }
      // Resolver los bitmaps y deduplicar referencias.
      const frames = [];
      const cache = new Map();
      for (const s of res.slots) {
        if (!cache.has(s)) cache.set(s, { bmp: await s.bmpPromise, fp: s.fp });
        frames.push(cache.get(s));
      }
      let unique = 0;
      for (let i = 0; i < frames.length; i++) if (i === 0 || !sameBytes(frames[i].fp, frames[i - 1].fp)) unique++;
      log("info", "video:cuadros", { metodo, cuadros: frames.length, distintos: unique, mostrados: res.presented, fpsCaptura: fps, ladoCaptura: side, ms: Math.round(performance.now() - t0), ancho: v.videoWidth, alto: v.videoHeight, duracionVideo: v.duration, desfase: offset });
      if (offset > 0) log("info", "video:desfase", `El video empieza en ${offset.toFixed(3)} s; se compensó`);
      return frames;
    } finally {
      URL.revokeObjectURL(v._waasUrl);
      v.removeAttribute("src");
      v.load();
    }
  }

  // ---------------------------------------------------------------- GIF e imágenes
  // GIF, WebP animado y APNG se decodifican con ImageDecoder (WebCodecs): <video> no los abre.
  const animCache = new WeakMap(); // File -> { durs (ms por cuadro), width, height }

  function isAnimationFile(file) {
    return /^image\/(gif|webp|png|apng)$/i.test(file.type || "") || /\.(gif|webp|png|apng)$/i.test(file.name || "");
  }

  function imageType(file) {
    if (file.type && file.type.startsWith("image/")) return file.type;
    const ext = (file.name || "").split(".").pop().toLowerCase();
    return { gif: "image/gif", webp: "image/webp", png: "image/png", apng: "image/apng", jpg: "image/jpeg", jpeg: "image/jpeg" }[ext] || "image/gif";
  }

  async function openDecoder(file) {
    if (typeof ImageDecoder === "undefined") throw new Error(T("conv.noImageDecoder"));
    const type = imageType(file);
    if (!(await ImageDecoder.isTypeSupported(type))) throw new Error(T("conv.unsupportedImg", { type }));
    const dec = new ImageDecoder({ data: await file.arrayBuffer(), type });
    await dec.completed;
    await dec.tracks.ready;
    return dec;
  }

  // Duración de cada cuadro. Los navegadores muestran a 100 ms los cuadros de GIF que dicen durar
  // 10 ms o menos (muchos GIF viejos dicen 0); aquí se hace lo mismo para que se vea igual.
  async function probeAnimation(file) {
    if (animCache.has(file)) return animCache.get(file);
    const dec = await openDecoder(file);
    try {
      const track = dec.tracks.selectedTrack;
      const n = track ? track.frameCount : 1;
      const durs = [];
      let width = 0, height = 0;
      for (let i = 0; i < n; i++) {
        const { image } = await dec.decode({ frameIndex: i });
        if (!i) { width = image.displayWidth; height = image.displayHeight; }
        const ms = image.duration != null ? image.duration / 1000 : 0;
        durs.push(ms > 10 ? ms : 100);
        image.close();
      }
      const info = { frames: n, durs, duration: n > 1 ? durs.reduce((a, b) => a + b, 0) / 1000 : 0, width, height, animated: n > 1 };
      animCache.set(file, info);
      return info;
    } finally {
      dec.close();
    }
  }

  // Captura un GIF a fps fijo durante dur segundos (si dur supera al GIF, este se repite).
  async function captureAnimation(file, dur, fps, side, mode, onProgress, signal) {
    const t0 = performance.now();
    const info = await probeAnimation(file);
    const ends = [];
    let acc = 0;
    for (const d of info.durs) { acc += d; ends.push(acc); }
    const total = acc || 1;
    const n = Math.max(1, Math.round(dur * fps));
    const want = [];
    for (let i = 0; i < n; i++) {
      const t = (((i + 0.5) * 1000) / fps) % total;
      let k = 0;
      while (k < ends.length - 1 && ends[k] <= t) k++;
      want.push(k);
    }
    const needed = [...new Set(want)].sort((a, b) => a - b);
    const snap = makeSnapper(side, mode);
    const byIndex = new Map();
    const dec = await openDecoder(file);
    try {
      for (let j = 0; j < needed.length; j++) {
        checkAbort(signal);
        const { image } = await dec.decode({ frameIndex: needed[j] });
        const s = snap(image);
        image.close();
        byIndex.set(needed[j], { bmp: await s.bmpPromise, fp: s.fp });
        if (onProgress && (j % 5 === 0 || j === needed.length - 1)) onProgress(T("conv.readingGif", { cur: j + 1, total: needed.length }), (j + 1) / needed.length);
      }
    } finally {
      dec.close();
    }
    const frames = want.map((k) => byIndex.get(k));
    log("info", "gif:cuadros", { cuadrosGif: info.frames, usados: needed.length, cuadros: frames.length, fpsCaptura: fps, ladoCaptura: side, duracionGif: info.duration, ms: Math.round(performance.now() - t0) });
    return frames;
  }

  // Imagen fija (JPG, PNG, WebP…). En un GIF se toma el primer cuadro.
  async function probeImage(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (e) { throw new Error(T("conv.readImgErr", { msg: e && e.message ? e.message : e })); }
    const out = { width: bmp.width, height: bmp.height, animated: false };
    bmp.close();
    if (isAnimationFile(file) && typeof ImageDecoder !== "undefined") {
      try { out.animated = (await probeAnimation(file)).animated; } catch (e) { /* se usa como imagen fija */ }
    }
    return out;
  }

  async function captureImage(file, side, mode) {
    const bmp = await createImageBitmap(file);
    try {
      const s = makeSnapper(side, mode)(bmp);
      return { bmp: await s.bmpPromise, fp: s.fp };
    } finally {
      bmp.close();
    }
  }

  // Línea de tiempo del sticker: los cuadros capturados (que cubren capDur) se reparten en dur
  // segundos. Si dur es mayor, la animación se repite ("repetir") o se queda en su último cuadro.
  function fitTimeline(captured, capDur, dur, fps, fit) {
    const n = Math.max(1, Math.round(dur * fps));
    if (n === captured.length) return captured;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / fps;
      const tv = fit === "repetir" ? t % capDur : Math.min(t, capDur);
      out[i] = captured[Math.max(0, Math.min(captured.length - 1, Math.floor(tv * fps)))];
    }
    return out;
  }

  // ---------------------------------------------------------------- WebP
  function readChunks(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (tag(0) !== "RIFF" || tag(8) !== "WEBP") throw new Error(T("conv.invalidWebp"));
    const chunks = [];
    let i = 12;
    while (i + 8 <= bytes.length) {
      const fourcc = tag(i);
      const size = dv.getUint32(i + 4, true);
      chunks.push({ fourcc, data: bytes.subarray(i + 8, i + 8 + size) });
      i += 8 + size + (size & 1);
    }
    return chunks;
  }

  function chunk(fourcc, data) {
    const pad = data.length & 1;
    const out = new Uint8Array(8 + data.length + pad);
    out.set(te.encode(fourcc), 0);
    new DataView(out.buffer).setUint32(4, data.length, true);
    out.set(data, 8);
    return out;
  }

  function concat(parts) {
    const len = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }

  function u24(arr, off, v) { arr[off] = v & 255; arr[off + 1] = (v >> 8) & 255; arr[off + 2] = (v >> 16) & 255; }

  // Limitar las tareas en vuelo: cada una tiene su propio lienzo y conserva
  // su posición en el resultado aunque convertToBlob termine fuera de orden.
  async function encodeBatch(items, side, signal, encode) {
    const results = new Array(items.length);
    const lanes = Math.min(items.length, 6, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
    let next = 0;
    async function run() {
      const canvas = new OffscreenCanvas(side, side);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      while (next < items.length) {
        checkAbort(signal);
        const i = next++;
        results[i] = await encode(items[i], i, canvas, ctx);
      }
    }
    await Promise.all(Array.from({ length: lanes }, run));
    return results;
  }

  // Codifica un cuadro como WebP estático y devuelve los sub-chunks de imagen (ALPH + VP8 / VP8L).
  async function encodeStaticFrame(bitmap, quality, canvas, ctx, levels, smooth, rect = null) {
    let output = canvas;
    if (rect && !smooth && !levels && bitmap.width === canvas.width) {
      // Si no hay filtros ni cambio de escala, basta con dibujar el parche.
      output = new OffscreenCanvas(rect.w, rect.h);
      output.getContext("2d", { willReadFrequently: true }).drawImage(bitmap, -rect.x, -rect.y);
    } else {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (smooth) ctx.filter = "blur(" + (smooth === true ? 0.65 : smooth) + "px)";
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (smooth) ctx.filter = "none";
      // Mismo tratamiento después de escalar tanto en la muestra como en el WebP final.
      if (levels) {
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const step = 255 / (levels - 1);
        const data = pixels.data;
        for (let i = 0; i < data.length; i += 4) {
          for (let j = i; j < i + 3; j++) data[j] = Math.round(data[j] / step) * step;
        }
        ctx.putImageData(pixels, 0, 0);
      }
      if (rect) {
        output = new OffscreenCanvas(rect.w, rect.h);
        output.getContext("2d", { willReadFrequently: true }).drawImage(canvas, -rect.x, -rect.y);
      }
    }
    const blob = await output.convertToBlob({ type: "image/webp", quality });
    if (blob.type !== "image/webp") throw new Error(T("conv.noWebpSupport", { type: blob.type }));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const parts = readChunks(bytes).filter((c) => c.fourcc === "ALPH" || c.fourcc === "VP8 " || c.fourcc === "VP8L");
    if (!parts.some((c) => c.fourcc === "VP8 " || c.fourcc === "VP8L")) throw new Error(T("conv.webpNoData"));
    const payload = concat(parts.map((c) => chunk(c.fourcc, c.data)));
    const hasAlpha = parts.some((c) => c.fourcc === "ALPH" || c.fourcc === "VP8L");
    return { payload, hasAlpha, rect };
  }

  function buildAnimatedWebp(frames, exif, side = SIDE) {
    // frames: [{payload, hasAlpha, durationMs}]
    const anyAlpha = frames.some((f) => f.hasAlpha);
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x02 | (anyAlpha ? 0x10 : 0) | (exif ? 0x08 : 0); // animación, alfa, EXIF
    u24(vp8x, 4, side - 1);
    u24(vp8x, 7, side - 1);
    const anim = new Uint8Array(6); // color de fondo 0 (transparente), bucle infinito
    const parts = [chunk("VP8X", vp8x), chunk("ANIM", anim)];
    for (const f of frames) {
      const hdr = new Uint8Array(16);
      const { x, y, w, h } = f.rect || { x: 0, y: 0, w: side, h: side };
      u24(hdr, 0, x / 2); u24(hdr, 3, y / 2);
      u24(hdr, 6, w - 1); u24(hdr, 9, h - 1);
      u24(hdr, 12, Math.max(1, Math.min(0xffffff, f.durationMs)));
      hdr[15] = 0x02; // sin mezcla (cada cuadro reemplaza al anterior), sin descarte
      parts.push(chunk("ANMF", concat([hdr, f.payload])));
    }
    if (exif) parts.push(chunk("EXIF", exif));
    const body = concat(parts);
    const riff = new Uint8Array(12);
    riff.set(te.encode("RIFF"), 0);
    new DataView(riff.buffer).setUint32(4, 4 + body.length, true);
    riff.set(te.encode("WEBP"), 8);
    return concat([riff, body]);
  }

  // WebP fijo (un solo cuadro, sin animación) con los metadatos de WhatsApp.
  function buildStillWebp(frame, exif, side = SIDE) {
    const vp8x = new Uint8Array(10);
    vp8x[0] = (frame.hasAlpha ? 0x10 : 0) | (exif ? 0x08 : 0);
    u24(vp8x, 4, side - 1);
    u24(vp8x, 7, side - 1);
    const body = concat([chunk("VP8X", vp8x), frame.payload].concat(exif ? [chunk("EXIF", exif)] : []));
    const riff = new Uint8Array(12);
    riff.set(te.encode("RIFF"), 0);
    new DataView(riff.buffer).setUint32(4, 4 + body.length, true);
    riff.set(te.encode("WEBP"), 8);
    return concat([riff, body]);
  }

  function exifWhatsApp(meta) {
    // Bloque TIFF big-endian con un único tag 0x5741 ("WA") que contiene el JSON (igual que WhatsApp).
    const js = te.encode(JSON.stringify(meta));
    const out = new Uint8Array(26 + js.length);
    const dv = new DataView(out.buffer);
    out.set([0x4d, 0x4d, 0x00, 0x2a], 0);
    dv.setUint32(4, 8);
    dv.setUint16(8, 1);
    dv.setUint16(10, 0x5741);
    dv.setUint16(12, 7);
    dv.setUint32(14, js.length);
    dv.setUint32(18, 26);
    dv.setUint32(22, 0);
    out.set(js, 26);
    return out;
  }

  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // Elige qué cuadros capturados usar para un fps y cuánto dura cada uno.
  function plan(nCaptured, dur, fps, captureFps) {
    const totalMs = Math.round(dur * 1000);
    const count = Math.max(1, Math.round(dur * fps));
    const out = [];
    for (let k = 0; k < count; k++) {
      const startMs = Math.round((k * 1000) / fps);
      const endMs = k === count - 1 ? totalMs : Math.min(totalMs, Math.round(((k + 1) * 1000) / fps));
      const idx = Math.min(nCaptured - 1, Math.round((k * captureFps) / fps));
      out.push({ idx, durationMs: Math.max(1, endMs - startMs) });
    }
    return out;
  }

  // La huella RGBA de 32 × 32 evita leer el lienzo completo para cada
  // combinación. Se conserva la referencia fuera del parche para acumular
  // cambios lentos, y se refresca la imagen completa cada segundo.
  function motionPlan(frames, dur, fps, captureFps, profile) {
    const steps = plan(frames.length, dur, fps, captureFps);
    const threshold = PROFILES[profile].threshold;
    const fixed = profile === "fluid" && fps === 60;
    const out = [];
    let ref, elapsed = 0;
    // En 60 FPS la huella pequeña no basta para decidir si el cuadro se repite.
    let compare;
    function identical(a, b) {
      if (a === b) return true;
      const side = a.bmp.width;
      compare ||= new OffscreenCanvas(side, side).getContext("2d", { willReadFrequently: true });
      const read = (frame) => {
        compare.clearRect(0, 0, side, side);
        compare.drawImage(frame.bmp, 0, 0);
        return compare.getImageData(0, 0, side, side).data;
      };
      return sameBytes(read(a), read(b));
    }
    for (const step of steps) {
      const fp = frames[step.idx].fp;
      if (!ref || (threshold && elapsed >= 1000)) {
        ref = fp.slice();
        elapsed = step.durationMs;
        out.push(step);
        continue;
      }
      elapsed += step.durationMs;
      const prev = out[out.length - 1];
      if (!threshold) {
        if (sameBytes(fp, ref)) prev.durationMs += step.durationMs;
        else { out.push(step); ref = fp.slice(); }
        continue;
      }
      let left = 32, top = 32, right = -1, bottom = -1;
      for (let i = 0; i < fp.length; i += 4) {
        if (Math.abs(fp[i] - ref[i]) <= threshold && Math.abs(fp[i+1] - ref[i+1]) <= threshold &&
            Math.abs(fp[i+2] - ref[i+2]) <= threshold && fp[i+3] === ref[i+3]) continue;
        const x = (i >> 2) & 31, y = i >> 7;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
      if (right < 0 && !fixed) { prev.durationMs += step.durationMs; continue; }
      // Un cuadro idéntico reutiliza el mismo parche para no introducir parpadeos.
      if (fixed && sameBytes(fp, frames[prev.idx].fp) && identical(frames[step.idx], frames[prev.idx])) {
        step.repeat = true;
        out.push(step);
        continue;
      }
      if (right >= 0) {
        const x = Math.max(0, left - 1), y = Math.max(0, top - 1);
        const endX = Math.min(32, right + 2), endY = Math.min(32, bottom + 2);
        if ((endX - x) * (endY - y) < 910) {
          step.box = { x, y, endX, endY };
          for (let row = y; row < endY; row++) {
            const start = row * 128 + x * 4;
            ref.set(fp.subarray(start, row * 128 + endX * 4), start);
          }
        } else ref.set(fp);
      } else ref.set(fp);
      out.push(step);
    }
    return out;
  }

  // Para vídeo a 512 px: detectar desplazamientos pequeños sin incluir en
  // cada parche los márgenes transparentes de un vídeo panorámico.
  async function highResPlan(frames, dur, fps, captureFps, signal, trimPadding) {
    const steps = plan(frames.length, dur, fps, captureFps);
    const size = 128;
    const ctx = new OffscreenCanvas(size, size).getContext("2d", { willReadFrequently: true });
    // En vídeo el encuadre es fijo. En GIF el alfa puede cambiar entre cuadros.
    let left = 0, top = 0, endX = size, endY = size;
    if (trimPadding) {
      const first = frames[0].bmp;
      const side = first.width;
      const source = new OffscreenCanvas(side, side).getContext("2d");
      source.drawImage(first, 0, 0);
      const rgba = source.getImageData(0, 0, side, side).data;
      const mid = Math.floor(side / 2);
      let x = 0, y = 0;
      while (x < mid && !rgba[(mid * side + x) * 4 + 3]) x++;
      while (y < mid && !rgba[(y * side + mid) * 4 + 3]) y++;
      if (x < mid && y < mid) {
        left = Math.floor(x * size / side);
        top = Math.floor(y * size / side);
        endX -= left; endY -= top;
      }
    }
    let ref, previous;
    for (let k = 0; k < steps.length; k++) {
      if (k && k % 60 === 0) await sleep(0);
      checkAbort(signal);
      const step = steps[k];
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(frames[step.idx].bmp, 0, 0, size, size);
      const pixels = ctx.getImageData(0, 0, size, size).data;
      if (k % fps === 0) {
        ref = pixels.slice();
        previous = pixels;
        continue;
      }
      let peak = 0;
      for (let i = 0; i < pixels.length; i++) peak = Math.max(peak, Math.abs(pixels[i] - previous[i]));
      previous = pixels;
      if (!peak) {
        step.repeat = true;
        continue;
      }
      // En un plano casi quieto se conserva la zona con el cambio más visible.
      const threshold = Math.min(20, Math.floor(peak * 0.72));
      let x = size, y = size, right = 0, bottom = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - ref[i]) <= threshold && Math.abs(pixels[i+1] - ref[i+1]) <= threshold &&
            Math.abs(pixels[i+2] - ref[i+2]) <= threshold && pixels[i+3] === ref[i+3]) continue;
        const col = (i >> 2) & 127, row = i >> 9;
        x = Math.min(x, col); y = Math.min(y, row);
        right = Math.max(right, col + 1); bottom = Math.max(bottom, row + 1);
      }
      if (!right) { step.repeat = true; continue; }
      x = Math.max(left, x - 1); y = Math.max(top, y - 1);
      right = Math.min(endX, right + 1); bottom = Math.min(endY, bottom + 1);
      // Si cambia el área visible (p. ej. vídeo con alfa), volver al cuadro completo.
      if (x >= right || y >= bottom) { ref.set(pixels); continue; }
      step.box = { x: x / 4, y: y / 4, endX: right / 4, endY: bottom / 4 };
      for (let row = y; row < bottom; row++) {
        const start = (row * size + x) * 4;
        ref.set(pixels.subarray(start, (row * size + right) * 4), start);
      }
    }
    return steps;
  }


  // Una repetición cuesta los mismos bytes que su parche anterior. La muestra
  // puede compartir ese parche, pero cada intervalo conserva su propia duración.
  function samplingTimeline(steps) {
    const sample = steps.slice();
    for (let i = 1; i < steps.length; i++) {
      if (steps[i].repeat) sample[i] = sample[i - 1];
    }
    return sample;
  }

  function pixelRect(box, side) {
    if (!box) return null;
    // ANMF almacena las coordenadas del origen en unidades de dos píxeles.
    const x = 2 * Math.floor(box.x * side / 64), y = 2 * Math.floor(box.y * side / 64);
    return { x, y, w: Math.ceil(box.endX * side / 32) - x, h: Math.ceil(box.endY * side / 32) - y };
  }

  // Codifica el sticker para un lado y fps dados. Empieza con la calidad del lado y la baja
  // solo si hace falta para no pasar de 1 MB.
  async function encodeWebp(an, side, fps, exifMeta, { onProgress, signal, syncMs = 0, still = false }) {
    const { frames, dur, captureFps } = an;
    const profile = an.profile || "balanced";
    const hd = fps === 60 && an.hdPlan;
    const p = hd || motionPlan(frames, dur, fps, captureFps, profile);
    const qStart = Q_BY_SIDE[side] || 0.5;
    const min = PROFILES[profile].min;
    const qList = [];
    // Evita procesar cientos de cuadros a calidades que la muestra descarta.
    for (let q = qStart; q > min + 1e-6; q -= 0.05) {
      const rounded = +q.toFixed(2);
      const estimate = (sampleAvg(an, side, rounded) + 24) * p.length;
      if (estimate < MAX_STICKER_BYTES * 1.04) qList.push(rounded);
    }
    // Reservar algo de calidad para cuadros de referencia y parches pequeños.
    // Si no cabe, reintentar sin esa reserva manteniendo el número de cuadros.
    if (hd && (sampleAvg(an, side, 0.01) + 24) * p.length < MAX_STICKER_BYTES * 1.04) qList.push(0.01);
    qList.push(min);
    const boostIndex = hd ? qList.length - 1 : -1;
    if (hd) qList.push(min);
    const attempts = [];
    let best = null;
    for (let i = 0; i < qList.length; i++) {
      const q = qList[i];
      // Con la muestra del análisis se salta directo a una calidad que probablemente quepa.
      if (best && an.sampleBytes && i < qList.length - 1 && i !== boostIndex) {
        const ratio = sampleAvg(an, side, q) / sampleAvg(an, side, best.q);
        if (ratio > 0 && best.bytes.length * ratio > MAX_STICKER_BYTES * 0.98) { attempts.push({ q, saltado: true, previsto: Math.round(best.bytes.length * ratio) }); continue; }
      }
      const cache = new Map();
      let done = 0;
      const encoded = await encodeBatch(p, side, signal, async (step, k, canvas, ctx) => {
        if (step.repeat) { done++; return null; }
        const f = frames[step.idx];
        const rect = pixelRect(step.box, side);
        const quality = i !== boostIndex ? q : k % fps === 0 ? 0.30 :
          rect && rect.w * rect.h < 40000 ? 0.08 : q;
        let pending = !rect && cache.get(f);
        if (!pending) {
          pending = encodeStaticFrame(f.bmp, quality, canvas, ctx, an.levels, an.smooth, rect);
          if (!rect) cache.set(f, pending);
        }
        const enc = await pending;
        if (++done % 10 === 0 && onProgress) onProgress(T("conv.encoding", {
          side, fps, q: Math.round(q * 100), cur: done, total: p.length,
        }), done / p.length);
        return enc;
      });
      const out = [];
      for (let k = 0; k < p.length; k++) {
        const { durationMs } = p[k];
        const prev = out[out.length - 1];
        const enc = encoded[k] || prev;
        if (fps !== 60 && prev && !enc.rect && !prev.rect && sameBytes(prev.payload, enc.payload)) prev.durationMs += durationMs;
        else out.push({ ...enc, durationMs });
      }
      // Compensación de desfase: el primer cuadro se muestra syncMs más, para que la imagen espere al audio.
      if (syncMs > 0 && !still) out[0] = { ...out[0], durationMs: out[0].durationMs + syncMs };
      const bytes = still ? buildStillWebp(out[0], exifWhatsApp(exifMeta), side) : buildAnimatedWebp(out, exifWhatsApp(exifMeta), side);
      attempts.push({ q, bytes: bytes.length, cuadros: out.length });
      best = { bytes, side, fps, q, variableQuality: i === boostIndex, frames: out.length };
      if (bytes.length <= MAX_STICKER_BYTES) break;
    }
    log("info", "webp:intentos", { side, fps, intentos: attempts });
    if (!best || best.bytes.length > MAX_STICKER_BYTES) {
      throw new Error(T("conv.tooBig", { kb: Math.round(best.bytes.length / 1000) }));
    }
    return best;
  }

  function sampleAvg(an, side, q) {
    const m = an.sampleBytes && an.sampleBytes[side];
    if (!m) return 0;
    if (m[q] != null) return m[q];
    // Interpolación lineal entre las calidades medidas.
    const qs = Object.keys(m).map(Number).sort((x, y) => x - y);
    if (q <= qs[0]) return m[qs[0]];
    if (q >= qs[qs.length - 1]) return m[qs[qs.length - 1]];
    for (let i = 0; i < qs.length - 1; i++) if (q >= qs[i] && q <= qs[i + 1]) {
      const t = (q - qs[i]) / (qs[i + 1] - qs[i]);
      return m[qs[i]] + t * (m[qs[i + 1]] - m[qs[i]]);
    }
    return 0;
  }

  // ---------------------------------------------------------------- audio
  // El audio decodificado se guarda por archivo: la forma de onda y la creación no lo decodifican dos veces.
  const audioCache = new WeakMap();
  function decodeAudioFile(file) {
    if (!audioCache.has(file)) {
      const p = (async () => {
        const buf = await file.arrayBuffer();
        try {
          const dctx = new OfflineAudioContext(1, SAMPLE_RATE, SAMPLE_RATE);
          return await dctx.decodeAudioData(buf);
        } catch (e) {
          const err = new Error(T("conv.audioReadErr", { msg: e && e.message ? e.message : e }));
          err.cause = e;
          throw err;
        }
      })();
      p.catch(() => audioCache.delete(file));
      audioCache.set(file, p);
    }
    return audioCache.get(file);
  }

  // Duración y forma de onda (picos por tramo) de un archivo de audio o de video.
  async function probeAudio(file, buckets = 1200) {
    const d = await decodeAudioFile(file);
    const chans = Array.from({ length: d.numberOfChannels }, (_, c) => d.getChannelData(c));
    const per = Math.max(1, Math.floor(d.length / buckets));
    const peaks = new Float32Array(Math.ceil(d.length / per));
    let max = 0;
    for (let b = 0; b < peaks.length; b++) {
      let p = 0;
      const end = Math.min(d.length, (b + 1) * per);
      for (const ch of chans) for (let i = b * per; i < end; i += 4) { const a = Math.abs(ch[i]); if (a > p) p = a; }
      peaks[b] = p;
      if (p > max) max = p;
    }
    return { duration: d.duration, channels: d.numberOfChannels, peaks, peakMax: max };
  }

  // Devuelve un Float32Array por canal: 1 (mono, lo habitual) o 2 si se pide estéreo y el original lo es.
  async function extractAudio(file, start, dur, fadeMs = 0, stereo = false) {
    const decoded = await decodeAudioFile(file);
    if (decoded.duration < start + 0.05) throw new Error(T("conv.audioShort", { dur: decoded.duration.toFixed(2), start: start.toFixed(2) }));
    const len = Math.max(1, Math.round(dur * SAMPLE_RATE));
    const channels = stereo && decoded.numberOfChannels >= 2 ? 2 : 1;
    const octx = new OfflineAudioContext(channels, len, SAMPLE_RATE);
    const src = octx.createBufferSource();
    src.buffer = decoded;
    src.connect(octx.destination); // 1 canal: mezcla a mono; 2: estéreo (5.1 y similares se reducen a estéreo)
    src.start(0, start, dur);
    const rendered = await octx.startRendering();
    const chans = Array.from({ length: channels }, (_, c) => rendered.getChannelData(c));
    // Fundido muy corto en los bordes: un corte a mitad de una onda suena como un "clic".
    if (fadeMs > 0) {
      for (const pcm of chans) {
        const f = Math.min(Math.floor(pcm.length / 2), Math.round((fadeMs / 1000) * SAMPLE_RATE));
        for (let i = 0; i < f; i++) { const g = i / f; pcm[i] *= g; pcm[pcm.length - 1 - i] *= g; }
      }
    }
    let peak = 0, sumsq = 0;
    for (const pcm of chans) for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; sumsq += pcm[i] * pcm[i]; }
    const rms = Math.sqrt(sumsq / (len * channels));
    log("info", "audio:pcm", { canalesOriginales: decoded.numberOfChannels, canales: channels, rateOriginal: decoded.sampleRate, duracionAudio: decoded.duration, muestras: len, pico: +peak.toFixed(4), rms: +rms.toFixed(4) });
    if (peak < 0.0005) log("warn", "audio:silencio", "El tramo elegido parece no tener sonido");
    return chans;
  }

  async function encodeOpus(chans, bitrate = 32000) {
    if (typeof AudioEncoder === "undefined") throw new Error(T("conv.noAudioEncoder"));
    const nch = chans.length;
    const base = { codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: nch, bitrate };
    // Mono: el modo de voz, como los stickers de WhatsApp. Estéreo: el modo de música, que conserva más detalle.
    const opus = nch === 2 ? { frameDuration: 20000, complexity: 10, application: "audio", signal: "music" }
      : { frameDuration: 20000, complexity: 10, application: "voip", signal: "voice" };
    const candidates = [
      { ...base, bitrateMode: "variable", opus },
      { ...base, bitrateMode: "variable", opus: { frameDuration: 20000 } },
      base,
    ];
    let config = null;
    for (const c of candidates) {
      try { if ((await AudioEncoder.isConfigSupported(c)).supported) { config = c; break; } } catch (e) { /* probar siguiente */ }
    }
    if (!config) throw new Error(T("conv.noOpus"));
    const packets = [];
    let description = null;
    let encError = null;
    const enc = new AudioEncoder({
      output: (chunkOut, meta) => {
        const b = new Uint8Array(chunkOut.byteLength);
        chunkOut.copyTo(b);
        packets.push(b);
        if (!description && meta && meta.decoderConfig && meta.decoderConfig.description) {
          const d = meta.decoderConfig.description;
          description = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        }
      },
      error: (e) => { encError = e; },
    });
    enc.configure(config);
    const BLOCK = 960 * 50;
    const total = chans[0].length;
    for (let i = 0; i < total; i += BLOCK) {
      const n = Math.min(BLOCK, total - i);
      const data = new Float32Array(n * nch); // planar: todo el canal 0, luego todo el canal 1
      chans.forEach((pcm, c) => data.set(pcm.subarray(i, i + n), c * n));
      const ad = new AudioData({ format: "f32-planar", sampleRate: SAMPLE_RATE, numberOfFrames: n, numberOfChannels: nch, timestamp: Math.round((i / SAMPLE_RATE) * 1e6), data });
      enc.encode(ad);
      ad.close();
    }
    await enc.flush();
    enc.close();
    if (encError) throw encError;
    let preSkip = 312;
    if (description && description.length >= 12 && String.fromCharCode(...description.subarray(0, 8)) === "OpusHead") {
      preSkip = description[10] | (description[11] << 8);
    }
    return { packets, preSkip, config };
  }

  // Ogg (RFC 3533) + encapsulado Opus (RFC 7845)
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      t[i] = r >>> 0;
    }
    return t;
  })();
  function oggCrc(bytes) {
    let c = 0;
    for (let i = 0; i < bytes.length; i++) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
    return c >>> 0;
  }
  function oggPage(headerType, granule, serial, seq, packetList) {
    const lacing = [];
    for (const p of packetList) {
      let len = p.length;
      while (len >= 255) { lacing.push(255); len -= 255; }
      lacing.push(len);
    }
    if (lacing.length > 255) throw new Error(T("conv.oggSegments"));
    const dataLen = packetList.reduce((a, p) => a + p.length, 0);
    const page = new Uint8Array(27 + lacing.length + dataLen);
    const dv = new DataView(page.buffer);
    page.set(te.encode("OggS"), 0);
    page[4] = 0;
    page[5] = headerType;
    dv.setBigInt64(6, BigInt(granule), true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq, true);
    dv.setUint32(22, 0, true);
    page[26] = lacing.length;
    page.set(lacing, 27);
    let o = 27 + lacing.length;
    for (const p of packetList) { page.set(p, o); o += p.length; }
    dv.setUint32(22, oggCrc(page), true);
    return page;
  }
  function buildOggOpus(packets, preSkip, totalSamples, channels = 1) {
    const serial = (Math.random() * 0xffffffff) >>> 0;
    const head = new Uint8Array(19);
    head.set(te.encode("OpusHead"), 0);
    head[8] = 1; head[9] = channels; // versión 1; canales (familia de mapeo 0: 1 o 2)
    new DataView(head.buffer).setUint16(10, preSkip, true);
    new DataView(head.buffer).setUint32(12, SAMPLE_RATE, true);
    const vendor = te.encode("WAAudioStickers");
    const tags = new Uint8Array(8 + 4 + vendor.length + 4);
    tags.set(te.encode("OpusTags"), 0);
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);
    const pages = [oggPage(0x02, 0, serial, 0, [head]), oggPage(0x00, 0, serial, 1, [tags])];
    // El retardo de Opus solo se suma al final. Las páginas intermedias cuentan muestras codificadas.
    const finalGranule = preSkip + totalSamples;
    const PER_PAGE = 50; // ~1 s por página con cuadros de 20 ms
    let seq = 2;
    for (let i = 0; i < packets.length; i += PER_PAGE) {
      const group = packets.slice(i, i + PER_PAGE);
      const last = i + PER_PAGE >= packets.length;
      const granule = last ? finalGranule : Math.min(finalGranule, (i + group.length) * 960);
      pages.push(oggPage(last ? 0x04 : 0x00, granule, serial, seq++, group));
    }
    return concat(pages);
  }

  async function sha256b64(bytes) {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let s = "";
    for (const b of h) s += String.fromCharCode(b);
    return btoa(s);
  }

  async function verifyOgg(bytes) {
    try {
      const ctx = new OfflineAudioContext(1, SAMPLE_RATE, SAMPLE_RATE);
      const buf = await ctx.decodeAudioData(bytes.slice().buffer);
      return { ok: true, duracion: +buf.duration.toFixed(3), canales: buf.numberOfChannels };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  }

  // ---------------------------------------------------------------- metadatos del sticker
  // WhatsApp muestra el nombre del paquete y el autor bajo el sticker. Los stickers con el mismo
  // paquete y autor comparten identificador (se calcula a partir de ambos) para agruparse.
  async function packIdFor(packName, publisher) {
    if (!packName && !publisher) return crypto.randomUUID();
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode("stickers-con-sonido|" + packName + "|" + publisher)));
    const x = Array.from(h.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
  }
  async function stickerMeta({ packName = "", publisher = "", soundSha }) {
    packName = String(packName || "").trim().slice(0, 128);
    publisher = String(publisher || "").trim().slice(0, 128);
    const meta = { "sticker-pack-id": await packIdFor(packName, publisher) };
    if (packName) meta["sticker-pack-name"] = packName;
    if (publisher) meta["sticker-pack-publisher"] = publisher;
    meta.emojis = ["🔊"];
    meta["sound-sha256"] = soundSha;
    return meta;
  }
  // Cambia los metadatos (EXIF) de un sticker ya creado sin volver a codificarlo.
  async function retagWebp(blob, { packName, publisher, soundSha }) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunks = readChunks(bytes).filter((c) => c.fourcc !== "EXIF");
    const vp8x = chunks.find((c) => c.fourcc === "VP8X");
    if (vp8x) { const d = new Uint8Array(vp8x.data); d[0] |= 0x08; vp8x.data = d; }
    const meta = await stickerMeta({ packName, publisher, soundSha });
    const body = concat([te.encode("WEBP")].concat(chunks.map((c) => chunk(c.fourcc, c.data)), [chunk("EXIF", exifWhatsApp(meta))]));
    const riff = new Uint8Array(8);
    riff.set(te.encode("RIFF"), 0);
    new DataView(riff.buffer).setUint32(4, body.length, true);
    return new Blob([concat([riff, body])], { type: "image/webp" });
  }

  // ---------------------------------------------------------------- API pública
  // Paso 1: captura el tramo una sola vez y estima cuánto pesaría cada combinación de
  // resolución y fps. Los cuadros quedan en memoria para crear el sticker sin recapturar.
  //
  // Fuentes:
  // - visual: { kind: "video" | "gif" | "image", file, start, dur }  (un GIF se usa completo: start 0)
  // - audio:  { file, start, dur }  (puede ser otro archivo; por defecto, el mismo video y tramo)
  // - fit, cuando la imagen y el audio duran distinto:
  //   "repetir"       el sticker dura lo que el audio y la animación se repite;
  //   "congelar"      el sticker dura lo que el audio y queda en el último cuadro;
  //   "independiente" cada uno conserva su duración (WhatsApp no exige que coincidan).
  // Si la animación es más larga que el audio, con "repetir"/"congelar" se corta al largo del audio.
  // Una imagen fija siempre dura lo que el audio.
  async function analyze({ priority = "auto", profile = "balanced", levels = 0, smooth = false, file, start = 0, duration, mode = "ajustar", visual, audio, fit = "repetir", onProgress, signal }) {
    if (!visual) visual = { kind: "video", file, start, dur: duration };
    if (!audio) audio = { file: visual.file, start: visual.start, dur: visual.dur };
    const prog = onProgress || (() => {});
    const t0 = performance.now();
    const vDur = visual.kind === "image" ? audio.dur : visual.dur;
    const dur = visual.kind === "image" || fit !== "independiente" ? audio.dur : vDur; // duración del sticker
    const capDur = Math.min(vDur, dur);                                                // lo que se captura
    const base = { file: visual.file, start: visual.start || 0, visual, audio, fit, dur, vDur, mode };

    if (visual.kind === "image") {
      // Un solo cuadro que dura todo el audio: no hay combinaciones de fps que elegir.
      log("info", "analizar:parametros", { tipo: "imagen", archivo: visual.file.name, bytes: visual.file.size, duracionAudio: audio.dur, modo: mode });
      prog(T("conv.readingImage"), 0.3);
      const f = await captureImage(visual.file, SIDE, mode);
      const cells = SIDES.map((side) => ({ side, fps: 1, estado: "ok", score: side }));
      const an = { ...base, frames: [f], captureFps: 1, captureSide: SIDE, distinct: { 1: 1 }, cells, auto: cells[0], ms: Math.round(performance.now() - t0) };
      prog(T("conv.imageReady"), 1);
      return an;
    }

    const config = PROFILES[profile];
    // Subir el suavizado solo cuando el presupuesto por cuadro se estrecha.
    const adaptive = profile === "long" || profile === "extreme";
    smooth = smooth || (adaptive && dur < 15 ? config.blur * 0.75 : config.blur);
    const highRate = profile === "fluid" || profile === "hd";
    const captureFps = highRate ? 60 : captureFpsFor(dur);
    const slots = Math.ceil(capDur * captureFps);
    const memory = profile === "hd" ? 1024 ** 3 : CAPTURE_MEM_BYTES;
    const captureSide = Math.max(64, Math.min(SIDE, Math.floor(Math.sqrt(memory / (4 * slots)))));
    log("info", "analizar:parametros", {
      tipo: visual.kind, archivo: visual.file.name, bytes: visual.file.size, inicio: visual.start || 0, duracionImagen: vDur,
      audioAparte: audio.file !== visual.file, duracionAudio: audio.dur, ajuste: fit, duracionSticker: dur, modo: mode, captureFps, captureSide,
    });
    const capProg = (t, f) => prog(t, f * 0.8);
    const captured = visual.kind === "gif"
      ? await captureAnimation(visual.file, capDur, captureFps, captureSide, mode, capProg, signal)
      : await captureFrames(visual.file, visual.start || 0, capDur, captureFps, captureSide, mode, capProg, signal, "saltos", visual.crop || null);
    const frames = fitTimeline(captured, capDur, dur, captureFps, fit);
    const sides = SIDES.filter((x) => x <= captureSide);
    const fpsList = FPS_LIST.filter((x) => x <= captureFps);
    // Cuadros distintos para cada fps (los repetidos se fusionan y casi no pesan).
    const distinct = {};
    const hdPlan = profile === "hd" ? await highResPlan(frames, dur, 60, captureFps, signal,
      visual.kind === "video" && !smooth) : null;
    let timeline;
    for (const f of fpsList) {
      checkAbort(signal);
      const steps = f === 60 && hdPlan ? hdPlan : motionPlan(frames, dur, f, captureFps, profile);
      distinct[f] = steps.length;
      if (f === captureFps) timeline = samplingTimeline(steps);
    }
    const M = Math.min(24, timeline.length);
    const sample = Array.from({ length: M }, (_, i) =>
      timeline[Math.floor((i + (i * 0.618) % 1) * timeline.length / M)]);
    const sampleBytes = {};
    let done = 0;
    for (const side of sides) {
      sampleBytes[side] = {};
      const qualities = new Set([Q_BY_SIDE[side], 0.25, config.min]);
      if (hdPlan && side === SIDE) qualities.add(0.01);
      for (const q of qualities) {
        const probes = hdPlan && side === SIDE && q === 0 && timeline.length > 120
          ? Array.from({ length: 120 }, (_, i) => timeline[Math.floor((i + (i * 0.618) % 1) * timeline.length / 120)])
          : sample;
        const sizes = await encodeBatch(probes, side, signal, async (step, i, canvas, ctx) => {
          const enc = await encodeStaticFrame(frames[step.idx].bmp, q, canvas, ctx, levels, smooth, pixelRect(step.box, side));
          return enc.payload.length;
        });
        sampleBytes[side][q] = sizes.reduce((sum, size) => sum + size, 0) / sizes.length;
      }
      prog(T("conv.calculating"), 0.8 + (0.2 * ++done) / sides.length);
    }
    const overhead = 32; // cabecera ANMF + chunk
    const cells = [];
    for (const side of SIDES) for (const fps of FPS_LIST) {
      if (!sampleBytes[side] || distinct[fps] == null) { cells.push({ side, fps, estado: "fuera" }); continue; }
      const n = distinct[fps];
      const est = (sampleBytes[side][Q_BY_SIDE[side]] + overhead) * n + 400;
      const estMin = (sampleBytes[side][config.min] + overhead) * n + 400;
      let target = est;
      for (let q = Q_BY_SIDE[side] - 0.05; target > MAX_STICKER_BYTES && q > config.min; q -= 0.05) {
        target = (sampleAvg({ sampleBytes }, side, q) + overhead) * n + 400;
      }
      if (target > MAX_STICKER_BYTES) target = estMin;
      const estado = est <= SAFE_BYTES ? "ok" : estMin <= MAX_STICKER_BYTES * 0.98 ? "baja" : "no";
      cells.push({ side, fps, est: Math.round(target), normal: Math.round(est), estMin: Math.round(estMin), estado, score: score(side, fps) });
    }
    const auto = recommend({ cells, profile }, priority);
    const an = { ...base, profile, hdPlan, levels, smooth, frames, captureFps, captureSide, sampleBytes, distinct, cells, auto, ms: Math.round(performance.now() - t0) };
    log("info", "analizar:resultado", {
      ms: an.ms, captureFps, captureSide, distintos: distinct, muestra: M,
      auto: auto && { side: auto.side, fps: auto.fps, est: auto.est, estado: auto.estado },
      caben: cells.filter((c) => c.estado === "ok").length, conMenosCalidad: cells.filter((c) => c.estado === "baja").length,
    });
    prog(T("conv.optionsReady"), 1);
    return an;
  }

  function recommend({ cells, profile }, priority = "auto") {
    const highRate = profile === "fluid" || profile === "hd";
    // Solo los perfiles de alta frecuencia priorizan 60 fps.
    const pick = (st, maxFps = Infinity) => cells.filter((c) => c.estado === st && c.fps <= maxFps).sort((x, y) => y.score - x.score)[0];
    const fluid = highRate && (cells.find((c) => c.fps === 60 && c.estMin <= (profile === "hd" ? 980000 : SAFE_BYTES))
      || cells.find((c) => c.fps === 60 && c.estado === "baja"));
    const candidates = cells.filter((c) => (c.estado === "ok" || c.estado === "baja") &&
      c.fps <= (highRate ? 60 : MAX_REC_FPS));
    const priorities = {
      pixels: (c) => c.side * 100 + c.fps,
      fps: (c) => c.fps * 1000 + c.side,
      detail: (c) => (c.estado === "ok" ? 1000 : 0) + c.side + Math.min(c.fps, 20) * 5,
    };
    const rank = priorities[priority];
    const preferred = rank && candidates.sort((a, b) => rank(b) - rank(a))[0];
    return preferred || fluid || pick("ok", MAX_REC_FPS) || pick("baja", MAX_REC_FPS) || pick("ok") || pick("baja") || null;
  }

  function release(an) {
    if (!an || !an.frames) return;
    for (const f of new Set(an.frames)) { try { f.bmp.close(); } catch (e) { /* ya cerrado */ } }
    an.frames = null;
    an.hdPlan = null;
  }

  // Tasa de bits y peso máximo del audio para una duración: baja en clips largos para no pasar de
  // 1 MB (límite de WhatsApp para el audio). En estéreo se usa el doble (unos 32 kbps por canal).
  function audioPlan(dur, channels = 1) {
    const [minBr, maxBr] = channels === 2 ? [24000, 64000] : [12000, 32000];
    const bitrate = Math.max(minBr, Math.min(maxBr, Math.floor((0.9 * MAX_AUDIO_BYTES * 8) / dur)));
    const bytes = Math.round((bitrate / 8) * dur);
    return { bitrate, bytes, fits: bytes <= 0.97 * MAX_AUDIO_BYTES, maxMinutes: Math.floor((0.9 * MAX_AUDIO_BYTES * 8) / minBr / 60) };
  }

  // Paso 2: codifica el audio y el sticker con la combinación elegida.
  async function create(an, { side, fps, syncMs = 0, still = false, stereo = false, audio = null, onProgress, signal, packName = "", publisher = "" }) {
    if (!an || !an.frames) throw new Error(T("conv.calcFirst"));
    syncMs = Math.max(0, Math.min(1000, Math.round(+syncMs || 0)));
    still = !!still && an.visual.kind === "image";
    const prog = onProgress || (() => {});
    const t0 = performance.now();
    const { dur } = an;
    // El audio puede cambiar después del análisis sin recalcular: con "independiente" no afecta a los cuadros.
    const A = audio || an.audio;
    if (an.visual.kind === "image" || an.fit !== "independiente") {
      if (Math.abs(A.dur - an.audio.dur) > 0.002) throw new Error(T("conv.audioChanged"));
    }
    const cell = an.cells.find((c) => c.side === side && c.fps === fps);
    log("info", "crear:parametros", { side, fps, compensacionMs: syncMs, estatico: still, estereo: !!stereo, estimado: cell && cell.est, estado: cell && cell.estado });

    prog(T("conv.extractingAudio"), 0);
    // Un audio aparte se corta donde el usuario quiera: se suaviza el corte para evitar clics.
    const pcm = await extractAudio(A.file, A.start, A.dur, A.file !== an.visual.file ? 8 : 0, stereo);
    const nch = pcm.length;
    const ap = audioPlan(A.dur, nch);
    const bitrate = ap.bitrate;
    if (!ap.fits) throw new Error(T("conv.audioTooLong", { sec: Math.round(A.dur), min: ap.maxMinutes }));
    checkAbort(signal);
    prog(T("conv.encodingAudio"), 0.05);
    const { packets, preSkip, config } = await encodeOpus(pcm, bitrate);
    const ogg = buildOggOpus(packets, preSkip, pcm[0].length, nch);
    if (ogg.length > MAX_AUDIO_BYTES) throw new Error(T("conv.audioTooBig", { kb: Math.round(ogg.length / 1000) }));
    const soundSha = await sha256b64(ogg);
    const oggCheck = await verifyOgg(ogg);
    log(oggCheck.ok ? "info" : "error", "audio:ogg", { bytes: ogg.length, paquetes: packets.length, preSkip, config, verificacion: oggCheck, soundSha256: soundSha });
    if (!oggCheck.ok) throw new Error(T("conv.audioUnplayable", { msg: oggCheck.error }));

    const exifMeta = await stickerMeta({ packName, publisher, soundSha });
    const w = await encodeWebp(an, side, fps, exifMeta, { onProgress: prog, signal, syncMs, still });
    const info = {
      tipo: an.visual.kind, ajuste: an.fit, perfil: an.profile || "balanced",
      duracion: dur, duracionAudio: A.dur, segundosAudio: Math.max(1, Math.round(A.dur)),
      fps: an.visual.kind === "image" ? null : w.fps, calidad: w.q, calidadVariable: w.variableQuality, lado: w.side, cuadros: w.frames, isAnimated: !still,
      compensacionMs: syncMs, webpBytes: w.bytes.length, estimado: cell && cell.est,
      oggBytes: ogg.length, audioKbps: Math.round(bitrate / 1000), canalesAudio: nch, soundSha256: soundSha, paquete: exifMeta["sticker-pack-name"] || "", autor: exifMeta["sticker-pack-publisher"] || "",
      msTotal: Math.round(performance.now() - t0),
    };
    log("info", "crear:resultado", info);
    prog(T("conv.done"), 1);
    return { webp: new Blob([w.bytes], { type: "image/webp" }), ogg: new Blob([ogg], { type: "audio/ogg; codecs=opus" }), info };
  }

  // Atajo (pruebas): analizar + elegir (automático o fijo) + crear.
  async function convert({ priority, profile, levels, smooth, file, start = 0, duration, mode = "ajustar", visual, audio, fit, still = false, stereo = false, syncMs = 0, side = "auto", fps = "auto", onProgress, signal }) {
    const an = await analyze({ priority, profile, levels, smooth, file, start, duration, mode, visual, audio, fit, onProgress, signal });
    try {
      let c = an.auto;
      if (side !== "auto" || fps !== "auto") {
        const ok = an.cells.filter((x) => (side === "auto" || x.side === +side) && (fps === "auto" || x.fps === +fps) && x.estado !== "no" && x.estado !== "fuera");
        c = ok.sort((x, y) => y.score - x.score)[0];
      }
      if (!c) throw new Error(T("conv.noComboFits"));
      const r = await create(an, { side: c.side, fps: c.fps, syncMs, still, stereo, onProgress, signal });
      r.analysis = { auto: an.auto, cells: an.cells, ms: an.ms, captureFps: an.captureFps, captureSide: an.captureSide };
      return r;
    } finally {
      release(an);
    }
  }

  // Comprobaciones del navegador para el diagnóstico.
  async function capabilities() {
    const out = { offscreenCanvas: typeof OffscreenCanvas !== "undefined", webCodecsAudio: typeof AudioEncoder !== "undefined" };
    try {
      const c = new OffscreenCanvas(4, 4);
      c.getContext("2d").fillRect(0, 0, 2, 2);
      const b = await c.convertToBlob({ type: "image/webp", quality: 0.5 });
      out.webpEncode = b.type;
    } catch (e) { out.webpEncode = "error: " + e.message; }
    if (out.webCodecsAudio) {
      try { out.opus = (await AudioEncoder.isConfigSupported({ codec: "opus", sampleRate: 48000, numberOfChannels: 1, bitrate: 32000 })).supported; } catch (e) { out.opus = "error: " + e.message; }
    }
    return out;
  }

  WAAS.convert = convert;
  WAAS.probeVideo = probeVideo;
  WAAS.probeAudio = probeAudio;
  WAAS.probeImage = probeImage;
  WAAS.probeAnimation = probeAnimation;
  WAAS.isAnimationFile = isAnimationFile;
  WAAS.capabilities = capabilities;
  WAAS.analyze = analyze;
  WAAS.recommend = recommend;
  WAAS.retagWebp = retagWebp;
  WAAS.create = create;
  WAAS.audioPlan = audioPlan;
  WAAS.release = release;
  WAAS.limits = { SIDE, MAX_STICKER_BYTES, MAX_AUDIO_BYTES, SIDES, FPS_LIST };
  WAAS._internals = { buildOggOpus, buildAnimatedWebp, buildStillWebp, fitTimeline, exifWhatsApp, readChunks, plan, motionPlan, highResPlan, samplingTimeline, pixelRect, sha256b64, score };
})();
