# Phone Pulse (web app)

Fingertip PPG from the phone camera, analysed entirely in the phone's browser.
The camera page measures the mean red and green brightness of the centre of each
video frame; `phone_core.py` then runs the same steps as `phone_ppg_trace.py`
(channel choice, 2 s skip, 200 Hz spline, 0.3–10 Hz band-pass, `ppg_beats.run_pipeline`)
inside Pyodide. Nothing is uploaded anywhere.

## Files

| File | What it does |
|---|---|
| `index.html`, `style.css` | the page |
| `app.js` | camera, flash, exposure lock, live signal check, results plots, downloads |
| `worker.js` | loads Pyodide + numpy + scipy and runs the Python analysis off the main thread |
| `phone_core.py` | browser version of `phone_ppg_trace.main()` (no OpenCV / matplotlib) |
| `ppg_beats.py` | copy of `D:\phone_pulse\ppg_beats.py`, unchanged |

## Put it online (GitHub Pages, free)

1. Sign in at github.com (create a free account if needed).
2. **New repository** → name it e.g. `phone-pulse` → **Public** → Create.
3. On the empty repository page click **uploading an existing file**, drag in all files
   from this folder (not the folder itself), then **Commit changes**.
4. **Settings → Pages** → Source: **Deploy from a branch** → Branch: `main`, folder `/ (root)` → Save.
5. After a minute or two the app is at `https://<your-username>.github.io/phone-pulse/`.
   Share that link. It must be https; browsers refuse the camera on plain http.

The repository is public, but it contains only code: recordings stay on each person's phone.

## Updating

- Edit the files and upload them again to the repository (same place; GitHub replaces them).
- If you change `ppg_beats.py` or `phone_core.py`, also raise `APP_VERSION` at the top of
  `app.js` (e.g. "1" → "2") so phones fetch the new Python files instead of cached ones.
- If you change `ppg_beats.py` in `D:\phone_pulse`, copy it here too.

## Using it

- Works best in **Chrome on Android**: the flash and exposure lock are controlled from the page.
- On iPhones the flash usually can't be switched on from a web page; use bright light behind the finger.
- The first visit downloads the analysis engine (~30 MB, from cdn.jsdelivr.net); later visits use the cache.
- *Analyse a video from the gallery* measures an existing recording (it plays once at normal speed).

## Re-analysing a phone recording on the laptop

Each result offers `<name>_raw.txt` (per-frame time, red, green, saturated fraction). On the laptop:

    python phone_core.py phone_20261124_201500_raw.txt

prints HR / RMSSD / SDNN and writes `<name>.txt`, `<name>_beats.txt`, `<name>_avg_beat.txt`
(same formats as `phone_ppg_trace.py`). `ppg_beats.py` must be in the same folder.

## Testing a local copy

The camera needs https or `localhost`. On the laptop: `python -m http.server 8000` in this folder and
open `http://localhost:8000` (the laptop webcam works for checking the page; for real readings use the phone).
