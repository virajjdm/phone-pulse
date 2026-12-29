// Phone Pulse: fingertip PPG from the phone camera, analysed in the browser.
// Camera frames -> mean red / green of the centre of each frame -> phone_core.py (Pyodide, in worker.js).
"use strict";

const APP_VERSION = "7.2";
const params = new URLSearchParams(location.search);

// Web-app URL of the Google Apps Script receiver (see README). Leave "" to keep readings on the phone only.
const UPLOAD_URL = params.get("upload") || "https://script.google.com/macros/s/AKfycbxMQYTBd3ROj_vZOQ1PLWSIA0fYB4CqL0kCDBPtJL4U0U-hM0nzsfgvE4PQDwTPn-d2ZQ/exec";
const PYODIDE_URL = params.get("pyodide") || "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/";

const CROP = 0.5;            // same centre crop as phone_ppg_trace.py
const CLIP_LEVEL = 250;      // red value treated as saturated
const SAMPLE_W = 160, SAMPLE_H = 120;
const SETTLE_S = 3;          // good live signal needed this long before recording starts by itself
const LIVE_KEEP_S = 8;
const MIN_RECORD_S = 15;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } };
const load = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };

function uuid() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  (window.crypto || {}).getRandomValues ? crypto.getRandomValues(b) : b.forEach((_, i) => { b[i] = Math.random() * 256; });
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// Name and device id are asked for / created once per phone and kept in this browser.
const profile = { name: load("pp_name"), device: load("pp_device") };
if (!profile.device) { profile.device = uuid(); store("pp_device", profile.device); }

function show(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
  window.scrollTo(0, 0);
}
function showStartError(text) {
  show("screen-start");
  const el = $("err-start");
  el.textContent = text;
  el.hidden = !text;
}

// ====================================================================
// Analysis engine (Pyodide in a worker)
// ====================================================================
const engine = { worker: null, ready: false, failed: null, status: "Loading…", waiters: [], pending: null };

function setPill(text, cls) {
  const p = $("engine-pill");
  p.textContent = "Engine: " + text;
  p.className = "pill" + (cls ? " " + cls : "");
}

function engineFail(text) {
  engine.failed = text;
  setPill("failed", "err");
  engine.waiters.splice(0).forEach((w) => w.rej(new Error(text)));
  if (engine.pending) { engine.pending.res(JSON.stringify({ ok: false, error: text })); engine.pending = null; }
}

function startEngine() {
  try {
    engine.worker = new Worker("worker.js?v=" + APP_VERSION);
  } catch (e) {
    engineFail(String(e));
    return;
  }
  engine.worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "status") {
      engine.status = m.text;
      setPill("loading…");
      if ($("screen-busy").classList.contains("active")) $("busy-text").textContent = m.text;
    } else if (m.type === "ready") {
      engine.ready = true;
      setPill("ready", "ok");
      engine.waiters.splice(0).forEach((w) => w.res());
    } else if (m.type === "fatal") {
      engineFail(m.text);
    } else if (m.type === "result") {
      const p = engine.pending;
      engine.pending = null;
      if (p) p.res(m.json);
    }
  };
  engine.worker.onerror = (e) => engineFail(e.message || "the analysis engine stopped");
  engine.worker.postMessage({ type: "init", indexURL: PYODIDE_URL, version: APP_VERSION });
}

function engineReady() {
  if (engine.ready) return Promise.resolve();
  if (engine.failed) return Promise.reject(new Error(engine.failed));
  return new Promise((res, rej) => engine.waiters.push({ res, rej }));
}

function runAnalysis(payload) {
  return new Promise((res) => {
    engine.pending = { res };
    engine.worker.postMessage(Object.assign({ type: "analyse" }, payload),
      [payload.ts.buffer, payload.red.buffer, payload.green.buffer, payload.clip.buffer]);
  });
}

// ====================================================================
// Frame sampling
// ====================================================================
const video = $("preview");
const sampler = document.createElement("canvas");
sampler.width = SAMPLE_W;
sampler.height = SAMPLE_H;
const sctx = sampler.getContext("2d", { willReadFrequently: true });
const hasVFC = "requestVideoFrameCallback" in HTMLVideoElement.prototype;

const rec = {
  mode: null, stream: null, track: null, torch: false, active: false, phase: "idle",
  duration: 60, name: "", meta: {}, data: null, live: null, goodSince: null, recStart: 0,
  lastPresented: null, dropped: 0, last: null, wakeLock: null, uiTimer: null, fileUrl: null,
};

function newData() { return { cap: [], media: [], now: [], r: [], g: [], c: [] }; }
function newLive() { return { t: [], r: [], g: [], c: [] }; }

function sampleVideo() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const cw = vw * CROP, ch = vh * CROP;
  sctx.drawImage(video, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, SAMPLE_W, SAMPLE_H);
  const d = sctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
  let r = 0, g = 0, c = 0;
  for (let i = 0; i < d.length; i += 4) {
    r += d[i];
    g += d[i + 1];
    if (d[i] >= CLIP_LEVEL) c++;
  }
  const n = d.length / 4;
  return { r: r / n, g: g / n, c: c / n };
}

function scheduleFrame() {
  if (!rec.active) return;
  if (hasVFC) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame((now) => onFrame(now, null));
}

function onFrame(now, md) {
  if (!rec.active) return;
  scheduleFrame();
  if (md && typeof md.presentedFrames === "number") {
    if (rec.lastPresented !== null && md.presentedFrames - rec.lastPresented > 1 && rec.phase === "recording") {
      rec.dropped += md.presentedFrames - rec.lastPresented - 1;
    }
    rec.lastPresented = md.presentedFrames;
  }
  const s = sampleVideo();
  if (!s) return;
  // Without requestVideoFrameCallback we are called every screen refresh; skip repeats of the same frame.
  if (!md && rec.last && s.r === rec.last.r && s.g === rec.last.g && s.c === rec.last.c) return;
  rec.last = s;

  const tNow = now / 1000;
  const L = rec.live;
  L.t.push(tNow); L.r.push(s.r); L.g.push(s.g); L.c.push(s.c);
  while (L.t.length && L.t[0] < tNow - LIVE_KEEP_S) { L.t.shift(); L.r.shift(); L.g.shift(); L.c.shift(); }

  if (rec.phase === "recording") {
    const D = rec.data;
    D.cap.push(md && typeof md.captureTime === "number" ? md.captureTime / 1000 : NaN);
    D.media.push(md && typeof md.mediaTime === "number" ? md.mediaTime
      : (rec.mode === "file" ? video.currentTime : NaN));
    D.now.push(tNow);
    D.r.push(s.r); D.g.push(s.g); D.c.push(s.c);
  }
}

// Best available frame times: file timestamps, camera capture time, stream time, or callback time.
function pickTimes(D) {
  const n = D.now.length;
  const span = (a) => a[a.length - 1] - a[0];
  const usable = (a) => {
    if (a.length < 2 || !a.every(Number.isFinite)) return false;
    for (let i = 1; i < a.length; i++) if (a[i] < a[i - 1]) return false;
    return span(a) > 0;
  };
  const plausible = (a) => rec.mode === "file" || Math.abs(span(a) / span(D.now) - 1) < 0.1;
  if (rec.mode === "file" && usable(D.media)) return { t: D.media, src: "video file timestamps" };
  if (usable(D.cap) && plausible(D.cap)) return { t: D.cap, src: "camera capture time" };
  if (usable(D.media) && plausible(D.media)) return { t: D.media, src: "stream media time" };
  return { t: D.now, src: n ? "frame callback time (less precise)" : "none" };
}

// ====================================================================
// Live signal quality (rough, only for guidance while recording)
// ====================================================================
function windowStart(t, seconds) {
  const tEnd = t[t.length - 1];
  let i = 0;
  while (i < t.length && t[i] < tEnd - seconds) i++;
  return i;
}

function mean(a, i0 = 0) {
  let s = 0;
  for (let i = i0; i < a.length; i++) s += a[i];
  return a.length > i0 ? s / (a.length - i0) : NaN;
}

function liveQuality() {
  const L = rec.live, n = L.t.length;
  if (n < 10) return null;
  const i0 = windowStart(L.t, 5);
  const span = L.t[n - 1] - L.t[i0];
  const mr = mean(L.r, i0), mg = mean(L.g, i0), mc = mean(L.c, i0);
  const finger = mr > 30 && mr > 1.6 * (mg + 1);
  const useGreen = mc > 0.1 && mg >= 10;
  const ch = useGreen ? L.g : L.r;
  const i1 = windowStart(L.t, 3);
  const fpsLive = (n - 1 - i1) / Math.max(1e-6, L.t[n - 1] - L.t[i1]);
  const out = { finger, saturated: mc > 0.1, useGreen, pulse: false, hr: null, moving: false, y: null, mr, fps: fpsLive };
  if (span < 2.5) return out;

  // even 30 Hz grid, inverted, minus a 1.2 s moving average
  const fs = 30, m = Math.floor(span * fs);
  const x = new Float64Array(m);
  let j = i0;
  for (let k = 0; k < m; k++) {
    const tk = L.t[i0] + k / fs;
    while (j < n - 2 && L.t[j + 1] < tk) j++;
    const a = L.t[j], b = L.t[j + 1];
    const w = b > a ? Math.min(1, Math.max(0, (tk - a) / (b - a))) : 0;
    x[k] = -(ch[j] * (1 - w) + ch[j + 1] * w);
  }
  const half = Math.round(0.6 * fs);
  const y = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    let s = 0, c = 0;
    for (let q = Math.max(0, k - half); q <= Math.min(m - 1, k + half); q++) { s += x[q]; c++; }
    y[k] = x[k] - s / c;
  }
  out.y = y;

  // movement: big brightness change within the last second
  const i2 = windowStart(L.t, 1);
  let lo = Infinity, hi = -Infinity;
  for (let i = i2; i < n; i++) { lo = Math.min(lo, ch[i]); hi = Math.max(hi, ch[i]); }
  out.moving = (hi - lo) > 0.08 * Math.max(1, mean(ch, i2));

  // autocorrelation over 0.33-1.5 s (40-180 bpm)
  const corr = [];
  for (let lag = Math.round(0.33 * fs); lag <= Math.round(1.5 * fs) && lag < m - fs; lag++) {
    let sxy = 0, sxx = 0, syy = 0;
    for (let k = 0; k + lag < m; k++) { sxy += y[k] * y[k + lag]; sxx += y[k] * y[k]; syy += y[k + lag] * y[k + lag]; }
    corr.push([lag, sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0]);
  }
  let best = 0;
  corr.forEach(([, c]) => { best = Math.max(best, c); });
  if (best >= 0.5) {
    for (let k = 1; k < corr.length - 1; k++) {
      const c = corr[k][1];
      if (c >= 0.85 * best && c >= corr[k - 1][1] && c >= corr[k + 1][1]) {
        out.hr = 60 * fs / corr[k][0];
        break;
      }
    }
  }
  out.pulse = finger && out.hr !== null && !out.moving;
  return out;
}

const ADJUST_MSG = ["Please keep your finger and pressure steady…",
                    "The app is adjusting the camera settings for the best data."];

function drawLive(q) {
  const cv = $("live-canvas");
  const { ctx, w, h } = prep(cv);
  if (rec.mode === "camera" && rec.phase !== "recording") {
    // no pulse trace until the camera settings are adjusted: the picture is still changing and the
    // trace would jump about
    ctx.fillStyle = "#5b6576";
    ctx.font = "14px system-ui, sans-serif";
    ctx.textAlign = "center";
    const lines = [];
    for (const para of ADJUST_MSG) {                       // wrap to the canvas width
      let line = "";
      for (const word of para.split(" ")) {
        const test = line ? line + " " + word : word;
        if (ctx.measureText(test).width > w - 20 && line) { lines.push(line); line = word; }
        else line = test;
      }
      lines.push(line);
    }
    const lh = 20, y0 = h / 2 - ((lines.length - 1) * lh) / 2 + 5;
    lines.forEach((ln, i) => ctx.fillText(ln, w / 2, y0 + i * lh));
    ctx.textAlign = "start";
    return;
  }
  ctx.fillStyle = "#9aa3b2";
  ctx.font = "12px system-ui, sans-serif";
  if (!q || !q.y) {
    ctx.fillText("Waiting for signal…", 10, 20);
    return;
  }
  const y = q.y;
  let lo = Infinity, hi = -Infinity;
  for (const v of y) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (!(hi > lo)) { hi = lo + 1; }
  ctx.strokeStyle = q.pulse ? "#1e8449" : "#b9770e";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let k = 0; k < y.length; k++) {
    const px = 6 + (k / (y.length - 1)) * (w - 12);
    const py = 8 + (1 - (y[k] - lo) / (hi - lo)) * (h - 16);
    if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py);
  }
  ctx.stroke();
  ctx.fillText("last 5 s", w - 56, 16);
}

function meanRedLast(seconds) {
  const L = rec.live;
  if (!L.t.length) return null;
  const i0 = windowStart(L.t, seconds);
  return mean(L.r, i0);
}

// ====================================================================
// Camera control
// ====================================================================
async function setTorch(on) {
  const tr = rec.track;
  try {
    const caps = tr.getCapabilities ? tr.getCapabilities() : {};
    if (!caps.torch) return false;
    await tr.applyConstraints({ advanced: [{ torch: on }] });
    return true;
  } catch (e) {
    return false;
  }
}

async function populateCameras() {
  try {
    const sel = $("sel-camera");
    const current = sel.value;
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    sel.innerHTML = '<option value="">Back camera (default)</option>';
    devs.forEach((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || ("Camera " + (i + 1));
      sel.appendChild(o);
    });
    sel.value = devs.some((d) => d.deviceId === current) ? current : "";
  } catch (e) { /* not important */ }
}

async function startCamera() {
  const fps = Number($("sel-fps").value);
  const devId = $("sel-camera").value;
  const v = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: fps } };
  if (devId) v.deviceId = { exact: devId };
  else v.facingMode = { ideal: "environment" };
  rec.stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false });
  rec.track = rec.stream.getVideoTracks()[0];
  rec.track.addEventListener("ended", () => abort("The camera stopped unexpectedly."));
  video.srcObject = rec.stream;
  video.muted = true;
  await video.play();
  rec.torch = await setTorch(true);
  if (!rec.torch) { await sleep(500); rec.torch = await setTorch(true); }
  populateCameras();
  const st = rec.track.getSettings ? rec.track.getSettings() : {};
  Object.assign(rec.meta, {
    camera: rec.track.label || "default",
    camera_resolution: `${st.width || "?"}x${st.height || "?"}`,
    camera_frame_rate_setting: st.frameRate ? Number(st.frameRate).toFixed(1) : "?",
    requested_fps: fps,
    flash: rec.torch ? "on" : "not available",
  });
  setBadge("badge-torch", rec.torch ? "Flash: on" : "Flash: unavailable", rec.torch ? "ok" : "no");
}

// Lock exposure (and, where the phone allows, white balance and focus) once the picture has settled.
// Each setting is applied in its own call, so a refusal of one cannot undo the others, and every value
// is rounded into the range and step the phone reports. Exposure is switched to manual first and its
// time set in a second call, because some phones ignore an exposure time sent together with the mode.
// The result string (stored in the sheet's exposure_lock column) lists what the phone offered and what worked.
function snapToRange(v, r) {
  if (typeof v !== "number" || !r || typeof r !== "object") return v;
  let x = v;
  if (typeof r.min === "number") x = Math.max(x, r.min);
  if (typeof r.max === "number") x = Math.min(x, r.max);
  if (typeof r.step === "number" && r.step > 0 && typeof r.min === "number") {
    x = r.min + Math.round((x - r.min) / r.step) * r.step;
    if (typeof r.max === "number") x = Math.min(x, r.max);
  }
  return x;
}

function describeRange(r) {
  if (!r || typeof r !== "object") return "?";
  const f = (v) => (typeof v === "number" ? +v.toFixed(2) : "?");
  return `${f(r.min)}-${f(r.max)}` + (typeof r.step === "number" ? ` step ${f(r.step)}` : "");
}

// Exposure time asked for when the phone allows manual exposure, in Chrome's units (0.1 ms): 300 = 30 ms.
// Long automatic exposures (e.g. 50 ms) cap the frame rate (50 ms -> 20 fps); 30 ms leaves room for 30 fps.
// If the automatic exposure is already shorter, it is kept.
// For testing, the page link can override it: ...?exp=400 (and ISO with ...?iso=100).
const TARGET_EXPOSURE = Number(params.get("exp")) || 300;
const TARGET_ISO = Number(params.get("iso")) || null;    // null = keep the ISO the camera used before locking

function fpsLast(seconds) {
  const L = rec.live;
  if (L.t.length < 3) return null;
  const i0 = windowStart(L.t, seconds);
  const n = L.t.length - 1 - i0;
  const span = L.t[L.t.length - 1] - L.t[i0];
  return n > 1 && span > 0 ? n / span : null;
}

function meanLast(key, seconds) {
  const L = rec.live;
  if (!L.t.length) return null;
  return mean(L[key], windowStart(L.t, seconds));
}

// ---- saved camera calibration (per phone camera, kept in this browser) ----
// Exposure and ISO found to give a good picture are saved and reused on later readings, so every
// reading from a phone uses the same camera settings. Each reading still checks the brightness once
// and recalibrates only if it is out of range or a different camera is used.
const CAL_STORE = "pp_cam_cal_v1";
const BRIGHT_LO = 70, BRIGHT_HI = 160, BRIGHT_AIM = 105;   // mean red brightness accepted after locking
const SAT_MAX = 0.10;                                      // share of saturated red pixels accepted
const ISO_CAP = 1600;                                      // never go above this (noise)
const EXPOSURE_MAX = 500;   // 50 ms (units of 0.1 ms). Used only when the picture is still too dark at
                            // ISO_CAP: a longer exposure collects more real light instead of amplifying
                            // noise, at the cost of frame rate (50 ms allows at most 20 fps).
const EXPOSURE_MIN = 30;    // 3 ms. Used only when the picture is still too bright at the phone's lowest
                            // ISO: a shorter exposure darkens the picture with no cost to frame rate.

function cameraKey(tr) {
  let id = "";
  try { id = tr.getSettings().deviceId || ""; } catch (e) { /* ignore */ }
  return id + "|" + (tr.label || "");
}
function loadCal(k) {
  try { return (JSON.parse(localStorage.getItem(CAL_STORE) || "{}"))[k] || null; } catch (e) { return null; }
}
function saveCal(k, v) {
  try {
    const all = JSON.parse(localStorage.getItem(CAL_STORE) || "{}");
    all[k] = v;
    localStorage.setItem(CAL_STORE, JSON.stringify(all));
  } catch (e) { /* storage unavailable: calibrate each time */ }
}
async function measureAfter(ms) {
  await sleep(ms);
  return { r: meanLast("r", 0.4), g: meanLast("g", 0.4), c: meanLast("c", 0.4) };
}

async function lockCamera() {
  const tr = rec.track;
  if (!tr || !tr.getCapabilities || !tr.getSettings || !tr.applyConstraints) return "not supported (no camera controls in this browser)";
  let caps = {};
  try { caps = tr.getCapabilities() || {}; } catch (e) { return "not supported (" + e.name + ")"; }
  const s0 = tr.getSettings();
  const has = (key, mode) => Array.isArray(caps[key]) && caps[key].includes(mode);
  const offered = `exposure modes [${(caps.exposureMode || []).join(",") || "none"}]` +
    (caps.exposureTime ? ` time ${describeRange(caps.exposureTime)}` : "") +
    (caps.iso ? `, iso ${describeRange(caps.iso)}` : ", iso not offered") +
    `, white balance [${(caps.whiteBalanceMode || []).join(",") || "none"}]` +
    `, focus [${(caps.focusMode || []).join(",") || "none"}]`;
  const steps = [];
  const apply = async (c) => {
    const set = Object.assign({}, c);
    if (rec.torch) set.torch = true;      // keep the flash on; some phones reset it on any change
    await tr.applyConstraints({ advanced: [set] });
  };
  const fpsBefore = fpsLast(1.5);
  const before = { r: meanLast("r", 0.6), g: meanLast("g", 0.6), c: meanLast("c", 0.6) };

  // 1. white balance and 2. focus first, so their small jumps are over before exposure is set
  let wb = false;
  if (has("whiteBalanceMode", "manual")) {
    try {
      await apply({ whiteBalanceMode: "manual" });
      if (typeof s0.colorTemperature === "number" && caps.colorTemperature) {
        try { await apply({ colorTemperature: snapToRange(s0.colorTemperature, caps.colorTemperature) }); }
        catch (e) { steps.push("colour temperature: " + e.name); }
      }
      wb = tr.getSettings().whiteBalanceMode === "manual";
      steps.push(wb ? "white balance manual ok" : "white balance not applied");
    } catch (e) {
      steps.push("white balance: " + e.name);
    }
  }
  let focus = false;
  if (has("focusMode", "manual")) {
    try {
      await apply({ focusMode: "manual" });
      if (typeof s0.focusDistance === "number" && caps.focusDistance) {
        try { await apply({ focusDistance: snapToRange(s0.focusDistance, caps.focusDistance) }); }
        catch (e) { steps.push("focus distance: " + e.name); }
      }
      focus = tr.getSettings().focusMode === "manual";
      steps.push(focus ? "focus manual ok" : "focus not applied");
    } catch (e) {
      steps.push("focus: " + e.name);
    }
  }

  // 3. exposure: manual mode, then the exposure time, then ISO (saved, or calibrated from brightness)
  let exposure = false;
  if (has("exposureMode", "manual")) {
    try {
      await apply({ exposureMode: "manual" });
      await sleep(250);
      const auto = typeof s0.exposureTime === "number" ? s0.exposureTime : null;
      const t = snapToRange(auto ? Math.min(auto, TARGET_EXPOSURE) : TARGET_EXPOSURE, caps.exposureTime);
      let timeOk = false;
      try {
        await apply({ exposureTime: t });
        timeOk = true;
        steps.push(`exposure time ${+t.toFixed(1)} set (auto was ${auto === null ? "?" : +auto.toFixed(1)})`);
      } catch (e) {
        steps.push(`exposure time ${+t.toFixed(1)}: ${e.name}`);
      }

      let m = null;
      let tNow = t;                     // exposure time in use (may be lengthened below)
      if (caps.iso) {
        const camKey = cameraKey(tr);
        const saved = loadCal(camKey);
        const tMax = snapToRange(Math.max(t, EXPOSURE_MAX), caps.exposureTime);
        const tMin = snapToRange(Math.min(t, EXPOSURE_MIN), caps.exposureTime);
        // a saved setting is reused if its exposure lies within the range the app may use
        const useSaved = !TARGET_ISO && saved && saved.exposureTime >= tMin - 1 && saved.exposureTime <= tMax + 1;
        const lo = caps.iso.min, hi = Math.min(caps.iso.max, ISO_CAP);
        const snapIso = (v) => Math.max(lo, Math.min(hi, snapToRange(v, caps.iso)));
        let iso = snapIso(TARGET_ISO || (useSaved ? saved.iso : 200));
        if (useSaved && Math.abs(saved.exposureTime - t) >= 1) {
          const ts = snapToRange(saved.exposureTime, caps.exposureTime);
          try { await apply({ exposureTime: ts }); tNow = ts; } catch (e) { steps.push(`saved exposure ${+ts.toFixed(1)}: ${e.name}`); }
        }
        const tried = [];
        let ok = false;
        // Order of adjustments (exposure time t = 30 ms normally):
        //   too bright: exposure back down to t if it was lengthened -> lower ISO -> exposure below t (min 3 ms)
        //   too dark  : exposure back up to t if it was shortened   -> raise ISO -> exposure above t (max 50 ms)
        const setTime = async (tNext) => {
          try { await apply({ exposureTime: tNext }); tNow = tNext; return true; }
          catch (e) { tried.push(`exposure ${+tNext.toFixed(1)}: ${e.name}`); return false; }
        };
        for (let k = 0; k < 8; k++) {
          try { await apply({ iso }); } catch (e) { tried.push(`iso ${iso}: ${e.name}`); break; }
          m = await measureAfter(650);
          ok = m.c <= SAT_MAX && m.r >= BRIGHT_LO && m.r <= BRIGHT_HI;
          tried.push(`iso ${+iso.toFixed(0)}${tNow !== t ? ` @ ${+(tNow / 10).toFixed(1)} ms` : ""} -> red ${m.r ? m.r.toFixed(0) : "?"}` +
            `${m.c > SAT_MAX ? ` (${Math.round(100 * m.c)}% saturated)` : ""}`);
          if (ok || TARGET_ISO) break;
          let factor = BRIGHT_AIM / Math.max(m.r || 1, 1);
          if (m.c > SAT_MAX) factor = Math.min(factor, 0.6);
          factor = Math.max(0.25, Math.min(4, factor));
          if (factor < 1) {                                       // too bright
            if (tNow > t + 1) {                                   // 1. undo a lengthened exposure first
              if (await setTime(snapToRange(Math.max(t, tNow * factor), caps.exposureTime))) continue;
              break;
            }
            const next = snapIso(iso * factor);                   // 2. lower ISO
            if (iso - next >= 1) { iso = next; continue; }
            if (tNow > tMin + 1) {                                // 3. ISO at its lowest: shorten the exposure
              if (await setTime(snapToRange(Math.max(tMin, tNow * factor), caps.exposureTime))) continue;
            }
            break;
          } else {                                                // too dark
            if (tNow < t - 1) {                                   // 1. undo a shortened exposure first
              if (await setTime(snapToRange(Math.min(t, tNow * factor), caps.exposureTime))) continue;
              break;
            }
            const next = snapIso(iso * factor);                   // 2. raise ISO
            if (next - iso >= 1) { iso = next; continue; }
            if (tNow < tMax - 1) {                                // 3. ISO at its limit: lengthen the exposure
              const tNext = snapToRange(Math.min(tMax, tNow * factor), caps.exposureTime);
              if (tNext - tNow >= 1 && await setTime(tNext)) continue;
            }
            break;                                                // at the limit of what the phone (or the app) allows
          }
        }
        const reused = useSaved && tried.length === 1 && ok;
        if (reused) steps.push(`iso ${+iso.toFixed(0)}${tNow !== t ? ` @ ${+(tNow / 10).toFixed(1)} ms` : ""} (saved setting reused, red ${m.r.toFixed(0)})`);
        else steps.push(`iso ${TARGET_ISO ? "fixed by link" : useSaved ? "saved setting out of range, recalibrated" : "calibrated"}: ${tried.join(", ")}`);
        if (tNow !== t) steps.push(`exposure time ${+tNow.toFixed(1)} in use (${reused ? "saved"
          : tNow > t ? "lengthened: too dark at iso " + (+iso.toFixed(0)) : "shortened: too bright at lowest iso " + (+iso.toFixed(0))})`);
        if (ok && !TARGET_ISO) {
          saveCal(camKey, { exposureTime: tNow, iso, red: Math.round(m.r), saved: new Date().toISOString().slice(0, 10) });
        }
      } else {
        steps.push("iso not offered");
        m = await measureAfter(650);
      }

      const s1 = tr.getSettings();
      const fpsAfter = fpsLast(1.0);
      steps.push(`phone now reports mode ${s1.exposureMode || "?"}, time ${typeof s1.exposureTime === "number" ? +s1.exposureTime.toFixed(1) : "?"}` +
        `, iso ${typeof s1.iso === "number" ? +s1.iso.toFixed(0) : "?"}`);
      steps.push(`fps ${fpsBefore ? fpsBefore.toFixed(1) : "?"} -> ${fpsAfter ? fpsAfter.toFixed(1) : "?"}`);
      exposure = s1.exposureMode === "manual" ||
        (timeOk && typeof s1.exposureTime === "number" && Math.abs(s1.exposureTime - tNow) <= Math.max(1, 0.05 * tNow));

      // 4. still far too dark (both channels) even at the highest ISO allowed: go back to automatic
      if (exposure && m && (m.r || 0) < 40 && (m.g || 0) < 15) {
        try { await apply({ exposureMode: "continuous" }); } catch (e) { /* ignore */ }
        await sleep(800);
        exposure = false;
        steps.push(`reverted: too dark (red ${m.r ? m.r.toFixed(0) : "?"})`);
      }
      steps.push(`brightness red ${before.r ? before.r.toFixed(0) : "?"} -> ${m && m.r ? m.r.toFixed(0) : "?"}`);
    } catch (e) {
      steps.push("exposure manual: " + e.name);
    }
  } else {
    steps.push("manual exposure not offered");
  }

  const locked = [exposure && "exposure", wb && "white balance", focus && "focus"].filter(Boolean);
  const status = exposure ? "locked: " + locked.join(", ") : (locked.length ? "exposure auto; locked: " + locked.join(", ") : "not locked");
  return `${status} | ${steps.join("; ")} | phone offers ${offered}`;
}

// After locking, wait until the picture brightness has stopped changing (max 4 s), so the
// steps of the lock never reach the recorded data.
async function waitSteady() {
  const t0 = performance.now();
  await sleep(1000);
  while (performance.now() - t0 < 4000) {
    const L = rec.live;
    const n = L.t.length;
    if (n > 10) {
      const tEnd = L.t[n - 1];
      const a = [], b = [];
      for (let i = 0; i < n; i++) {
        if (L.t[i] > tEnd - 0.5) a.push(L.r[i]);
        else if (L.t[i] > tEnd - 1.0) b.push(L.r[i]);
      }
      const ma = a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
      const mb = b.reduce((x, y) => x + y, 0) / Math.max(1, b.length);
      if (a.length && b.length && Math.abs(ma - mb) <= 0.03 * Math.max(mb, 1)) return;
    }
    await sleep(250);
  }
}

function stopCamera() {
  if (rec.stream) {
    if (rec.torch) setTorch(false);
    rec.stream.getTracks().forEach((t) => t.stop());
  }
  rec.stream = null;
  rec.track = null;
  video.pause();
  video.srcObject = null;
  if (rec.fileUrl) {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(rec.fileUrl);
    rec.fileUrl = null;
  }
}

async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) rec.wakeLock = await navigator.wakeLock.request("screen");
    else if (!on && rec.wakeLock) { await rec.wakeLock.release(); rec.wakeLock = null; }
  } catch (e) { /* not essential */ }
}

// ====================================================================
// Recording flow
// ====================================================================
function setBadge(id, text, cls) {
  const b = $(id);
  b.textContent = text;
  b.className = "badge" + (cls ? " " + cls : "");
}

function setHint(text, cls) {
  const h = $("rec-hint");
  h.textContent = text;
  h.className = "hint" + (cls ? " " + cls : "");
}

function stamp(d) {
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function resetRecording(mode) {
  rec.mode = mode;
  rec.phase = "idle";
  rec.startedAt = new Date();
  rec.meta = { app_version: APP_VERSION, recorded_at: rec.startedAt.toISOString(), mode,
    participant: profile.name || "", device_id: profile.device, browser: navigator.userAgent };
  rec.data = null;
  rec.live = newLive();
  rec.goodSince = null;
  rec.lastPresented = null;
  rec.dropped = 0;
  rec.last = null;
  $("rec-timer").textContent = "--";
  $("rec-hr").textContent = "";
  $("rec-progress").hidden = mode !== "file";
  $("rec-progress").firstElementChild.style.width = "0";
  $("btn-rec-now").hidden = mode === "file";
  $("btn-rec-stop").hidden = true;
  $("btn-rec-stop").disabled = true;
  setBadge("badge-torch", mode === "file" ? "Video file" : "Flash: –");
  setBadge("badge-fps", "– fps");
  setBadge("badge-lock", mode === "file" ? "Exposure: as recorded" : "Exposure: auto");
  video.classList.remove("good");
  $("err-start").hidden = true;
}

async function beginRecording() {
  if (rec.phase !== "positioning") return;
  rec.phase = "locking";
  $("btn-rec-now").hidden = true;
  $("rec-phase").textContent = "Adjusting camera…";
  const lock = await lockCamera();
  if (!rec.active) return;
  $("rec-phase").textContent = "Adjusting camera…";
  await waitSteady();
  if (!rec.active) return;
  rec.meta.exposure_lock = lock;
  setBadge("badge-lock", lock.startsWith("locked") ? "Exposure: locked" : "Exposure: auto",
    lock.startsWith("locked") ? "ok" : "");
  rec.data = newData();
  rec.dropped = 0;
  rec.recStart = performance.now() / 1000;
  rec.phase = "recording";
  $("rec-phase").textContent = "Recording";
  $("btn-rec-stop").hidden = false;
  if (navigator.vibrate) navigator.vibrate(60);
}

function uiTick() {
  if (!rec.active) return;
  const q = liveQuality();
  drawLive(q);
  if (q && Number.isFinite(q.fps)) setBadge("badge-fps", q.fps.toFixed(0) + " fps", q.fps >= 24 ? "ok" : "no");
  video.classList.toggle("good", !!(q && q.pulse));
  const adjusting = rec.mode === "camera" && rec.phase !== "recording";   // no live numbers while adjusting
  $("rec-hr").textContent = q && q.hr && q.pulse && !adjusting ? `≈ ${Math.round(q.hr)} bpm` : "";

  const nowS = performance.now() / 1000;
  if (rec.mode === "file") {
    const d = video.duration || 0;
    const ct = video.currentTime || 0;
    $("rec-timer").textContent = d ? `${Math.max(0, Math.ceil(d - ct))} s` : "--";
    $("rec-progress").firstElementChild.style.width = d ? `${(100 * ct / d).toFixed(1)}%` : "0";
    setHint(q && q.pulse ? "Pulse visible in the video." : "Measuring the video…", q && q.pulse ? "good" : "");
    return;
  }

  // camera hints
  if (!q || !q.finger) setHint("Cover the back camera and the flash fully with your fingertip.", "warn");
  else if (q.moving) setHint("Hold still. Rest your hand on something.", "warn");
  else if (!q.pulse) setHint("Finger detected. Keep still and press gently – waiting for a clear pulse…", "");
  else setHint(rec.phase === "recording" ? "Good signal. Keep still." : "Good signal. Recording starts in a moment…", "good");
  if (q && q.saturated && q.finger) rec.meta.note = "red channel saturated during recording";

  if (rec.phase === "positioning") {
    $("rec-phase").textContent = rec.torch ? "Place your finger" : "Place your finger (no flash: use bright light)";
    $("rec-timer").textContent = `${rec.duration} s`;
    if (q && q.pulse) {
      rec.goodSince = rec.goodSince || nowS;
      if (nowS - rec.goodSince >= SETTLE_S) beginRecording();
    } else {
      rec.goodSince = null;
    }
  } else if (rec.phase === "recording") {
    const el = nowS - rec.recStart;
    $("rec-timer").textContent = `${Math.max(0, Math.ceil(rec.duration - el))} s`;
    $("btn-rec-stop").disabled = el < MIN_RECORD_S;
    if (el >= rec.duration) finish("timer");
  }
}

function startUi() {
  clearInterval(rec.uiTimer);
  rec.uiTimer = setInterval(uiTick, 200);
}

function stopAll() {
  rec.active = false;
  clearInterval(rec.uiTimer);
  stopCamera();
  keepAwake(false);
}

function abort(message) {
  if (!rec.active) return;
  stopAll();
  rec.phase = "idle";
  showStartError(message || "");
}

function rawTextJS(name, t, D, meta) {
  const lines = [`# source\t${name}`];
  Object.entries(meta).forEach(([k, v]) => lines.push(`# ${k}\t${v}`));
  lines.push("time_s\tred_mean\tgreen_mean\tred_saturated_fraction");
  for (let i = 0; i < t.length; i++) {
    lines.push(`${(t[i] - t[0]).toFixed(5)}\t${D.r[i].toFixed(4)}\t${D.g[i].toFixed(4)}\t${D.c[i].toFixed(4)}`);
  }
  return lines.join("\n") + "\n";
}

async function finish(reason) {
  if (!rec.active) return;
  // what the camera reports at the end, to see whether exposure or ISO drifted during the recording
  if (rec.track && rec.track.getSettings && rec.meta.exposure_lock) {
    try {
      const se = rec.track.getSettings();
      const f = (v) => (typeof v === "number" ? +v.toFixed(1) : "?");
      rec.meta.exposure_lock += ` | at end: mode ${se.exposureMode || "?"}, time ${f(se.exposureTime)}, iso ${f(se.iso)}`;
    } catch (e) { /* ignore */ }
  }
  stopAll();
  const D = rec.data;
  rec.phase = "idle";
  if (!D || D.r.length < 30) {
    showStartError("The recording stopped before enough frames were captured. Please try again.");
    return;
  }
  const times = pickTimes(D);
  const meta = Object.assign({}, rec.meta, {
    timestamps: times.src,
    frames_recorded: D.r.length,
    frames_skipped_by_browser: rec.dropped,
    stopped_by: reason,
  });
  show("screen-busy");
  $("busy-text").textContent = engine.ready ? "Analysing…" : engine.status;
  try {
    await engineReady();
  } catch (e) {
    const raw = rawTextJS(rec.name, times.t, D, meta);
    renderEngineFailure(e.message, rec.name, raw);
    saveReading({ ok: false, error: "analysis engine failed: " + e.message, files: { [rec.name + "_raw.txt"]: raw }, meta });
    return;
  }
  $("busy-text").textContent = "Analysing…";
  const json = await runAnalysis({
    ts: Float64Array.from(times.t), red: Float64Array.from(D.r),
    green: Float64Array.from(D.g), clip: Float64Array.from(D.c),
    name: rec.name, meta,
  });
  let res;
  try { res = JSON.parse(json); } catch (e) { res = { ok: false, error: "Unreadable result: " + e.message }; }
  if (!res.meta) res.meta = meta;
  renderResults(res);
  saveReading(res);
}

// ---- start buttons ----
$("btn-start").addEventListener("click", async () => {
  if (!window.isSecureContext) {
    showStartError("Open this page over https:// – browsers only allow the camera on secure pages.");
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showStartError("This browser cannot use the camera. Please open the page in Chrome.");
    return;
  }
  resetRecording("camera");
  rec.duration = Number($("sel-duration").value);
  rec.name = "phone_" + stamp(new Date());
  store("duration", $("sel-duration").value);
  store("fps", $("sel-fps").value);
  store("camera", $("sel-camera").value);
  show("screen-record");
  $("rec-phase").textContent = "Starting camera…";
  setHint("Allow camera access if the browser asks.", "");
  try {
    await startCamera();
  } catch (e) {
    stopCamera();
    const msg = e && e.name === "NotAllowedError"
      ? "Camera permission was refused. Allow camera access for this site in the browser settings, then try again."
      : e && (e.name === "NotFoundError" || e.name === "OverconstrainedError")
        ? "No suitable camera was found. Try 'Back camera (default)' under Camera settings."
        : "Could not start the camera: " + (e && e.message ? e.message : e);
    showStartError(msg);
    return;
  }
  keepAwake(true);
  rec.active = true;
  rec.phase = "positioning";
  scheduleFrame();
  startUi();
});

$("btn-rec-now").addEventListener("click", () => beginRecording());
$("btn-rec-stop").addEventListener("click", () => finish("stopped early"));
$("btn-rec-cancel").addEventListener("click", () => abort(""));
$("btn-file").addEventListener("click", () => $("file-input").click());

$("file-input").addEventListener("change", async () => {
  const f = $("file-input").files[0];
  $("file-input").value = "";
  if (!f) return;
  resetRecording("file");
  rec.name = f.name.replace(/\.[^.]+$/, "") || "video";
  rec.meta.source_file = f.name;
  show("screen-record");
  $("rec-phase").textContent = "Measuring video";
  setHint("Loading the video…", "");
  rec.fileUrl = URL.createObjectURL(f);
  video.srcObject = null;
  video.src = rec.fileUrl;
  video.muted = true;
  try {
    await new Promise((res, rej) => {
      video.onloadedmetadata = res;
      video.onerror = () => rej(new Error("this browser cannot play the video"));
    });
  } catch (e) {
    stopCamera();
    showStartError("Couldn't open the video: " + e.message);
    return;
  }
  rec.meta.video_resolution = `${video.videoWidth}x${video.videoHeight}`;
  rec.data = newData();
  rec.active = true;
  rec.phase = "recording";
  video.onended = () => finish("end of video");
  keepAwake(true);
  scheduleFrame();
  startUi();
  try {
    await video.play();
  } catch (e) {
    abort("Couldn't play the video: " + e.message);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden && rec.active) {
    abort("The measurement stopped because the browser went to the background. Keep the page open while measuring.");
  }
});

// ====================================================================
// Results
// ====================================================================
let R = null;
const view = { start: 0, len: 10 };

const REJECT_STYLE = {
  no_foot: ["#2c3e50", "no foot"],
  amp: ["#8e44ad", "too small"],
  rise_time: ["#e84393", "rise time"],
  ibi_bio_lo: ["#d35400", "too close (bio)"],
  ibi_med_lo: ["#f39c12", "too close (median)"],
  foot_drift: ["#16a085", "foot drift"],
  morphology: ["#7f8c8d", "shape"],
};

function fmt(v, d = 1) { return v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(d); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function note(cls, text) { return `<div class="note ${cls}">${text}</div>`; }

// The top cards use whichever method (peak-to-peak or foot-to-foot) gives the lower RMSSD.
function shownMethod(hrv) {
  const p = { key: "peak", label: "peak-to-peak", h: hrv.peak };
  const f = { key: "foot", label: "foot-to-foot", h: hrv.foot };
  const pr = hrv.peak.rmssd_ms, fr = hrv.foot.rmssd_ms;
  if (pr === null || pr === undefined) return f;
  if (fr === null || fr === undefined) return p;
  return pr < fr ? p : f;
}

function localStamp(d) {
  const z = (x) => String(x).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return {
    local: `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`,
    tz: `${sign}${z(Math.floor(Math.abs(off) / 60))}:${z(Math.abs(off) % 60)}`,
    hour: d.getHours(),
    utc: d.toISOString(),
  };
}

// ====================================================================
// Saving readings (sent to the Apps Script receiver; kept on the phone until it succeeds)
// ====================================================================
const QUEUE_KEY = "pp_queue";
let sending = false;

function readQueue() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch (e) { return []; }
}
function writeQueue(q) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); return true; } catch (e) { return false; }
}

function buildPayload(res) {
  const ts = localStamp(rec.startedAt || new Date());
  const hrv = res.hrv;
  const summary = { error: res.ok ? "" : (res.error || "analysis failed") };
  if (res.ok && hrv) {
    const sh = shownMethod(hrv);
    Object.assign(summary, {
      shown_method: res.valid_segments ? sh.label : "",
      hr_bpm: sh.h.hr_bpm, rmssd_ms: sh.h.rmssd_ms, sdnn_ms: sh.h.sdnn_ms,
      hr_peak: hrv.peak.hr_bpm, rmssd_peak: hrv.peak.rmssd_ms, sdnn_peak: hrv.peak.sdnn_ms, n_ibi_peak: hrv.peak.n_ibi,
      hr_foot: hrv.foot.hr_bpm, rmssd_foot: hrv.foot.rmssd_ms, sdnn_foot: hrv.foot.sdnn_ms, n_ibi_foot: hrv.foot.n_ibi,
      beats_used: res.beats_used, valid_seconds: res.valid_seconds, duration_s: res.duration_s,
      valid_share: res.valid_share, fps: res.fps, channel: res.channel,
    });
  }
  const files = {};
  Object.entries(res.files || {}).forEach(([n, t]) => {
    if (n.endsWith("_raw.txt") || n.endsWith("_beats.txt") || n.endsWith("_avg_beat.txt")) files[n] = t;
  });
  return {
    reading_id: uuid(), device_id: profile.device, name: profile.name || "",
    recorded_local: ts.local, recorded_utc: ts.utc, tz_offset: ts.tz, local_hour: ts.hour,
    meta: res.meta || rec.meta, summary, files,
  };
}

function setUploadStatus(text, cls) {
  const el = $("res-upload");
  el.hidden = !text;
  el.textContent = text || "";
  el.className = "upload" + (cls ? " " + cls : "");
}

// ---- daily insight (written by the Sheet script and returned with the upload) ----
let currentReadingId = null;

function insightDate(local) {
  const d = String(local || "").slice(0, 10).split("-").map(Number);
  if (d.length !== 3 || !d[0]) return "";
  return new Date(d[0], d[1] - 1, d[2]).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function showInsight(el, text, when) {
  if (!el) return;
  el.hidden = !text;
  el.innerHTML = text ? `<div class="k">${when ? "Insight · " + esc(when) : "Today's insight"}</div><div>${esc(text)}</div>` : "";
}

function gotInsight(p, text) {
  if (!text) return;
  store("pp_last_insight", JSON.stringify({ text, local: p.recorded_local }));
  if (p.reading_id === currentReadingId && $("screen-results").classList.contains("active")) {
    showInsight($("res-insight"), text, "");
  }
  showLastInsight();
}

function showLastInsight() {
  let last = null;
  try { last = JSON.parse(load("pp_last_insight") || "null"); } catch (e) { last = null; }
  showInsight($("last-insight"), last && last.text, last ? insightDate(last.local) : "");
}

function saveReading(res) {
  showInsight($("res-insight"), "", "");
  if (!UPLOAD_URL) { setUploadStatus(""); return; }
  const payload = buildPayload(res);
  currentReadingId = payload.reading_id;
  const q = readQueue();
  q.push(payload);
  if (!writeQueue(q)) {
    // phone storage full: try once now without keeping a copy
    setUploadStatus("Saving…", "");
    postReading(payload).then((j) => { setUploadStatus("Saved ✓", "ok"); gotInsight(payload, j.insight); })
      .catch(() => setUploadStatus("Could not save this reading (no connection and phone storage full). Use Share files below.", "bad"));
    return;
  }
  setUploadStatus("Saving…", "");
  sendQueue();
}

async function postReading(p) {
  const r = await fetch(UPLOAD_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },   // plain text avoids a CORS preflight
    body: JSON.stringify(p),
    redirect: "follow",
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || "rejected");
  return j;
}

async function sendQueue() {
  if (!UPLOAD_URL || sending) return;
  sending = true;
  let failed = false;
  try {
    for (;;) {
      const q = readQueue();
      if (!q.length) break;
      try {
        const j = await postReading(q[0]);
        gotInsight(q[0], j.insight);
      } catch (e) {
        failed = true;
        break;
      }
      const rest = readQueue().filter((x) => x.reading_id !== q[0].reading_id);
      writeQueue(rest);
    }
  } finally {
    sending = false;
  }
  const left = readQueue().length;
  if ($("screen-results").classList.contains("active")) {
    if (!failed) setUploadStatus("Saved ✓", "ok");
    else setUploadStatus(`Not sent yet (no connection?). It is kept on this phone and will be sent automatically next time.`, "warn");
  }
  updatePending(left);
}

function updatePending(n) {
  const el = $("pending");
  if (!el) return;
  el.hidden = !(UPLOAD_URL && n > 0);
  el.textContent = n === 1 ? "1 reading is waiting to be sent." : `${n} readings are waiting to be sent.`;
}

function renderEngineFailure(message, name, rawText) {
  show("screen-results");
  R = null;
  $("res-title").textContent = (profile.name ? profile.name + " · " : "") + localStamp(rec.startedAt || new Date()).local;
  $("res-warn").innerHTML = note("bad", "The analysis engine could not load: " + esc(message) +
    ". Check the internet connection and reload the page. You can still save the raw recording below.");
  ["res-cards", "res-table", "legend", "res-details"].forEach((id) => { $(id).innerHTML = ""; });
  renderDownloads({ [name + "_raw.txt"]: rawText }, name, "");
}

function renderResults(res) {
  show("screen-results");
  R = res.ok ? res : null;
  const name = res.name || rec.name;
  $("res-title").textContent = (profile.name ? profile.name + " · " : "") + localStamp(rec.startedAt || new Date()).local;
  if (!res.ok) {
    $("res-warn").innerHTML = note("bad", esc(res.error || "Analysis failed."));
    ["res-cards", "res-table", "legend", "res-details", "avg-caption"].forEach((id) => { $(id).innerHTML = ""; });
    ["trace-canvas", "overview-canvas", "avg-canvas", "sd2-canvas"].forEach((id) => prep($(id)));
    renderDownloads(res.files || {}, name, "");
    return;
  }

  const f = res.hrv.foot, p = res.hrv.peak;
  const shown = shownMethod(res.hrv);
  const h = shown.h;
  const warn = [];
  if (!res.valid_segments) {
    warn.push(note("bad", "No stretch of at least 6 clean beats was found, so heart rate and HRV could not be calculated. " +
      "Rest the hand, cover the camera and flash fully, press gently and keep still."));
  } else {
    if (h.n_ibi < 20) warn.push(note("warn", `Only ${h.n_ibi} clean beat intervals. Treat RMSSD and SDNN as rough.`));
    if (res.valid_share < 0.5) warn.push(note("warn", `Only ${Math.round(100 * res.valid_share)}% of the recording was clean.`));
  }
  if (res.fps && res.fps < 24) warn.push(note("warn", `Frame rate was only ${fmt(res.fps, 1)} fps, so beat timing is coarse.`));
  if (res.meta && res.meta.flash === "not available") warn.push(note("warn", "The flash could not be switched on in this browser; the signal relies on room light."));
  const skipped = res.meta ? Number(res.meta.frames_skipped_by_browser) : 0;
  const recorded = res.meta ? Number(res.meta.frames_recorded) : 0;
  if (recorded && skipped > 0.05 * (recorded + skipped)) {
    warn.push(note("warn", `The browser skipped ${skipped} frames (${Math.round(100 * skipped / (recorded + skipped))}%). Close other apps and try again.`));
  }
  if (res.meta && String(res.meta.timestamps || "").includes("less precise")) {
    warn.push(note("warn", "This browser gave no exact frame times, so beat timing (and RMSSD) is less precise."));
  }
  if (res.channel_note) warn.push(note("warn", esc(res.channel_note)));
  if (!warn.length) warn.push(note("ok", `${res.beats_used} clean beats over ${fmt(res.valid_seconds, 0)} s of ${fmt(res.duration_s, 0)} s analysed.`));
  $("res-warn").innerHTML = warn.join("");

  const card = (k, v, u) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="u">${u}</div></div>`;
  $("res-cards").innerHTML = card("Heart rate", fmt(h.hr_bpm, 0), "bpm") + card("RMSSD", fmt(h.rmssd_ms, 1), "ms") +
    card("SDNN", fmt(h.sdnn_ms, 1), "ms");
  $("res-method").textContent = res.valid_segments
    ? `Shown: ${shown.label} (the method with the lower RMSSD). Both are in the table.` : "";
  const th = (key, label) => `<th${shown.key === key ? ' class="shown"' : ""}>${label}</th>`;
  $("res-table").innerHTML =
    `<tr><th></th>${th("peak", "peak-to-peak")}${th("foot", "foot-to-foot")}</tr>` +
    `<tr><td>Heart rate (bpm)</td><td>${fmt(p.hr_bpm)}</td><td>${fmt(f.hr_bpm)}</td></tr>` +
    `<tr><td>RMSSD (ms)</td><td>${fmt(p.rmssd_ms)}</td><td>${fmt(f.rmssd_ms)}</td></tr>` +
    `<tr><td>SDNN (ms)</td><td>${fmt(p.sdnn_ms)}</td><td>${fmt(f.sdnn_ms)}</td></tr>` +
    `<tr><td>Intervals</td><td>${p.n_ibi}</td><td>${f.n_ibi}</td></tr>`;

  const sp = (a) => a.length ? a.map(([x, y]) => `${x.toFixed(1)}–${y.toFixed(1)}`).join(", ") : "none";
  const rej = Object.entries(res.rejected_counts).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  const rows = [
    ["Analysed", `${fmt(res.duration_s, 1)} s (first 2 s skipped)`],
    ["Frame rate", `${fmt(res.fps, 2)} fps`],
    ["Channel", `${res.channel}${res.channel_note ? " – " + res.channel_note : ""}`],
    ["Red range", `${fmt(res.red_min)}–${fmt(res.red_max)}; saturated ${fmt(100 * res.clip, 1)}%`],
    ["Band-pass", res.bandpass],
    ["Peaks found", `${res.peaks_found}; rejected: ${rej}`],
    ["Valid segments (s)", sp(res.spans.valid)],
    ["Best segment (s)", sp(res.spans.best)],
    ["Noisy, ignored (s)", sp(res.spans.noisy)],
  ];
  Object.entries(res.meta || {}).forEach(([k, v]) => rows.push([k.replace(/_/g, " "), String(v)]));
  $("res-details").innerHTML = rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("");

  view.len = Math.min(10, res.duration_s);
  const firstValid = res.spans.best.length ? res.spans.best[0][0] : 0;
  view.start = clampStart(firstValid - 0.5);
  document.querySelectorAll(".zoom .chip").forEach((c) => c.classList.toggle("on", c.dataset.len === "10"));
  renderLegend();
  drawAll();
  const summary = res.valid_segments
    ? `HR ${fmt(h.hr_bpm, 0)} bpm, RMSSD ${fmt(h.rmssd_ms)} ms, SDNN ${fmt(h.sdnn_ms)} ms (${shown.label}, ${h.n_ibi} intervals)`
    : "No clean beats found";
  renderDownloads(res.files, name, summary);
}

function renderLegend() {
  const items = [
    ['<i style="color:#1f5fa8">―</i>PPG (filtered)'],
    ['<i style="color:#bfc5ce">―</i>unfiltered'],
    ['<i style="color:#c0392b">▼</i>valid beat'],
    ['<i style="color:#27ae60">▲</i>foot'],
    ['<i style="background:rgba(46,204,113,.25)">&nbsp;</i>valid segment'],
    ['<i style="background:rgba(231,76,60,.18)">&nbsp;</i>ignored (noisy)'],
    ['<i style="color:#e07b00">•</i>camera frames (zoomed in)'],
  ];
  Object.keys(R.rejected).forEach((k) => {
    const [c, label] = REJECT_STYLE[k] || ["#555", k];
    items.push([`<i style="color:${c}">×</i>rejected: ${label}`]);
  });
  if (R.dropped_feet.length) items.push(['<i style="color:#e84393">△</i>dropped foot']);
  $("legend").innerHTML = items.map(([h]) => `<span>${h}</span>`).join("");
}

function renderDownloads(files, name, summary) {
  const box = $("downloads");
  box.querySelectorAll("a").forEach((a) => URL.revokeObjectURL(a.href));
  box.innerHTML = "";
  const order = (n) => (n.endsWith("_raw.txt") ? 3 : n.endsWith("_beats.txt") ? 1 : n.endsWith("_avg_beat.txt") ? 2 : 0);
  const names = Object.keys(files).sort((a, b) => order(a) - order(b));
  const fileObjs = [];
  names.forEach((n) => {
    const blob = new Blob([files[n]], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = n;
    a.textContent = "⬇ " + n + `  (${Math.max(1, Math.round(blob.size / 1024))} KB)`;
    box.appendChild(a);
    try { fileObjs.push(new File([blob], n, { type: "text/plain" })); } catch (e) { /* old browser */ }
  });
  const btn = $("btn-share");
  let canShare = false;
  try { canShare = !!(navigator.canShare && fileObjs.length && navigator.canShare({ files: fileObjs })); } catch (e) { canShare = false; }
  btn.hidden = !canShare;
  btn.onclick = async () => {
    try { await navigator.share({ files: fileObjs, title: "Pulse " + name, text: summary ? `${name}: ${summary}` : name }); }
    catch (e) { /* cancelled */ }
  };
}

// ---- plotting helpers ----
function prep(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function lowerBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

function interpAt(t, ts, ys) {
  const i = Math.min(ts.length - 1, Math.max(1, lowerBound(ts, t)));
  const a = ts[i - 1], b = ts[i];
  const w = b > a ? (t - a) / (b - a) : 0;
  return ys[i - 1] * (1 - w) + ys[i] * w;
}

function niceStep(span, maxTicks) {
  for (const s of [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120]) if (span / s <= maxTicks) return s;
  return 300;
}

function tri(ctx, x, y, s, up, color, hollow) {
  ctx.beginPath();
  if (up) { ctx.moveTo(x, y - s); ctx.lineTo(x + s, y + s * 0.8); ctx.lineTo(x - s, y + s * 0.8); }
  else { ctx.moveTo(x, y + s); ctx.lineTo(x + s, y - s * 0.8); ctx.lineTo(x - s, y - s * 0.8); }
  ctx.closePath();
  if (hollow) { ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.stroke(); }
  else { ctx.fillStyle = color; ctx.fill(); }
}

function cross(ctx, x, y, s, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y + s);
  ctx.moveTo(x + s, y - s); ctx.lineTo(x - s, y + s);
  ctx.stroke();
}

function clampStart(s) {
  if (!R) return 0;
  return Math.max(0, Math.min(s, Math.max(0, R.duration_s - view.len)));
}

function drawSpans(ctx, X, top, height, t0, t1) {
  const fill = (spans, color) => spans.forEach(([a, b]) => {
    if (b < t0 || a > t1) return;
    ctx.fillStyle = color;
    ctx.fillRect(X(a), top, Math.max(1, X(b) - X(a)), height);
  });
  fill(R.spans.noisy, "rgba(231,76,60,.12)");
  fill(R.spans.valid, "rgba(46,204,113,.14)");
  R.spans.best.forEach(([a, b]) => {
    if (b < t0 || a > t1) return;
    ctx.fillStyle = "#1e8449";
    ctx.fillRect(X(a), top, Math.max(1, X(b) - X(a)), 3);
  });
}

function drawTrace() {
  const cv = $("trace-canvas");
  const { ctx, w, h } = prep(cv);
  if (!R) return;
  const padL = 6, padR = 6, padT = 6, padB = 22;
  const pw = w - padL - padR, ph = h - padT - padB;
  const t0 = view.start, t1 = view.start + view.len;
  const X = (t) => padL + ((t - t0) / (t1 - t0)) * pw;
  let [ylo, yhi] = R.ylim;
  if (!(yhi > ylo)) { ylo = -1; yhi = 1; }
  const Y = (v) => padT + (1 - (v - ylo) / (yhi - ylo)) * ph;
  const T = R.trace.t;

  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, pw, ph);
  ctx.clip();
  drawSpans(ctx, X, padT, ph, t0, t1);

  const i0 = Math.max(0, lowerBound(T, t0) - 1), i1 = Math.min(T.length, lowerBound(T, t1) + 1);
  const line = (ys, color, width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let started = false;
    for (let i = i0; i < i1; i++) {
      if (ys[i] === null) { started = false; continue; }
      const x = X(T[i]), y = Y(ys[i]);
      if (started) ctx.lineTo(x, y); else { ctx.moveTo(x, y); started = true; }
    }
    ctx.stroke();
  };
  line(R.trace.unfiltered, "#c4c9d2", 1);
  line(R.trace.ppg, "#1f5fa8", 1.6);

  if (view.len <= 12) {
    ctx.fillStyle = "#e07b00";
    const F = R.frames_t;
    for (let i = Math.max(0, lowerBound(F, t0)); i < F.length && F[i] <= t1; i++) {
      ctx.beginPath();
      ctx.arc(X(F[i]), Y(interpAt(F[i], T, R.trace.ppg)), 1.7, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  const inView = (pts, fn) => pts.forEach(([t, v]) => { if (t >= t0 - 0.1 && t <= t1 + 0.1) fn(X(t), Y(v)); });
  inView(R.peaks, (x, y) => tri(ctx, x, y - 8, 5.5, false, "#c0392b"));
  inView(R.feet, (x, y) => tri(ctx, x, y + 8, 5, true, "#27ae60"));
  Object.entries(R.rejected).forEach(([k, pts]) => {
    const c = (REJECT_STYLE[k] || ["#555"])[0];
    inView(pts, (x, y) => cross(ctx, x, y, 5, c));
  });
  inView(R.dropped_feet, (x, y) => tri(ctx, x, y + 8, 5.5, true, "#e84393", true));
  ctx.restore();

  // time axis
  ctx.strokeStyle = "#e3e7ee";
  ctx.fillStyle = "#6b7686";
  ctx.font = "11px system-ui, sans-serif";
  ctx.textAlign = "center";
  const step = niceStep(view.len, Math.max(3, Math.floor(pw / 70)));
  for (let t = Math.ceil(t0 / step) * step; t <= t1 + 1e-9; t += step) {
    const x = X(t);
    ctx.textAlign = x < 18 ? "left" : x > w - 18 ? "right" : "center";
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.fillText((step < 1 ? t.toFixed(1) : Math.round(t)) + " s", x, h - 6);
  }
}

function drawOverview() {
  const cv = $("overview-canvas");
  const { ctx, w, h } = prep(cv);
  if (!R) return;
  const pad = 4, D = Math.max(0.001, R.duration_s);
  const X = (t) => pad + (t / D) * (w - 2 * pad);
  let [ylo, yhi] = R.ylim;
  if (!(yhi > ylo)) { ylo = -1; yhi = 1; }
  const Y = (v) => 4 + (1 - (Math.max(ylo, Math.min(yhi, v)) - ylo) / (yhi - ylo)) * (h - 8);
  drawSpans(ctx, X, 0, h, 0, D);
  const T = R.trace.t, P = R.trace.ppg;
  const stride = Math.max(1, Math.floor(T.length / (w * 2)));
  ctx.strokeStyle = "#1f5fa8";
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  for (let i = 0; i < T.length; i += stride) {
    if (P[i] === null) continue;
    if (i) ctx.lineTo(X(T[i]), Y(P[i])); else ctx.moveTo(X(T[i]), Y(P[i]));
  }
  ctx.stroke();
  ctx.strokeStyle = "#14213d";
  ctx.lineWidth = 2;
  ctx.fillStyle = "rgba(20,33,61,.08)";
  const x0 = X(view.start), x1 = X(view.start + view.len);
  ctx.fillRect(x0, 1, x1 - x0, h - 2);
  ctx.strokeRect(x0, 1, x1 - x0, h - 2);
}

function drawAvg() {
  const cv = $("avg-canvas"), cv2 = $("sd2-canvas");
  const { ctx, w, h } = prep(cv);
  const g2 = prep(cv2);
  const A = R && R.avg;
  if (!A) {
    $("avg-caption").textContent = R ? "Not enough clean beats to build an averaged beat." : "";
    return;
  }
  $("avg-caption").textContent = `Average of ${A.n} clean beats, foot to foot, each stretched to the mean length ` +
    `(${Math.round(A.duration_s * 1000)} ms). Foot = 0, systolic peak = 1. Lower panel: second derivative.`;
  const padL = 30, padR = 8, padT = 20, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  let lo = Infinity, hi = -Infinity;
  A.mean.forEach((m, i) => { lo = Math.min(lo, m - A.sd[i]); hi = Math.max(hi, m + A.sd[i]); });
  A.beats.forEach((b) => b.forEach((v) => { if (v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }));
  const padY = 0.05 * (hi - lo || 1);
  lo -= padY; hi += padY;
  const X = (f) => padL + f * pw;
  const Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * ph;

  // grid + axes
  ctx.strokeStyle = "#eef1f5";
  ctx.fillStyle = "#6b7686";
  ctx.font = "11px system-ui, sans-serif";
  [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
    ctx.textAlign = f === 0 ? "left" : f === 1 ? "right" : "center";
    ctx.beginPath(); ctx.moveTo(X(f), padT); ctx.lineTo(X(f), padT + ph); ctx.stroke();
    ctx.fillText(f.toFixed(2), X(f), h - 5);
    ctx.fillText(Math.round(f * A.duration_s * 1000) + " ms", X(f), 13);
  });
  ctx.textAlign = "right";
  [0, 0.5, 1].forEach((v) => {
    if (v < lo || v > hi) return;
    ctx.beginPath(); ctx.moveTo(padL, Y(v)); ctx.lineTo(padL + pw, Y(v)); ctx.stroke();
    ctx.fillText(v.toFixed(1), padL - 4, Y(v) + 4);
  });

  ctx.strokeStyle = "rgba(120,128,140,.25)";
  ctx.lineWidth = 0.8;
  A.beats.forEach((b) => {
    ctx.beginPath();
    b.forEach((v, i) => { const x = X(i / (b.length - 1)), y = Y(v); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.stroke();
  });
  ctx.fillStyle = "rgba(31,95,168,.16)";
  ctx.beginPath();
  A.frac.forEach((f, i) => { const x = X(f), y = Y(A.mean[i] + A.sd[i]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
  for (let i = A.frac.length - 1; i >= 0; i--) ctx.lineTo(X(A.frac[i]), Y(A.mean[i] - A.sd[i]));
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "#1f5fa8";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  A.frac.forEach((f, i) => { const x = X(f), y = Y(A.mean[i]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
  ctx.stroke();

  // second derivative
  const c2 = g2.ctx, w2 = g2.w, h2 = g2.h;
  const ph2 = h2 - 10 - 18;
  let lo2 = Infinity, hi2 = -Infinity;
  A.sd2.forEach((v) => { lo2 = Math.min(lo2, v); hi2 = Math.max(hi2, v); });
  const m2 = Math.max(Math.abs(lo2), Math.abs(hi2)) || 1;
  const X2 = (f) => padL + f * (w2 - padL - padR);
  const Y2 = (v) => 10 + (1 - (v + m2) / (2 * m2)) * ph2;
  c2.strokeStyle = "#d5dae2";
  c2.beginPath(); c2.moveTo(padL, Y2(0)); c2.lineTo(w2 - padR, Y2(0)); c2.stroke();
  c2.strokeStyle = "#2e8b57";
  c2.lineWidth = 1.6;
  c2.beginPath();
  A.frac.forEach((f, i) => { const x = X2(f), y = Y2(A.sd2[i]); if (i) c2.lineTo(x, y); else c2.moveTo(x, y); });
  c2.stroke();
  c2.fillStyle = "#6b7686";
  c2.font = "11px system-ui, sans-serif";
  c2.textAlign = "center";
  c2.fillText("fraction of beat (foot to next foot)", padL + (w2 - padL - padR) / 2, h2 - 4);
}

function drawAll() {
  drawTrace();
  drawOverview();
  drawAvg();
}

// ---- trace interaction ----
(function setupTraceInteraction() {
  const cv = $("trace-canvas");
  let drag = null;
  cv.addEventListener("pointerdown", (e) => {
    if (!R) return;
    drag = { x: e.clientX, start: view.start };
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dt = ((e.clientX - drag.x) / cv.clientWidth) * view.len;
    view.start = clampStart(drag.start - dt);
    drawTrace();
    drawOverview();
  });
  const end = () => { drag = null; };
  cv.addEventListener("pointerup", end);
  cv.addEventListener("pointercancel", end);

  const ov = $("overview-canvas");
  let ovDrag = false;
  const jump = (e) => {
    if (!R) return;
    const r = ov.getBoundingClientRect();
    const t = ((e.clientX - r.left - 4) / (r.width - 8)) * R.duration_s;
    view.start = clampStart(t - view.len / 2);
    drawTrace();
    drawOverview();
  };
  ov.addEventListener("pointerdown", (e) => { ovDrag = true; ov.setPointerCapture(e.pointerId); jump(e); });
  ov.addEventListener("pointermove", (e) => { if (ovDrag) jump(e); });
  ov.addEventListener("pointerup", () => { ovDrag = false; });
  ov.addEventListener("pointercancel", () => { ovDrag = false; });

  document.querySelectorAll(".zoom .chip").forEach((chip) => chip.addEventListener("click", () => {
    if (!R) return;
    const center = view.start + view.len / 2;
    const len = Number(chip.dataset.len);
    view.len = len > 0 ? Math.min(len, R.duration_s) : R.duration_s;
    view.start = clampStart(center - view.len / 2);
    document.querySelectorAll(".zoom .chip").forEach((c) => c.classList.toggle("on", c === chip));
    drawTrace();
    drawOverview();
  }));
})();

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if ($("screen-results").classList.contains("active") && R) drawAll(); }, 150);
});

$("btn-again").addEventListener("click", () => { show("screen-start"); updatePending(readQueue().length); showLastInsight(); });

// ---- first-time name screen ----
function showWho() {
  $("who").innerHTML = profile.name ? `Measuring as <b>${esc(profile.name)}</b>` : "";
}
$("btn-welcome").addEventListener("click", () => {
  const name = $("inp-name").value.trim().replace(/\s+/g, " ");
  const err = $("err-welcome");
  if (name.length < 2) { err.textContent = "Please enter your name."; err.hidden = false; return; }
  if (!$("chk-consent").checked) { err.textContent = "Please tick the box to agree before continuing."; err.hidden = false; return; }
  profile.name = name.slice(0, 80);
  store("pp_name", profile.name);
  store("pp_consent_at", new Date().toISOString());
  if (load("pp_name") !== profile.name) {
    err.textContent = "This browser is not allowing the page to remember your name (private mode?). Readings will still work.";
    err.hidden = false;
  }
  showWho();
  show("screen-start");
});
window.addEventListener("online", () => sendQueue());

// ====================================================================
// Boot
// ====================================================================
(function boot() {
  const d = load("duration"), f = load("fps");
  if (d) $("sel-duration").value = d;
  if (f) $("sel-fps").value = f;
  const cam = load("camera");
  if (cam) {
    const o = document.createElement("option");
    o.value = cam;
    o.textContent = "Last used camera";
    $("sel-camera").appendChild(o);
    $("sel-camera").value = cam;
  }
  showWho();
  if (!profile.name) show("screen-welcome");
  updatePending(readQueue().length);
  showLastInsight();
  startEngine();
  sendQueue();
})();
