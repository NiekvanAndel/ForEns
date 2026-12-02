/**
 * The field layer: which variable is up, which moment is on screen, and what each
 * region holds at that moment.
 *
 * Detailcharts runs three domains — Benelux, Germany and Poland — each with its own
 * manifest, cadence and rasters. To this hook they are one layer on one slider: the
 * track is every frame time of every region (`mergedTrack`), and at each step a region
 * shows its own frame for that moment or nothing (`regionFrameAt`). Germany is hourly
 * and an hour behind, so it drops out of the last hour of the loop; that is the
 * behaviour asked for, not a gap.
 *
 * The map mounts every admitted overlay at once and the play head only flips which one
 * is opaque — the rule `RadarLayer` is built on — so nothing is loaded while the slider
 * is being dragged.
 *
 * ## The loop opens on the newest frame and plays forwards
 *
 * Every frame is in the past: this is observation, not forecast. So the slider runs
 * oldest-left to newest-right, the loop opens on the right-hand end — the most recent
 * thing there is — and playing wraps back to the start. The slider waits until every
 * region has answered, so it does not open on a track that then grows under the thumb.
 *
 * ## Rasters only where a location is
 *
 * The value rasters exist to print a number in a bubble, so a region's rasters are
 * fetched only when one of the reader's locations lies inside its box. Its overlays are
 * still admitted in the same order, a beat apart, so MapLibre fetches the frame on
 * screen first rather than the whole loop in one burst.
 *
 * ## The layer is off until it is asked for
 *
 * Nothing is fetched until the reader picks a variable. The map's own reason for
 * existing is the nowcast loop, and a reader who never opens the layer menu should not
 * pay for a manifest.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FIELD_REGIONS, FieldsUnavailable, framesOnTrack, mergedTrack, orderedFrames, regionCovers,
  regionFrameAt,
  type FieldFrame, type FieldManifest, type FieldRegion, type FieldSource, type FieldVariable,
  type RegionLoop,
} from '../../core/fields';

/**
 * One frame per this many milliseconds while playing.
 *
 * Slower than the radar loop's 450 ms. A radar frame is five minutes of a shower
 * moving and reads as motion; a field frame is ten minutes of a temperature pattern
 * drifting, and at 450 ms the eye gets a flicker instead of a trend.
 */
export const FIELD_PLAY_INTERVAL_MS = 600;

/** Frames (PNG + raster) loading at once, over all regions. */
const FRAMES_PARALLEL = 3;

/** The pause between admitting two overlays of a region whose rasters are not wanted:
 *  nothing else paces them, and admitting a whole loop at once loses the order. */
const OVERLAY_PACE_MS = 120;

export type FieldStatus = 'off' | 'loading' | 'ready' | 'unavailable' | 'error';

type RegionStatus = Exclude<FieldStatus, 'off'>;

/** One step of the slider. Only the time: which frame it is differs per region. */
export interface TrackStep {
  time: string;
}

/** One region as the map draws it. */
export interface FieldRegionLayer {
  region: FieldRegion;
  manifest: FieldManifest;
  /** The frames the queue has admitted, oldest first: only these go on the map. */
  frames: FieldFrame[];
  /** The frame on screen, or undefined where this region has nothing for the moment. */
  active: FieldFrame | undefined;
}

/** A region that has frames, but none for the moment on screen because it is behind. */
export interface FieldRegionBehind {
  region: FieldRegion;
  /** Its newest frame, UTC ISO. */
  until: string;
}

export type FieldSources = Partial<Record<FieldRegion, FieldSource>>;

export interface FieldLayerState {
  /** The variable on the map, or null while the layer is off. */
  variable: FieldVariable | null;
  setVariable: (variable: FieldVariable | null) => void;
  status: FieldStatus;
  /** The top region's manifest: the legend, the unit and the label. The regions publish
   *  one scale, so any of them would do; the top one is the one most often in view. */
  manifest: FieldManifest | null;
  /** Every region that loaded, bottom to top. */
  loops: RegionLoop[];
  /** The slider's steps, oldest first. */
  frames: TrackStep[];
  index: number;
  setIndex: (index: number) => void;
  /** The moment on screen, epoch ms; NaN while there is none. */
  time: number;
  playing: boolean;
  togglePlay: () => void;
  /** Bottom to top, as they are drawn. */
  layers: FieldRegionLayer[];
  /** Regions that are behind the moment on screen. */
  behind: FieldRegionBehind[];
  /** A region's raster for a frame, once it has arrived. Changes identity as rasters
   *  arrive, so a memo on it recomputes. */
  rasterOf: (region: FieldRegion, frame: FieldFrame) => Uint16Array | null;
  /** Seconds the server asked us to wait, when no region is built. */
  retryAfterSec: number | null;
}

const key = (region: FieldRegion, variable: FieldVariable, frame: FieldFrame) =>
  `${region}/${variable}/${frame.time}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function useFields(
  sources: FieldSources,
  /** The reader's locations: a region's rasters are fetched only if one is inside it. */
  locations: readonly { lat: number; lon: number }[]
): FieldLayerState {
  const [variable, setVariableState] = useState<FieldVariable | null>(null);
  const [loopMap, setLoopMap] = useState<Partial<Record<FieldRegion, RegionLoop>>>({});
  const [statuses, setStatuses] = useState<Partial<Record<FieldRegion, RegionStatus>>>({});
  const [retries, setRetries] = useState<Partial<Record<FieldRegion, number>>>({});
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rasters, setRasters] = useState<ReadonlyMap<string, Uint16Array>>(new Map());
  const [admitted, setAdmitted] = useState<ReadonlySet<string>>(new Set());

  const regions = useMemo(
    () => FIELD_REGIONS.filter((r) => sources[r] != null),
    [sources]
  );

  const setVariable = useCallback((next: FieldVariable | null) => {
    setVariableState(next);
    setPlaying(false);
    setLoopMap({});
    setStatuses({});
    setRetries({});
    // Dropped here rather than kept per variable: three regions of three variables is
    // more than a phone should hold for a map that shows one. The sources keep their
    // own bounded caches, so flipping back is a memory read, not a download.
    setRasters(new Map());
    setAdmitted(new Set());
  }, []);

  // The manifests, one per region, in parallel. Each lands on its own: a region that is
  // down leaves the others standing. Abandoned if the reader moves on before they land.
  useEffect(() => {
    if (!variable) return;
    const controller = new AbortController();
    let cancelled = false;
    setStatuses(Object.fromEntries(regions.map((r) => [r, 'loading'])));
    for (const region of regions) {
      sources[region]!
        .manifest(variable, controller.signal)
        .then((manifest) => {
          if (cancelled) return;
          const loop: RegionLoop = { region, manifest, frames: orderedFrames(manifest) };
          setLoopMap((current) => ({ ...current, [region]: loop }));
          setStatuses((current) => ({ ...current, [region]: 'ready' }));
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          if (error instanceof FieldsUnavailable) {
            setRetries((current) => ({ ...current, [region]: error.retryAfterSec }));
            setStatuses((current) => ({ ...current, [region]: 'unavailable' }));
          } else {
            setStatuses((current) => ({ ...current, [region]: 'error' }));
          }
        });
    }
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [variable, sources, regions]);

  const settled = regions.every((r) => statuses[r] && statuses[r] !== 'loading');
  const status: FieldStatus = !variable
    ? 'off'
    : !settled
      ? 'loading'
      : regions.some((r) => statuses[r] === 'ready')
        ? 'ready'
        : regions.some((r) => statuses[r] === 'unavailable')
          ? 'unavailable'
          : 'error';

  // Only once every region has answered, so the track is final when the slider shows.
  const loops = useMemo(
    () => (status === 'ready' ? regions.flatMap((r) => (loopMap[r] ? [loopMap[r]] : [])) : []),
    [status, regions, loopMap]
  );
  const track = useMemo(() => mergedTrack(loops), [loops]);
  const frames = useMemo<TrackStep[]>(() => track.map((time) => ({ time })), [track]);

  // Open on the newest step. Everything here is observation, so the newest is the one a
  // reader means by "now".
  useEffect(() => {
    setIndex(Math.max(0, track.length - 1));
  }, [track]);

  // The play head. Wraps, because the loop has no end to stop at.
  useEffect(() => {
    if (!playing || track.length < 2) return;
    const id = setInterval(() => setIndex((i) => (i + 1) % track.length), FIELD_PLAY_INTERVAL_MS);
    return () => clearInterval(id);
  }, [playing, track.length]);

  const safeIndex = Math.min(index, Math.max(0, track.length - 1));
  const time = track.length ? Date.parse(track[safeIndex]!) : NaN;

  // Which regions want their rasters. Keyed on a string so a new array of the same
  // locations does not restart the queue.
  const wantedKey = loops
    .filter((loop) => locations.some((l) => regionCovers(loop.manifest, l.lat, l.lon)))
    .map((loop) => loop.region)
    .join(',');

  // Read by the loader each time it picks the next frame, so moving the slider
  // reorders the queue without restarting it.
  const timeRef = useRef(time);
  timeRef.current = time;

  // One queue over every region: admitting a frame puts its PNG on the map (MapLibre
  // starts that download) and, where wanted, fetches its raster here. Started once per
  // set of loops, never per slider step, so the download in flight is not aborted.
  // The frames on screen first (top region first), then newest to oldest.
  useEffect(() => {
    if (!variable || !loops.length) return;
    const controller = new AbortController();
    let cancelled = false;
    const wanted = new Set(wantedKey.split(','));
    const items = loops.flatMap((loop) =>
      framesOnTrack(loop, track).map((frame) => ({ loop, frame, at: Date.parse(frame.time) }))
    );
    const byNewest = [...items].sort((a, b) => b.at - a.at);
    // Claimed by a worker this pass. Per pass, so a frame aborted by a layer switch is
    // asked for again when the layer comes back; a repeat is a cache hit in the source.
    const taken = new Set<string>();

    const next = () => {
      const t = timeRef.current;
      for (let i = loops.length - 1; i >= 0; i--) {
        const loop = loops[i]!;
        const frame = regionFrameAt(loop, t);
        if (frame && !taken.has(key(loop.region, variable, frame))) return { loop, frame };
      }
      return byNewest.find((item) => !taken.has(key(item.loop.region, variable, item.frame)));
    };

    const worker = async () => {
      for (let item = next(); item && !cancelled; item = next()) {
        const { loop, frame } = item;
        const id = key(loop.region, variable, frame);
        taken.add(id);
        setAdmitted((current) => (current.has(id) ? current : new Set(current).add(id)));
        if (!wanted.has(loop.region)) {
          await sleep(OVERLAY_PACE_MS);
          continue;
        }
        try {
          const values = await sources[loop.region]!.values(loop.manifest, frame, controller.signal);
          if (cancelled) return;
          setRasters((current) => new Map(current).set(id, values));
        } catch {
          // A frame whose raster will not load simply has no number to print; its
          // overlay was admitted above and is still on the map.
        }
      }
    };
    for (let i = 0; i < FRAMES_PARALLEL; i++) void worker();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [variable, loops, track, wantedKey, sources]);

  const layers = useMemo<FieldRegionLayer[]>(
    () =>
      variable
        ? loops.map((loop) => ({
            region: loop.region,
            manifest: loop.manifest,
            frames: loop.frames.filter((f) => admitted.has(key(loop.region, variable, f))),
            active: Number.isFinite(time) ? regionFrameAt(loop, time) : undefined,
          }))
        : [],
    [loops, admitted, variable, time]
  );

  const behind = useMemo<FieldRegionBehind[]>(() => {
    if (!Number.isFinite(time)) return [];
    return loops.flatMap((loop) => {
      const newest = loop.frames[loop.frames.length - 1];
      if (!newest || regionFrameAt(loop, time) || Date.parse(newest.time) >= time) return [];
      return [{ region: loop.region, until: newest.time }];
    });
  }, [loops, time]);

  const rasterOf = useCallback(
    (region: FieldRegion, frame: FieldFrame) =>
      (variable && rasters.get(key(region, variable, frame))) || null,
    [rasters, variable]
  );

  const retryValues = regions
    .filter((r) => statuses[r] === 'unavailable')
    .map((r) => retries[r])
    .filter((n): n is number => n != null);

  return {
    variable,
    setVariable,
    status,
    manifest: loops.length ? loops[loops.length - 1]!.manifest : null,
    loops,
    frames,
    index: safeIndex,
    setIndex,
    time,
    playing,
    togglePlay: useCallback(() => setPlaying((p) => !p), []),
    layers,
    behind,
    rasterOf,
    retryAfterSec: retryValues.length ? Math.min(...retryValues) : null,
  };
}
