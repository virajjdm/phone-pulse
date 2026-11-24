// Runs the Python analysis (phone_core.py + ppg_beats.py) inside Pyodide, off the main thread,
// so the camera page stays smooth while the engine downloads and while a recording is analysed.
"use strict";

let analyseFn = null;

function post(msg) { self.postMessage(msg); }

async function init(indexURL, version) {
  post({ type: "status", text: "Downloading the analysis engine (first time only)…" });
  importScripts(indexURL + "pyodide.js");
  const pyodide = await loadPyodide({ indexURL });
  post({ type: "status", text: "Loading numpy and scipy…" });
  await pyodide.loadPackage(["numpy", "scipy"]);
  post({ type: "status", text: "Loading the pulse pipeline…" });
  const dir = "/home/pyodide/ppg";
  pyodide.FS.mkdirTree(dir);
  for (const f of ["ppg_beats.py", "phone_core.py"]) {
    const r = await fetch(f + "?v=" + version);
    if (!r.ok) throw new Error("Could not load " + f + " (" + r.status + ")");
    pyodide.FS.writeFile(dir + "/" + f, await r.text());
  }
  pyodide.runPython(`import sys\nsys.path.insert(0, "${dir}")`);
  analyseFn = pyodide.pyimport("phone_core").analyse;
  post({ type: "ready" });
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === "init") {
    try {
      await init(m.indexURL, m.version);
    } catch (err) {
      post({ type: "fatal", text: String(err && err.message ? err.message : err) });
    }
  } else if (m.type === "analyse") {
    try {
      const json = analyseFn(m.ts, m.red, m.green, m.clip, m.name, JSON.stringify(m.meta || {}));
      post({ type: "result", json });
    } catch (err) {
      post({ type: "result", json: JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }) });
    }
  }
};
