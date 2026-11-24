"""
Browser version of phone_ppg_trace.py (runs in the phone's browser through Pyodide).

The camera page measures, for every video frame, the mean red and green brightness of
the centre of the frame and the share of saturated red pixels. analyse() then does
exactly what phone_ppg_trace.main() does after reading the video: choose the channel,
skip the first seconds, flip, resample to 200 Hz, band-pass, and run ppg_beats.

It returns JSON for the results page plus the same text files the desktop script
writes (<name>.txt, <name>_beats.txt, <name>_avg_beat.txt) and <name>_raw.txt with
the per-frame values, so a phone recording can be re-analysed on the laptop:

    python phone_core.py phone_20261124_201500_raw.txt
"""
import json
import math
import os
import sys

import numpy as np
from scipy.interpolate import CubicSpline
from scipy.signal import butter, filtfilt

import ppg_beats as pb

# same settings as phone_ppg_trace.py
SKIP_SECONDS = 2.0
RESAMPLE_HZ = 200
LOW_HZ = 0.3
HIGH_HZ = 10.0
CROP = 0.5
CLIP_LEVEL = 250
CLIP_MAX_FRACTION = 0.10
MIN_GREEN_MEAN = 10.0

MIN_ANALYSIS_SECONDS = 10.0   # after skipping the start
PLOT_HZ = 50                  # trace sent to the page for drawing
MAX_BEATS_SENT = 60           # individual beats drawn behind the averaged beat


def _arr(x):
    """Accept numpy arrays, lists, or Pyodide proxies of JS typed arrays."""
    if hasattr(x, "to_py"):
        x = x.to_py()
    return np.asarray(x, dtype=float)


def _num(v, nd=None):
    """JSON-safe number (NaN -> None)."""
    if v is None:
        return None
    v = float(v)
    if not math.isfinite(v):
        return None
    return round(v, nd) if nd is not None else v


def _list(a, nd=4):
    return [None if not math.isfinite(v) else round(float(v), nd) for v in np.asarray(a, float)]


def choose_channel(red, green, red_clip):
    clip = float(np.median(red_clip))
    if clip > CLIP_MAX_FRACTION and green.mean() >= MIN_GREEN_MEAN:
        return "green", green, clip, f"red channel saturated in {clip:.0%} of pixels -> using green channel"
    if clip > CLIP_MAX_FRACTION:
        return "red", red, clip, f"red channel saturated in {clip:.0%} of pixels, but green is too dark -> using red"
    return "red", red, clip, ""


def fmt_spans(spans):
    return ", ".join(f"{a:.1f}-{b:.1f}" for a, b in spans) or "none"


def raw_text(name, ts, red, green, red_clip, meta):
    lines = [f"# source\t{name}"]
    for k, v in (meta or {}).items():
        lines.append(f"# {k}\t{v}")
    lines.append("time_s\tred_mean\tgreen_mean\tred_saturated_fraction")
    t0 = ts[0] if len(ts) else 0.0
    for t, r, g, c in zip(ts, red, green, red_clip):
        lines.append(f"{t - t0:.5f}\t{r:.4f}\t{g:.4f}\t{c:.4f}")
    return "\n".join(lines) + "\n"


def analyse(ts, red, green, red_clip, name="phone_recording", meta_json="{}"):
    """Returns a JSON string. On failure: {"ok": false, "error": "..."}."""
    try:
        return json.dumps(_analyse(_arr(ts), _arr(red), _arr(green), _arr(red_clip), str(name),
                                   json.loads(str(meta_json) or "{}")))
    except Exception as e:  # report to the page instead of crashing the worker
        return json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"})


def _analyse(ts, red, green, red_clip, name, meta):
    files = {f"{name}_raw.txt": raw_text(name, ts, red, green, red_clip, meta)}
    if len(ts) < 2:
        return {"ok": False, "error": "No camera frames were recorded.", "files": files}

    channel, raw, clip, channel_note = choose_channel(red, green, red_clip)

    keep = ts > ts[0] + SKIP_SECONDS
    ts, sig = ts[keep], -raw[keep]             # more blood = darker frame, so flip
    ts, idx = np.unique(ts, return_index=True)
    sig = sig[idx]
    if len(ts) < 20 or ts[-1] - ts[0] < MIN_ANALYSIS_SECONDS:
        return {"ok": False, "files": files,
                "error": f"Recording too short to analyse (need at least "
                         f"{MIN_ANALYSIS_SECONDS + SKIP_SECONDS:.0f} s)."}
    fps = 1.0 / np.median(np.diff(ts))

    t = np.arange(ts[0], ts[-1], 1.0 / RESAMPLE_HZ)
    x = CubicSpline(ts, sig)(t)

    high = min(HIGH_HZ, 0.8 * fps / 2)
    b, a = butter(2, [LOW_HZ, high], btype="band", fs=RESAMPLE_HZ)
    ppg = filtfilt(b, a, x)
    b, a = butter(2, LOW_HZ, btype="high", fs=RESAMPLE_HZ)
    unfiltered = filtfilt(b, a, x)
    sdppg = np.gradient(np.gradient(ppg, t), t)

    res = pb.run_pipeline(ppg, RESAMPLE_HZ)
    segs, hrv, avg = res["segments"], res["hrv"], res["avg"]
    valid_ids, best_ids = res["valid_ids"], res["best_ids"]

    t0 = ts[0]
    tt = t - t0
    all_peaks = [(k, pk) for k, s in enumerate(segs) for pk in s["peaks"]]
    used = [pk for k, pk in all_peaks if pk["valid"] and k in valid_ids]
    rejected = [pk for _, pk in all_peaks if not pk["valid"]]
    reasons = {}
    for pk in rejected:
        reasons[pk["removed_by"]] = reasons.get(pk["removed_by"], 0) + 1

    def seg_span(s):
        vp = [pk for pk in s["peaks"] if pk["valid"]]
        start = vp[0]["foot"] if vp[0]["foot"] is not None else vp[0]["idx"]
        return float(tt[start]), float(tt[vp[-1]["idx"]])

    valid_spans = [seg_span(segs[k]) for k in valid_ids]
    best_spans = [seg_span(segs[k]) for k in best_ids]
    noisy_spans = [(float(tt[s]), float(tt[e - 1])) for s, e in pb._runs(res["noisy"])]
    valid_seconds = sum(b_ - a_ for a_, b_ in valid_spans)

    # ---- text files, same layout as phone_ppg_trace.py ----
    extra = "".join(f"# {k}\t{v}\n" for k, v in (meta or {}).items())
    header = (
        f"# source_video\t{name}\n"
        f"# frame_rate_fps\t{fps:.3f}\n"
        f"# seconds_skipped_at_start\t{SKIP_SECONDS}\n"
        f"# resampled_hz\t{RESAMPLE_HZ}\n"
        f"# bandpass_hz\t{LOW_HZ}-{high:.1f}\n"
        f"# beats_detected\t{len(used)}\n"
        f"# heart_rate_bpm_peak_to_peak\t{hrv['peak']['hr_bpm']:.1f}\n"
        f"# rmssd_ms_peak_to_peak\t{hrv['peak']['rmssd_ms']:.1f}\n"
        f"# sdnn_ms_peak_to_peak\t{hrv['peak']['sdnn_ms']:.1f}\n"
        f"# heart_rate_bpm_foot_to_foot\t{hrv['foot']['hr_bpm']:.1f}\n"
        f"# rmssd_ms_foot_to_foot\t{hrv['foot']['rmssd_ms']:.1f}\n"
        f"# sdnn_ms_foot_to_foot\t{hrv['foot']['sdnn_ms']:.1f}\n"
        f"# red_channel_min_max\t{red.min():.1f}\t{red.max():.1f}\n"
        f"# channel_used\t{channel}\n"
        f"# centre_crop_fraction\t{CROP}\n"
        f"# red_saturated_pixel_fraction\t{clip:.3f}\n"
        f"# typical_swing_std\t{res['scale']:.4f}\n"
        f"# noisy_stretches_ignored_s\t{fmt_spans(noisy_spans)}\n"
        f"# valid_segments_s\t{fmt_spans(valid_spans)}\n"
        f"# best_segment_s\t{fmt_spans(best_spans)}\n"
        f"{extra}"
        f"time_s\tppg_filtered\tppg_unfiltered\tsecond_derivative\tbeat_peak"
    )
    is_peak = np.zeros(len(t), dtype=int)
    is_peak[[pk["idx"] for pk in used]] = 1
    rows = [header]
    for i in range(len(t)):
        rows.append(f"{tt[i]:.4f}\t{ppg[i]:.5f}\t{unfiltered[i]:.5f}\t{sdppg[i]:.3f}\t{is_peak[i]:d}")
    files[f"{name}.txt"] = "\n".join(rows) + "\n"

    mr = res["median_rise"]
    lines = [f"# source_video\t{name}",
             f"# median_rise_time_s\t{(mr if mr else float('nan')):.4f}",
             "peak_time_s\tfoot_time_s\theight\tvalid\tremoved_by\tsegment\t"
             "segment_valid\tbest_segment\tmorph_dist\tmorph_thresh\tfoot_removed_time_s"]
    for k, pk in all_peaks:
        foot = f"{tt[pk['foot']]:.4f}" if pk["foot"] is not None else ""
        foot_rm = f"{tt[pk['foot_removed']]:.4f}" if pk["foot_removed"] is not None else ""
        md = f"{pk['morph_dist']:.4f}" if pk["morph_dist"] is not None else ""
        mt = f"{pk['morph_thresh']:.4f}" if pk["morph_thresh"] is not None else ""
        lines.append(f"{tt[pk['idx']]:.4f}\t{foot}\t{pk['amp']:.4f}\t{int(pk['valid'])}\t"
                     f"{pk['removed_by'] or ''}\t{k}\t{int(k in valid_ids)}\t{int(k in best_ids)}\t"
                     f"{md}\t{mt}\t{foot_rm}")
    files[f"{name}_beats.txt"] = "\n".join(lines) + "\n"

    avg_out = None
    if avg is not None:
        dur = avg["mean_duration_s"]
        t_beat = avg["frac"] * dur
        avg_sd2 = np.gradient(np.gradient(avg["mean"], t_beat), t_beat)
        avg_header = (
            f"# source_video\t{name}\n"
            f"# beats_averaged\t{len(avg['beats'])}\n"
            f"# mean_beat_duration_s\t{dur:.4f}\n"
            f"# alignment\tfoot to foot, each beat stretched to equal length; "
            f"foot = 0, systolic peak = 1\n"
            f"# channel_used\t{channel}\n"
            f"# bandpass_hz\t{LOW_HZ}-{high:.1f}\n"
            f"beat_fraction\ttime_at_mean_duration_s\tmean_beat\tsd_beat\tsecond_derivative"
        )
        rows = [avg_header]
        for i in range(len(avg["frac"])):
            rows.append(f"{avg['frac'][i]:.4f}\t{t_beat[i]:.4f}\t{avg['mean'][i]:.5f}\t"
                        f"{avg['sd'][i]:.5f}\t{avg_sd2[i]:.3f}")
        files[f"{name}_avg_beat.txt"] = "\n".join(rows) + "\n"
        step = max(1, len(avg["beats"]) // MAX_BEATS_SENT)
        avg_out = {
            "n": len(avg["beats"]),
            "duration_s": _num(dur, 4),
            "frac": _list(avg["frac"]),
            "mean": _list(avg["mean"]),
            "sd": _list(avg["sd"]),
            "sd2": _list(avg_sd2, 3),
            "beats": [_list(v[::2], 3) for v in avg["beats"][::step][:MAX_BEATS_SENT]],
        }

    # ---- data for the results page ----
    dec = max(1, RESAMPLE_HZ // PLOT_HZ)

    def pts(peaks, key):
        out = []
        for pk in peaks:
            i = pk[key]
            if i is not None:
                out.append([round(float(tt[i]), 4), round(float(ppg[i]), 4)])
        return out

    rejected_out = {}
    for pk in rejected:
        rejected_out.setdefault(pk["removed_by"], []).append(
            [round(float(tt[pk["idx"]]), 4), round(float(ppg[pk["idx"]]), 4)])

    clean = ~res["noisy"]
    if clean.any():
        lo_y, hi_y = np.percentile(np.r_[ppg[clean], unfiltered[clean]], [0.5, 99.5])
    else:
        lo_y, hi_y = np.percentile(ppg, [0.5, 99.5])
    pad = 0.35 * (hi_y - lo_y)

    def hrv_out(h):
        return {"hr_bpm": _num(h["hr_bpm"], 1), "rmssd_ms": _num(h["rmssd_ms"], 1),
                "sdnn_ms": _num(h["sdnn_ms"], 1), "n_ibi": int(h["n_ibi"])}

    duration = float(tt[-1])
    return {
        "ok": True,
        "name": name,
        "fps": _num(fps, 2),
        "duration_s": _num(duration, 1),
        "channel": channel,
        "channel_note": channel_note,
        "red_min": _num(red.min(), 1), "red_max": _num(red.max(), 1),
        "clip": _num(clip, 3),
        "bandpass": f"{LOW_HZ}-{high:.1f} Hz",
        "hrv": {"peak": hrv_out(hrv["peak"]), "foot": hrv_out(hrv["foot"])},
        "beats_used": len(used),
        "peaks_found": len(all_peaks),
        "rejected_counts": reasons,
        "valid_segments": len(valid_ids),
        "valid_seconds": _num(valid_seconds, 1),
        "valid_share": _num(valid_seconds / duration if duration > 0 else 0, 3),
        "spans": {"noisy": noisy_spans, "valid": valid_spans, "best": best_spans},
        "trace": {"t": _list(tt[::dec], 3), "ppg": _list(ppg[::dec]),
                  "unfiltered": _list(unfiltered[::dec])},
        "frames_t": _list(ts - t0, 4),
        "ylim": [_num(lo_y - pad, 4), _num(hi_y + pad, 4)],
        "peaks": pts(used, "idx"),
        "feet": pts(used, "foot"),
        "rejected": rejected_out,
        "dropped_feet": pts([pk for pk in rejected if pk["foot_removed"] is not None], "foot_removed"),
        "avg": avg_out,
        "meta": meta,
        "files": files,
    }


def _read_raw(path):
    meta, rows = {}, []
    with open(path) as f:
        for line in f:
            line = line.rstrip("\n")
            if line.startswith("#"):
                parts = line[1:].strip().split("\t", 1)
                if len(parts) == 2:
                    meta[parts[0]] = parts[1]
            elif line and not line.startswith("time_s"):
                rows.append([float(v) for v in line.split("\t")])
    a = np.array(rows)
    return a[:, 0], a[:, 1], a[:, 2], a[:, 3], meta


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else input("Path to _raw.txt: ").strip().strip('"')
    ts, red, green, clip, meta = _read_raw(path)
    name = os.path.basename(path).replace("_raw.txt", "")
    out = _analyse(ts, red, green, clip, name, {})
    if not out["ok"]:
        sys.exit(out["error"])
    for key, label in (("peak", "Peak-to-peak"), ("foot", "Foot-to-foot")):
        h = out["hrv"][key]
        print(f"{label}: HR {h['hr_bpm']} bpm | RMSSD {h['rmssd_ms']} ms | SDNN {h['sdnn_ms']} ms "
              f"| {h['n_ibi']} intervals")
    folder = os.path.dirname(os.path.abspath(path))
    for fname, text in out["files"].items():
        if fname.endswith("_raw.txt"):
            continue
        with open(os.path.join(folder, fname), "w") as f:
            f.write(text)
        print(f"Saved {fname}")
