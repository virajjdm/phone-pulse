"""
Beat detection and validation for phone-video fingertip PPG.

Adapted from the wrist-pulse pipeline (clean_final4.py / helpers1.py, written
for a 500 Hz radial sensor).  Differences from that pipeline:
  - the sample rate is passed in (no global FS = 500)
  - thresholds that were in sensor units (prominence 50, amplitude 50) are
    relative to the recording itself
  - cleaning uses overlapping windows; a moment is bad only if EVERY window
    covering it is bad, and the end of the recording is covered too
  - foot = lowest point between the previous peak and the current peak
  - beats from all valid segments are used, not only the best segment

Pipeline (run_pipeline):
  1. clean     : mark too-big (finger movement), too-flat (finger off) and
                 non-pulse-like stretches; clean runs become segments
  2. peaks/feet: find_peaks per segment, foot = lowest point since previous peak
  3. amplitude : no foot ("no_foot"), or beat height (peak - foot) too small vs
                 the median beat ("amp")
  4. IBI bio   : 0.4-1.5 s; too short drops the later peak, too long splits
  5. IBI median: 0.7-1.3 x median IBI, same rules
  5b. rise time: foot-to-peak time outside 0.5-1.5 x median -> foot dropped,
                 peak invalid, segment split (a valid beat is always foot-peak-foot)
  6. foot drift: end foot moved more than 0.5 x beat height from start foot
  7. morphology: foot-to-foot beat shape too far from the segment's median beat
  8. segments  : valid = at least MIN_SEGMENT_PEAKS valid peaks; best = most
"""
import numpy as np
from scipy.interpolate import interp1d
from scipy.signal import find_peaks, periodogram

# ---- cleaning ----
NOISE_WIN_S = 2.0          # window used to judge local signal size
NOISE_STEP_S = 0.1         # windows overlap: 0-2 s, 0.1-2.1 s, ...
NOISE_FACTOR = 3.0         # too big: window std > this x median window std
FLAT_FACTOR = 0.2          # too flat: window std < this x median window std
RATIO_WIN_S = 3.0          # window for the pulse-band power check
RATIO_BAND = (0.8, 5.0)    # Hz, where pulse power should be
RATIO_THRESH = 0.35        # min share of power inside RATIO_BAND

# ---- peaks / feet ----
PEAK_DISTANCE_S = 0.35     # min spacing between candidate peaks
PEAK_PROM_FRAC = 0.5       # prominence = this x typical window std
FIRST_FOOT_LOOKBACK_S = 1.5  # first peak of a segment has no previous peak: look back this far

# ---- beat checks (values from clean_final4 unless noted) ----
AMP_FRAC = 0.3             # beat height < this x median height -> rejected (was absolute 50)
BIO_IBI_LO, BIO_IBI_HI = 0.4, 1.5
IBI_LO, IBI_HI = 0.7, 1.3
RISE_LO, RISE_HI = 0.5, 1.5  # foot-to-peak time outside this x median -> foot unusable (new)
FOOT_DRIFT_FRAC = 0.5
MORPH_MIN_BEATS = 5
MORPH_RESAMPLE_N = 200
MORPH_K = 4.5
MORPH_FLOOR = 0.25
MAD_TO_SD = 1.4826
MIN_SEGMENT_PEAKS = 6      # a segment needs this many valid peaks to count as valid


# ============================================================
# 1. Cleaning
# ============================================================

def _window_starts(n, win, step):
    starts = np.arange(0, n - win + 1, step)
    if len(starts) == 0 or starts[-1] != n - win:
        starts = np.r_[starts, n - win]        # last window ends exactly at the end
    return starts


def _bad_where_all_windows_bad(n, starts, win, win_bad):
    """True for samples where every window covering them is bad."""
    covering = np.zeros(n + 1)
    covering_bad = np.zeros(n + 1)
    for s, wb in zip(starts, win_bad):
        covering[s] += 1
        covering[s + win] -= 1
        if wb:
            covering_bad[s] += 1
            covering_bad[s + win] -= 1
    covering = np.cumsum(covering)[:n]
    covering_bad = np.cumsum(covering_bad)[:n]
    return (covering_bad >= covering) & (covering > 0)


def clean_mask(ppg, fs):
    """
    Returns (scale, noisy, parts):
      scale - typical swing size (median std of the overlapping windows)
      noisy - bool per sample
      parts - dict of the separate reasons ("big_or_flat", "not_pulse")
    """
    n = len(ppg)
    step = max(1, int(NOISE_STEP_S * fs))

    win = min(int(NOISE_WIN_S * fs), n)
    starts = _window_starts(n, win, step)
    stds = np.array([ppg[s:s + win].std() for s in starts])
    scale = float(np.median(stds))
    size_bad = (stds > NOISE_FACTOR * scale) | (stds < FLAT_FACTOR * scale)
    big_or_flat = _bad_where_all_windows_bad(n, starts, win, size_bad)

    rwin = min(int(RATIO_WIN_S * fs), n)
    rstarts = _window_starts(n, rwin, step)
    ratios = np.zeros(len(rstarts))
    for k, s in enumerate(rstarts):
        f, p = periodogram(ppg[s:s + rwin], fs)
        total = p.sum()
        if total > 0:
            ratios[k] = p[(f >= RATIO_BAND[0]) & (f <= RATIO_BAND[1])].sum() / total
    not_pulse = _bad_where_all_windows_bad(n, rstarts, rwin, ratios <= RATIO_THRESH)

    noisy = big_or_flat | not_pulse
    return scale, noisy, {"big_or_flat": big_or_flat, "not_pulse": not_pulse}


def _runs(mask):
    """(start, end_exclusive) of each run of True."""
    idx = np.flatnonzero(mask)
    if len(idx) == 0:
        return []
    breaks = np.flatnonzero(np.diff(idx) > 1)
    starts = np.r_[idx[0], idx[breaks + 1]]
    ends = np.r_[idx[breaks], idx[-1]] + 1
    return list(zip(starts, ends))


# ============================================================
# 2. Peaks and feet
# ============================================================

def _new_peak(idx, foot, ppg):
    amp = float(ppg[idx] - ppg[foot]) if foot is not None else float("nan")
    return {"idx": int(idx), "foot": foot, "foot_removed": None, "amp": amp, "valid": True,
            "removed_by": None, "breaks_after": False,
            "morph_dist": None, "morph_thresh": None}


def detect_peaks_and_feet(ppg, segments, fs, scale):
    for seg in segments:
        s, e = seg["start"], seg["end"]
        local, _ = find_peaks(ppg[s:e], distance=max(1, int(PEAK_DISTANCE_S * fs)),
                              prominence=PEAK_PROM_FRAC * scale)
        peaks = []
        prev = None
        for lp in local:
            p = s + lp
            lo = prev if prev is not None else max(s, p - int(FIRST_FOOT_LOOKBACK_S * fs))
            foot = lo + int(np.argmin(ppg[lo:p + 1]))
            if foot in (lo, p):
                foot = None            # no real dip between the two peaks (or dip outside segment)
            peaks.append(_new_peak(p, foot, ppg))
            prev = p
        seg["peaks"] = peaks
    return segments


# ============================================================
# 3. Amplitude
# ============================================================

def amplitude_filter(segments):
    amps = [pk["amp"] for seg in segments for pk in seg["peaks"] if not np.isnan(pk["amp"])]
    if not amps:
        return segments, float("nan")
    limit = AMP_FRAC * float(np.median(amps))
    for seg in segments:
        for pk in seg["peaks"]:
            if not pk["valid"]:
                continue
            if pk["foot"] is None:             # no dip before it: not a beat (a valid beat is foot-peak-foot)
                pk["valid"], pk["removed_by"] = False, "no_foot"
            elif pk["amp"] < limit:
                pk["valid"], pk["removed_by"] = False, "amp"
    return segments, limit


# ============================================================
# 4-5. IBI passes
# ============================================================

def _split_segment(seg, pos):
    """Peak at position pos is the LAST peak of the left part."""
    peaks = seg["peaks"]
    peaks[pos]["breaks_after"] = True
    left = {"start": seg["start"], "end": peaks[pos]["idx"] + 1, "peaks": peaks[:pos + 1]}
    rest = peaks[pos + 1:]
    right = {"start": rest[0]["idx"], "end": seg["end"], "peaks": rest} if rest else None
    return left, right


def _ibi_pass_on_segment(seg, lo, hi, label, fs):
    valid = [i for i, pk in enumerate(seg["peaks"]) if pk["valid"]]
    k = 0
    while k < len(valid) - 1:
        pi, pj = seg["peaks"][valid[k]], seg["peaks"][valid[k + 1]]
        ibi = (pj["idx"] - pi["idx"]) / fs
        if lo <= ibi <= hi:
            k += 1
        elif ibi < lo:
            pj["valid"], pj["removed_by"] = False, label   # drop the later peak, keep anchor
            valid.pop(k + 1)
        else:
            left, right = _split_segment(seg, valid[k])   # gap: missed beat(s), split here
            return left, right, True
    return seg, None, False


def _ibi_pass(segments, lo, hi, label, fs):
    result = []
    for seg in segments:
        while True:
            seg, right, did_break = _ibi_pass_on_segment(seg, lo, hi, label, fs)
            result.append(seg)
            if not did_break or right is None:
                break
            seg = right
    return result


def _valid_ibis_per_segment(segments, fs):
    out = []
    for seg in segments:
        idx = [pk["idx"] for pk in seg["peaks"] if pk["valid"]]
        out.append(np.diff(idx) / fs)
    return out


def ibi_median_pass(segments, fs):
    ibis = np.concatenate(_valid_ibis_per_segment(segments, fs) or [np.array([])])
    if len(ibis) == 0:
        return segments, None
    med = float(np.median(ibis))
    return _ibi_pass(segments, IBI_LO * med, IBI_HI * med, "ibi_med_lo", fs), med


# ============================================================
# Foot timing: foot-to-peak (rise) time far from the median
# ============================================================

def foot_timing_check(segments, fs):
    """
    A foot whose rise time (foot to peak) is far from the median is not a real
    beat onset - e.g. it lies in a missed beat's trough, or the beat is abnormal.
    A valid beat is always foot-peak-foot, so the foot is dropped AND its peak is
    marked invalid ("rise_time"), and the segment is split there.
    The dropped foot is kept in "foot_removed" for inspection.
    """
    rises = [(pk["idx"] - pk["foot"]) / fs for s in segments for pk in s["peaks"]
             if pk["valid"] and pk["foot"] is not None]
    if not rises:
        return segments, None
    med = float(np.median(rises))
    result = []
    for s in segments:
        rejected = set()
        for pk in s["peaks"]:
            if pk["valid"] and pk["foot"] is not None:
                rise = (pk["idx"] - pk["foot"]) / fs
                if not (RISE_LO * med <= rise <= RISE_HI * med):
                    pk["foot_removed"], pk["foot"] = pk["foot"], None
                    pk["valid"], pk["removed_by"] = False, "rise_time"
                    rejected.add(id(pk))
        result.extend(_split_at_rejected(s, rejected) if rejected else [s])
    return result, med


# ============================================================
# 6-7. Foot drift and morphology
# ============================================================

def _split_at_rejected(seg, rejected_ids):
    subs, bucket, prev_boundary = [], [], None
    for pk in seg["peaks"]:
        bucket.append(pk)
        if id(pk) in rejected_ids and any(p["valid"] for p in bucket):
            start = seg["start"] if prev_boundary is None else prev_boundary + 1
            subs.append({"start": start, "end": pk["idx"] + 1, "peaks": bucket})
            bucket, prev_boundary = [], pk["idx"]
    if bucket:
        start = seg["start"] if prev_boundary is None else prev_boundary + 1
        subs.append({"start": start, "end": seg["end"], "peaks": bucket})
    return subs


def foot_drift_pass(ppg, segments):
    result = []
    for seg in segments:
        vp = [pk for pk in seg["peaks"] if pk["valid"]]
        rejected = set()
        for cur, nxt in zip(vp[:-1], vp[1:]):
            if cur["foot"] is None or nxt["foot"] is None:
                continue
            v_s, v_e, v_pk = ppg[cur["foot"]], ppg[nxt["foot"]], ppg[cur["idx"]]
            height = v_pk - v_s
            if height > 0 and abs(v_e - v_s) > FOOT_DRIFT_FRAC * height:
                cur["valid"], cur["removed_by"] = False, "foot_drift"
                rejected.add(id(cur))
        result.extend(_split_at_rejected(seg, rejected) if rejected else [seg])
    return result


def normalize_beat(v):
    """Remove the straight line from start foot to end foot; scale foot = 0, peak = 1."""
    vd = v - np.linspace(v[0], v[-1], len(v))
    vd = vd - vd[0]
    vmax = vd.max()
    return np.zeros_like(vd) if vmax <= 1e-9 else vd / vmax


def resample_beat(v, n=MORPH_RESAMPLE_N):
    x_old, x_new = np.linspace(0, 1, len(v)), np.linspace(0, 1, n)
    return interp1d(x_old, v, kind="cubic" if len(v) >= 4 else "linear", assume_sorted=True)(x_new)


def _beats_of(seg, n_samples):
    """(foot_start, peak, foot_end, anchor_peak) from consecutive valid peaks."""
    vp = [pk for pk in seg["peaks"] if pk["valid"]]
    out = []
    for cur, nxt in zip(vp[:-1], vp[1:]):
        fs_, fe = cur["foot"], nxt["foot"]
        if fs_ is None or fe is None or not (0 <= fs_ < cur["idx"] < fe < n_samples):
            continue
        out.append((fs_, cur["idx"], fe, cur))
    return out


def morphology_pass(ppg, segments):
    result = []
    for seg in segments:
        beats = [b for b in _beats_of(seg, len(ppg)) if ppg[b[1]] > ppg[b[0]]]
        if len(beats) < MORPH_MIN_BEATS:
            result.append(seg)
            continue
        vecs = np.array([resample_beat(normalize_beat(ppg[a:c + 1])) for a, _, c, _ in beats])
        template = np.median(vecs, axis=0)
        dist = np.sqrt(np.mean((vecs - template) ** 2, axis=1))
        m = float(np.median(dist))
        spread = MAD_TO_SD * float(np.median(np.abs(dist - m)))
        thresh = max(m + MORPH_K * spread, MORPH_FLOOR)
        rejected = set()
        for (_, _, _, anchor), d in zip(beats, dist):
            anchor["morph_dist"], anchor["morph_thresh"] = float(d), thresh
            if d > thresh:
                anchor["valid"], anchor["removed_by"] = False, "morphology"
                rejected.add(id(anchor))
        result.extend(_split_at_rejected(seg, rejected) if rejected else [seg])
    return result


# ============================================================
# 8. Segments, HR / HRV, averaged beat
# ============================================================

def _hrv_stats(runs, fs):
    """runs: list of sample-index sequences (peaks or feet), each one unbroken run."""
    ibis = [np.diff(np.asarray(r)) / fs for r in runs if len(r) > 1]
    all_ibis = np.concatenate(ibis) if ibis else np.array([])
    succ = np.concatenate([np.diff(x) for x in ibis]) if ibis else np.array([])
    return {
        "n_ibi": len(all_ibis),
        "hr_bpm": 60.0 / all_ibis.mean() if len(all_ibis) else float("nan"),
        "sdnn_ms": 1000 * all_ibis.std(ddof=1) if len(all_ibis) > 1 else float("nan"),
        "rmssd_ms": 1000 * np.sqrt(np.mean(succ ** 2)) if len(succ) else float("nan"),
        "mean_ibi_s": all_ibis.mean() if len(all_ibis) else float("nan"),
    }


def run_pipeline(ppg, fs):
    scale, noisy, parts = clean_mask(ppg, fs)
    segments = [{"start": int(s), "end": int(e), "peaks": []} for s, e in _runs(~noisy)]
    segments = detect_peaks_and_feet(ppg, segments, fs, scale)
    segments, amp_limit = amplitude_filter(segments)
    segments = _ibi_pass(segments, BIO_IBI_LO, BIO_IBI_HI, "ibi_bio_lo", fs)
    segments, median_ibi = ibi_median_pass(segments, fs)
    segments, median_rise = foot_timing_check(segments, fs)
    segments = foot_drift_pass(ppg, segments)
    segments = morphology_pass(ppg, segments)
    segments = [s for s in segments if s["peaks"]]

    counts = [sum(pk["valid"] for pk in s["peaks"]) for s in segments]
    valid_ids = [k for k, c in enumerate(counts) if c >= MIN_SEGMENT_PEAKS]
    best_count = max((counts[k] for k in valid_ids), default=0)
    best_ids = [k for k in valid_ids if counts[k] == best_count]

    # HR / HRV, two ways: peak-to-peak and foot-to-foot intervals.
    # Intervals only between consecutive valid peaks (or their feet) inside a valid
    # segment; successive differences only between consecutive intervals of one run.
    peak_runs, foot_runs = [], []
    for k in valid_ids:
        vp = [pk for pk in segments[k]["peaks"] if pk["valid"]]
        peak_runs.append([pk["idx"] for pk in vp])
        run = []
        for pk in vp:
            if pk["foot"] is None:         # a missing foot breaks the foot-to-foot run
                foot_runs.append(run)
                run = []
            else:
                run.append(pk["foot"])
        foot_runs.append(run)
    hrv = {"peak": _hrv_stats(peak_runs, fs), "foot": _hrv_stats(foot_runs, fs)}

    # averaged beat (stretched foot-to-foot) from every valid segment
    beats = [b for k in valid_ids for b in _beats_of(segments[k], len(ppg))]
    avg = None
    if len(beats) >= 3:
        vecs = np.array([resample_beat(normalize_beat(ppg[a:c + 1])) for a, _, c, _ in beats])
        durations = np.array([(c - a) / fs for a, _, c, _ in beats])
        avg = {"frac": np.linspace(0, 1, MORPH_RESAMPLE_N), "beats": vecs,
               "mean": vecs.mean(axis=0), "sd": vecs.std(axis=0),
               "mean_duration_s": float(durations.mean())}

    return {
        "scale": scale, "noisy": noisy, "noise_parts": parts,
        "segments": segments, "valid_counts": counts,
        "valid_ids": valid_ids, "best_ids": best_ids,
        "amp_limit": amp_limit, "median_ibi": median_ibi, "median_rise": median_rise,
        "hrv": hrv, "avg": avg,
    }
