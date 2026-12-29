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
| `apps_script.gs` | receiver that stores readings in a Google Sheet + Drive (not uploaded to GitHub) |

## Put it online (GitHub Pages, free) — first time only

Already online? Skip to **Updating**.

1. Sign in at github.com (create a free account if needed).
2. **New repository** → name it e.g. `phone-pulse` → **Public** → Create.
3. On the empty repository page click **uploading an existing file**, drag in all files
   from this folder (not the folder itself), then **Commit changes**.
4. **Settings → Pages** → Source: **Deploy from a branch** → Branch: `main`, folder `/ (root)` → Save.
5. After a minute or two the app is at `https://<your-username>.github.io/phone-pulse/`.
   Share that link. It must be https; browsers refuse the camera on plain http.

The repository is public, but it contains only code: recordings stay on each person's phone.

## Saving readings to a Google Sheet (version 2)

Readings (name, local date and time, HR / RMSSD / SDNN for both methods, quality numbers) go to one
row per reading in a Google Sheet. The raw per-frame file, beat list and averaged beat go to Google Drive,
in a folder per person. If a phone is offline, the reading stays on the phone and is sent the next time
the page is opened.

One-time setup (about 10 minutes):

1. Create a new Google Sheet (e.g. "Phone Pulse readings") in the Google account that should hold the data.
2. In the sheet: **Extensions → Apps Script**. Delete what is there, paste the whole of `apps_script.gs`, click Save.
3. **Deploy → New deployment** → gear icon → **Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Click **Deploy**, then **Authorize access**. Google warns that the app is unverified (it is your own
     script): **Advanced → Go to … (unsafe) → Allow**.
4. Copy the **Web app URL** (ends in `/exec`).
5. In `app.js`, near the top, paste it between the quotes: `const UPLOAD_URL = "https://script.google.com/macros/s/…/exec";`
6. Upload the changed files to GitHub (see Updating).
7. Check: open the `/exec` URL in a browser; it should show `{"ok":true,"service":"phone-pulse",…}`.
   Then take one reading on your phone; a row should appear in the `readings` tab.

If you later change `apps_script.gs`: **Deploy → Manage deployments → edit (pencil) → Version: New version → Deploy**.
That keeps the same URL. A *new* deployment would get a new URL.

Notes
- Anyone with the `/exec` URL could post data to the sheet; it is not secret (it is in `app.js`). Fine for a
  small trial; for a larger study move to a backend with sign-in.
- Each person enters their name once per phone and browser. Clearing the browser's site data, or using another
  browser, asks again and creates a new device id.
- Edit the consent sentence in `index.html` (welcome screen) to name you or Atreya as the organiser.

## Daily insight (version 3)

After each reading, the Sheet script compares it with the same person's earlier morning readings and
returns 2–3 lines that appear on the results screen (and stay on the start screen until the next one).
The same text is stored in the sheet's `insight` column. The rules are written out at the top of the
INSIGHT section in `apps_script.gs`:

- only readings taken before 8 am with the phone camera count as morning readings;
- signal quality: good = ≥30 clean beat intervals and ≥50% of the recording usable; fair = ≥30 intervals and
  35–50% usable (heart rate only); anything less gets a "please measure again" message;
- the baseline is the median and robust spread of the person's good morning readings over the last 30 days,
  needing at least 5 earlier mornings; until then the message says the app is still learning their range;
- today is labelled within normal, well rested, mild strain or clear strain; strain on 2–3 mornings in a row
  gives firmer advice; resting heart rate above 100 or below 40 bpm adds a "mention it to a doctor if it keeps
  happening" line.

To change the wording or thresholds, edit `apps_script.gs` in the Sheet and deploy a new version.

## Updating

- In your existing repository: **Add file → Upload files**, drag in the changed files, **Commit changes**.
  Files with the same name replace the old ones; the site updates at the same link within a minute or two.
- If you change `ppg_beats.py` or `phone_core.py`, also raise `APP_VERSION` at the top of
  `app.js` (e.g. "2" → "3") so phones fetch the new Python files instead of cached ones. When you change
  `app.js` or `style.css`, also raise the `?v=` numbers in `index.html`.
- `apps_script.gs` does not need to go to GitHub; it lives in the Google Sheet.
- `ppg_beats.py` here is the beat-detection library the app runs. In `D:\phone_pulse` the same code is
  sections 1-8 of `ppg_beats_v7.py`; `ppg_beats_v8.py` is the version under development (not in the app).

## Using it

- Works best in **Chrome on Android**: the flash and exposure lock are controlled from the page.
- Camera calibration (v7.2): exposure is locked at 30 ms (30 fps) and ISO is adjusted until the red
  brightness is 70-160. If the picture is still too dark at ISO 1600, the exposure is lengthened up to
  50 ms (20-25 fps); if it is still too bright at the phone's lowest ISO, the exposure is shortened down to
  3 ms (no frame-rate cost). The setting that worked is saved on the phone and re-checked on every
  reading. While the camera is being adjusted the screen shows a 'keep your finger steady' message
  instead of the live pulse trace.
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
