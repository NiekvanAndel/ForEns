/**
 * Detailcharts field layers — temperature, humidity and wind as maps rather than
 * numbers, on a ten-minute loop over the last few hours.
 *
 * The regression behind them is a different thing from the radar entirely: station
 * observations of several qualities blended into a posterior field plus its own
 * uncertainty, run separately for three domains — the Netherlands, Belgium and
 * Luxembourg with a strip of Germany; Germany; and Poland — that the map lays side by
 * side (see "Regions" below). What arrives here, though, is shaped
 * exactly like the cumulative radar layer — a manifest, an overlay per frame, and a
 * value raster to read a number out of — because that is a shape this app already knows
 * how to draw, and reusing it made the app side wiring instead of architecture.
 *
 * The contract is `docs/app_layer_plan.md` in the Detailcharts repo. Four things in it
 * are load-bearing and are honoured here rather than in the screens:
 *
 *  - **The frame documents own every file name.** The operational run publishes one
 *    self-contained frame per ten-minute slot plus a `latest.json`; the only thing
 *    built here is the list of slot stamps to ask for (see `detailchartsSource`).
 *  - **The manifest owns the legend and the raster geometry.** Both can change
 *    server-side without a release, so the ramp is read from `legend` and every sampled
 *    read-out is placed with `raster.rows`/`raster.cols` — never with constants.
 *  - **The overlays are already faded.** Their alpha is the posterior's uncertainty:
 *    solid where the field is anchored by stations, gone where the regression is only
 *    extrapolating. So the map draws them at full opacity and lets the image decide
 *    where it stops. `manifest.fade` says what the thresholds were, for a UI that wants
 *    to explain itself. Each frame also has a solid twin (`png_solid`), opaque wherever
 *    the field is defined, for a reader who has switched the fade off.
 *  - **`source` says whether this is weather.** "measured" is the pipeline's own
 *    output; "synthetic" means frames were derived to build against, and the UI has to
 *    be able to say so out loud.
 *
 * ## The scale is fixed, and that is the point
 *
 * Every frame is drawn on the same range, so a colour means the same temperature at
 * 04:00 as at 16:00 and moving colour means moving weather. Temperature uses the app's
 * own scale — the stops in `core/model/temperatureColor.ts`, exported into the manifest
 * by the pipeline — so the pixel under a location and the figure printed on it cannot
 * disagree.
 *
 * ## Units: the pixels are published, the figures are the reader's
 *
 * The rasters arrive in CF units — degrees Celsius, metres per second — and the colour
 * ramp is keyed to those. Converting them would mean a legend explaining a different
 * map, so nothing that is *drawn* is touched. What is *printed* — the figure in a
 * bubble, the numbers beside the legend — goes through `fieldValueIn`, so a map reads
 * in the same units as every block and every chart. Wind travels via km/h, the app's
 * canonical wind unit, so the map and a block cannot round differently.
 */
import { convTemp, convWind, tempUnitLabel, windUnitLabel } from '../i18n/units';
import type { TempUnit, WindUnit } from '../i18n/units';
import type { LangCode } from '../i18n/strings';

import type { GeoBounds } from '../radar/types';
import { screenPointFor, type MapView } from '../radar/bubbles';

/** The variables published as layers. One folder each, one manifest each. */
export type FieldVariable = 'temperature' | 'humidity' | 'wind';

export const FIELD_VARIABLES: FieldVariable[] = ['temperature', 'humidity', 'wind'];

/** The value raster, as the manifest describes it. */
export interface FieldRaster {
  rows: number;
  cols: number;
  dtype: string;
  byte_order: string;
  /** `raw * scale + offset` is the value in `unit`. */
  scale: number;
  offset: number;
  /** The raw value standing for "nothing here" — sea, or outside the domain. */
  nodata: number;
  unit: string;
}

/**
 * The colour ramp, already resolved.
 *
 * `values[i]` is drawn in `colors[i]` and anything between two stops is interpolated
 * through RGB, which is how a ramp that is logarithmic upstream arrives as something a
 * client can read straight off. Outside the range the end colours hold.
 */
export interface FieldLegend {
  vmin: number;
  vmax: number;
  values: number[];
  colors: string[];
}

/** What the overlay's alpha channel means, in the variable's own unit. */
export interface FieldFade {
  source: string;
  opaque_below: number;
  transparent_above: number;
  unit: string;
}

/** One published timestamp. */
export interface FieldFrame {
  /** UTC ISO. */
  time: string;
  png_url: string;
  /** The same picture without the uncertainty fade; absent on frames published before
   *  the pipeline wrote one. */
  png_solid_url?: string;
  values_url: string;
  /** Median posterior uncertainty over the drawn area, in the variable's unit. */
  uncertainty_median: number | null;
  /** Fraction of the box that is drawn at all. */
  coverage: number;
  /** Present and true where this frame was derived rather than observed. */
  synthetic?: boolean;
}

export interface FieldManifest {
  variable: FieldVariable;
  /** The Detailcharts domain the frames belong to. Absent on the bundled fixture,
   *  which predates the other domains and is the Benelux one. */
  region?: FieldRegion;
  label: string;
  unit: string;
  /** The newest frame, UTC ISO. Not "now": a run is minutes old before a phone sees it. */
  anchor: string;
  generated_at: string;
  cadence_minutes: number;
  /** "measured" for the pipeline's own output, "synthetic" for derived scaffolding. */
  source: string;
  projection: string;
  /** [left, bottom, right, top] in EPSG:3857 — the same rectangle as `bounds_wgs84`. */
  bounds_3857: [number, number, number, number];
  bounds_wgs84: GeoBounds;
  /** The overlay PNGs' pixel dimensions. */
  image: { rows: number; cols: number };
  raster: FieldRaster;
  legend: FieldLegend;
  fade: FieldFade;
  /** Leave-one-out cross-validation against the first-party network, from the run. */
  xval: Record<string, number>;
  /** Oldest first. */
  frames: FieldFrame[];
}

/**
 * The layers are not built yet.
 *
 * No run in the loop's window could be read — the pipeline is down, or skipped this
 * variable for want of stations. That is a state to render — "not available yet" —
 * rather than a failure, so it has its own class.
 */
export class FieldsUnavailable extends Error {
  constructor(readonly retryAfterSec: number) {
    super(`Field layers not built yet; retry in ${retryAfterSec}s`);
    this.name = 'FieldsUnavailable';
  }
}

/**
 * Where the layers come from.
 *
 * Two implementations: the bundled fixture in `./fixture` (kept for the tests), and
 * `detailchartsSource` below, which the map uses. Screens never touch either directly —
 * they take whichever they are given.
 */
export interface FieldSource {
  /** One variable's manifest. Throws `FieldsUnavailable` while nothing is built. */
  manifest(variable: FieldVariable, signal?: AbortSignal): Promise<FieldManifest>;
  /** What the map draws for a frame — whatever the map library can load. `solid` asks
   *  for the picture without the uncertainty fade, where the frame has one; a frame
   *  without one falls back to the faded picture rather than to nothing. */
  overlayUrl(manifest: FieldManifest, frame: FieldFrame, solid?: boolean): string;
  /** The frame's value raster, decoded to the manifest's raw uint16. */
  values(manifest: FieldManifest, frame: FieldFrame, signal?: AbortSignal): Promise<Uint16Array>;
}

// --- Geometry ---------------------------------------------------------------

const MERCATOR_RADIUS = 6378137;
const RAD = Math.PI / 180;

function mercatorX(lon: number): number {
  return MERCATOR_RADIUS * lon * RAD;
}

function mercatorY(lat: number): number {
  return MERCATOR_RADIUS * Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2));
}

/** The rectangle the overlay is draped over. A lat/lon box is an exact rectangle in
 *  Web Mercator, so this is the same shape as `bounds_3857` and either will do. */
export function overlayBounds(manifest: FieldManifest): GeoBounds {
  return { ...manifest.bounds_wgs84 };
}

/**
 * The raster cell a coordinate falls in, or null outside the published box.
 *
 * Linear in Web Mercator, not in degrees: the raster is an EPSG:3857 image, and walking
 * its rows linearly in latitude would drift by kilometres across four degrees of it.
 * The exporter knows this and publishes bounds that are the outer edges of the first and
 * last pixel, so the fraction maps straight onto the cell index.
 */
export function pixelFor(
  manifest: FieldManifest,
  lat: number,
  lon: number
): { row: number; col: number } | null {
  const [left, bottom, right, top] = manifest.bounds_3857;
  const { rows, cols } = manifest.raster;
  if (!(rows > 0 && cols > 0) || right <= left || top <= bottom) return null;

  const fx = (mercatorX(lon) - left) / (right - left);
  // Row 0 is the north edge, so the fraction runs down from the top.
  const fy = (top - mercatorY(lat)) / (top - bottom);
  if (!(fx >= 0 && fx < 1 && fy >= 0 && fy < 1)) return null;

  return { row: Math.floor(fy * rows), col: Math.floor(fx * cols) };
}

/**
 * The value at a coordinate, or null where the layer has nothing to say.
 *
 * Null covers three different silences that all come to the same thing for a reader:
 * outside the published box, outside the land the pipeline masked, and a cell the
 * regression would only have guessed at. `values` is row-major on exactly the raster the
 * manifest describes, which is why the dimensions come from the manifest rather than
 * being assumed — a fixture build and a production build need not agree about raster
 * size for this to be right.
 */
export function sampleField(
  manifest: FieldManifest,
  values: Uint16Array,
  lat: number,
  lon: number
): number | null {
  const at = pixelFor(manifest, lat, lon);
  if (!at) return null;
  const { cols, scale, offset, nodata } = manifest.raster;
  const index = at.row * cols + at.col;
  if (index < 0 || index >= values.length) return null;
  const raw = values[index]!;
  if (raw === nodata) return null;
  return raw * scale + offset;
}

// --- The ramp ---------------------------------------------------------------

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function rgbToHex(rgb: readonly number[]): string {
  return `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The colour the map draws a value in, from the manifest's own ramp.
 *
 * Interpolated through RGB between the two stops around the value and held at the ends,
 * which is both what the exporter did to make the pixels and what
 * `core/model/temperatureColor.ts` does to colour a printed figure. All three therefore
 * agree — a bubble's fill is the colour of the pixel under it, and of the number in the
 * hourly list.
 *
 * Null for a value that is not a number, so a location with no reading can print a dash
 * rather than a colour standing for nothing.
 */
export function legendColorFor(legend: FieldLegend, value: number | null): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  const { values, colors } = legend;
  if (!values.length || values.length !== colors.length) return null;
  if (value <= values[0]!) return colors[0]!;
  if (value >= values[values.length - 1]!) return colors[colors.length - 1]!;

  for (let i = 0; i < values.length - 1; i++) {
    const a = values[i]!;
    const b = values[i + 1]!;
    if (value >= a && value <= b) {
      const t = (value - a) / (b - a);
      const from = hexToRgb(colors[i]!);
      const to = hexToRgb(colors[i + 1]!);
      return rgbToHex(from.map((v, j) => v + ((to[j] ?? v) - v) * t));
    }
  }
  return colors[colors.length - 1]!;
}

// --- Reading the manifest ---------------------------------------------------

/** Oldest first, which is the order the slider runs in and the loop plays. */
export function orderedFrames(manifest: FieldManifest): FieldFrame[] {
  return [...manifest.frames].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

/** Whether any frame on show was derived rather than observed. */
export function isSynthetic(manifest: FieldManifest): boolean {
  return manifest.source === 'synthetic' || manifest.frames.some((f) => f.synthetic);
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** A frame's time as the reader's own clock reads it — the label under the scrubber. */
export function frameClock(frame: Pick<FieldFrame, 'time'>): string {
  const d = new Date(frame.time);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** How far back the loop reaches, in whole minutes, from its own cadence and length. */
export function loopMinutes(manifest: FieldManifest): number {
  // From the frame times, not the cadence: the live loop thins out further back.
  const times = manifest.frames.map((f) => Date.parse(f.time));
  if (times.length < 2) return 0;
  return Math.round((Math.max(...times) - Math.min(...times)) / 60_000);
}

/**
 * The unit as it is printed beside a figure, from the manifest's CF-style unit.
 *
 * The manifest speaks CF because the pipeline writes NetCDF; a reader does not. An
 * unrecognised unit is passed through rather than blanked: a wrong-looking unit beside
 * a number is a bug report, a missing one is a mystery.
 */
export function unitLabel(unit: string): string {
  if (unit === 'degC') return '\u00b0C';
  if (unit === 'percent') return '%';
  if (unit === 'm s-1') return 'm/s';
  return unit;
}

/**
 * The units a reader has chosen, as the layers need them.
 *
 * A subset of `Prefs` rather than the thing itself, so `core/fields` does not have to
 * know what a preference is — these modules are the contract with the pipeline, and
 * the only reason they care about a preference is that a figure has to be printed.
 */
export interface FieldUnitPrefs {
  tempUnit: TempUnit;
  windUnit: WindUnit;
  lang?: LangCode;
}

/**
 * A field value in the reader's own units.
 *
 * The rasters are published in CF units — degrees Celsius, metres per second — and
 * the colour ramp is keyed to them, so nothing here touches what is drawn. This is
 * only what gets *printed*: the figure in a bubble and the numbers beside the legend.
 *
 * Wind goes through km/h on the way. That is the app's canonical wind unit, which
 * `convWind` expects and which every other wind figure in the app has already passed
 * through — so the number on the map is arrived at by exactly the route the number on
 * a block was, and a map and a block cannot round differently.
 */
export function fieldValueIn(
  unit: string,
  value: number | null | undefined,
  prefs: FieldUnitPrefs
): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (unit === 'degC') return convTemp(value, prefs.tempUnit);
  if (unit === 'm s-1') return convWind(value * MS_TO_KMH, prefs.windUnit);
  return value;
}

/** The label that belongs beside it, once converted. */
export function fieldUnitLabel(unit: string, prefs: FieldUnitPrefs): string {
  if (unit === 'degC') return tempUnitLabel(prefs.tempUnit);
  if (unit === 'm s-1') return windUnitLabel(prefs.windUnit, prefs.lang ?? 'nl');
  return unitLabel(unit);
}

/** Metres per second to kilometres per hour. Exact, not 3.6 rounded from anything. */
const MS_TO_KMH = 3.6;

/**
 * Readable ink on a fill taken from the ramp.
 *
 * Rec. 601 luma, which is the cheap approximation that gets this right across a scale
 * running from #244E8C through #7FD9C9 to #7A1414: the mint and the yellow need dark
 * ink, both ends need light. Used by the bubbles, whose fill is the value's own colour.
 */
export function inkOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const luma = (0.299 * (r ?? 0) + 0.587 * (g ?? 0) + 0.114 * (b ?? 0)) / 255;
  return luma > 0.6 ? '#0C2547' : '#FFFFFF';
}

/**
 * How a value should be printed: the unit's own precision, not the raster's.
 *
 * The rasters carry hundredths because that is what fits in a uint16, not because a
 * reader wants them. A temperature is a whole degree in this app, humidity a whole
 * percent, wind one decimal.
 */
export function formatFieldValue(
  variable: FieldVariable,
  value: number | null,
  /** The reader's units, and the unit the value is published in. Without them the
   *  figure is printed as the pipeline produced it, which is what the tests and the
   *  fixtures do. */
  converted?: { unit: string; prefs: FieldUnitPrefs }
): string {
  const shown = converted ? fieldValueIn(converted.unit, value, converted.prefs) : value;
  if (shown == null || !Number.isFinite(shown)) return '–';
  // Wind keeps a decimal only in metres per second, where a whole number is a coarse
  // step; in km/h, knots and Beaufort `convWind` has already rounded to what the rest
  // of the app shows, and a trailing ",0" on every bubble is noise.
  if (variable === 'wind' && !converted) return shown.toFixed(1);
  return String(Math.round(shown));
}

// --- The live source --------------------------------------------------------

/** Where the operational Detailcharts run publishes its app layer. */
export const DETAILCHARTS_BASE = 'https://detailcharts.agroexact.com';

/**
 * How far back the loop reaches, and how finely: the last `denseHours` every run, and
 * back to `totalHours` every `sparseStepMin` on the clock: the last two hours every run,
 * twelve hours back every half hour — 33 frames instead of 72.
 */
export const DETAILCHARTS_LOOP = {
  denseHours: 2,
  denseStepMin: 10,
  totalHours: 12,
  sparseStepMin: 30,
};
export type DetailchartsLoop = typeof DETAILCHARTS_LOOP;

/**
 * Value raster bytes kept in memory, per source.
 *
 * In bytes, not in rasters: a German raster is four times the size of a Benelux one,
 * and a count tuned for the one would either starve or swamp the other. 32 MB holds a
 * whole Benelux loop of all three variables (~0.18 MB each) and a German or Polish loop
 * of one or two.
 */
export const RASTER_CACHE_BYTES = 32 * 1024 * 1024;

/** `<base>/latest.json`: written last by every run, after all of its frames. */
export interface DetailchartsLatest {
  target: string;
  /** `YYYYMMDDTHHMMZ`, the name every file of that run carries. */
  stamp: string;
  variables: string[];
  /** Written since the other domains were added; the Benelux run writes it too. */
  region?: string;
  /** Minutes between runs: 10 for Benelux and Poland, 60 for Germany. */
  cadence_minutes?: number;
}

/**
 * `<base>/<variable>/<stamp>.json`: one self-contained frame, as
 * `detailcharts_op/webexport.frame_document` writes it. Written after its PNG and value
 * raster, so a document that exists describes a complete frame.
 */
export interface DetailchartsFrameDoc {
  variable: FieldVariable;
  label: string;
  time: string;
  generated_at: string;
  source: string;
  png: string;
  /** `<stamp>_solid.png`, the picture without the uncertainty fade. */
  png_solid?: string;
  values: string;
  projection: string;
  bounds_3857: [number, number, number, number];
  bounds_wgs84: GeoBounds;
  image: { rows: number; cols: number };
  raster: FieldRaster;
  legend: FieldLegend;
  fade: FieldFade;
  xval: Record<string, number>;
  stats: { uncertainty_median?: number | null; coverage?: number };
}

const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/;

/** A run's stamp as epoch milliseconds, or null for something that is not one. */
export function stampMs(stamp: string): number | null {
  const m = STAMP.exec(stamp);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number) as number[];
  return Date.UTC(y!, mo! - 1, d!, h!, mi!);
}

/** Epoch milliseconds as a run's stamp. */
export function stampOf(ms: number): string {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}Z`
  );
}

/** The stamps the loop asks for, oldest first, ending at the newest run. */
export function loopStamps(latestStamp: string, loop: DetailchartsLoop = DETAILCHARTS_LOOP): string[] {
  const newest = stampMs(latestStamp);
  if (newest == null) return [];
  const minute = 60_000;
  const denseStart = newest - loop.denseHours * 60 * minute;
  const oldest = newest - loop.totalHours * 60 * minute;
  const sparse = loop.sparseStepMin * minute;
  const out: number[] = [];
  // Snapped to the clock, so the half-hourly part reads 10:00, 10:30 whatever minute
  // the newest run happens to carry.
  for (let t = Math.ceil(oldest / sparse) * sparse; t < denseStart; t += sparse) out.push(t);
  for (let t = denseStart; t <= newest; t += loop.denseStepMin * minute) out.push(t);
  return out.map(stampOf);
}

/**
 * The loop for a region that runs less often than every ten minutes.
 *
 * Germany publishes once an hour, so asking for its ten-minute slots would be twelve
 * 404s an hour. Both steps are widened to the cadence, which the clock snapping in
 * `loopStamps` then lands on the whole hours the run actually writes.
 */
export function loopForCadence(loop: DetailchartsLoop, cadenceMin: number): DetailchartsLoop {
  if (!(cadenceMin > loop.denseStepMin)) return loop;
  return {
    ...loop,
    denseStepMin: cadenceMin,
    sparseStepMin: Math.max(loop.sparseStepMin, cadenceMin),
  };
}

function sameGeometry(a: DetailchartsFrameDoc, b: DetailchartsFrameDoc): boolean {
  return (
    a.raster.rows === b.raster.rows &&
    a.raster.cols === b.raster.cols &&
    a.raster.scale === b.raster.scale &&
    a.raster.offset === b.raster.offset &&
    a.bounds_3857.every((v, i) => Math.abs(v - b.bounds_3857[i]!) < 1)
  );
}

/**
 * The manifest the screens are typed against, put together from frame documents.
 *
 * The operational pipeline publishes frames that do not know about each other; the loop
 * is assembled here. The newest frame sets the geometry, legend and fade, and a frame
 * drawn on a different raster or box is dropped rather than placed: sampling it with
 * the newest frame's geometry would read every number from the wrong place.
 */
export function manifestFromFrames(
  docs: DetailchartsFrameDoc[],
  /** Minutes between runs, from `latest.json`. */
  cadenceMinutes = 10
): FieldManifest | null {
  const ordered = [...docs].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const newest = ordered[ordered.length - 1];
  if (!newest) return null;
  const kept = ordered.filter((doc) => sameGeometry(doc, newest));
  const synthetic = (doc: DetailchartsFrameDoc) => doc.source === 'synthetic';

  return {
    variable: newest.variable,
    label: newest.label,
    unit: newest.raster.unit,
    anchor: newest.time,
    generated_at: newest.generated_at,
    cadence_minutes: cadenceMinutes, // the newest stretch; older frames can be sparser
    source: kept.some(synthetic) ? 'synthetic' : newest.source,
    projection: newest.projection,
    bounds_3857: newest.bounds_3857,
    bounds_wgs84: newest.bounds_wgs84,
    image: newest.image,
    raster: newest.raster,
    legend: newest.legend,
    fade: newest.fade,
    xval: newest.xval,
    frames: kept.map((doc) => ({
      time: doc.time,
      png_url: doc.png,
      ...(doc.png_solid ? { png_solid_url: doc.png_solid } : {}),
      values_url: doc.values,
      uncertainty_median: doc.stats?.uncertainty_median ?? null,
      coverage: doc.stats?.coverage ?? 0,
      ...(synthetic(doc) ? { synthetic: true } : {}),
    })),
  };
}

/**
 * The operational layers of one region, from `detailcharts.agroexact.com`.
 *
 * Each region lives under its own prefix (`REGION_PREFIX`) with its own `latest.json`,
 * and is otherwise published identically. The run publishes per slot `<variable>/<stamp>.{png,bin,json}` and, last,
 * `latest.json` naming the newest stamp. Frame files never change once written (they are
 * served as immutable), so the documents are kept in memory and a reopened layer only
 * asks for `latest.json` and the frames it has not seen.
 *
 * A slot whose run failed simply has no document; the loop closes over the gap. Only
 * when not one frame of the window can be read is the layer "not available yet", with
 * the next run one cadence away.
 */
export function detailchartsSource(
  options: {
    /** The bucket root; the region's prefix is added to it. */
    baseUrl?: string;
    region?: FieldRegion;
    loop?: DetailchartsLoop;
    fetchImpl?: typeof fetch;
    maxRasterBytes?: number;
  } = {}
): FieldSource {
  const {
    region = 'benelux',
    loop: baseLoop = DETAILCHARTS_LOOP,
    fetchImpl = (...args: Parameters<typeof fetch>) => fetch(...args),
    maxRasterBytes = RASTER_CACHE_BYTES,
  } = options;
  const root = options.baseUrl ?? DETAILCHARTS_BASE;
  const baseUrl = REGION_PREFIX[region] ? `${root}/${REGION_PREFIX[region]}` : root;
  let rasterBytes = 0;
  const docs = new Map<string, DetailchartsFrameDoc>();
  // Rasters outlive the map screen (the hook's state does not), so reopening the map
  // or switching back to a variable reads from memory. Frame files never change.
  const rasters = new Map<string, Uint16Array>();

  const get = async (url: string, signal?: AbortSignal) => {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) throw new Error(`fields: HTTP ${response.status} for ${url}`);
    return response;
  };

  const frameDoc = async (variable: FieldVariable, stamp: string, signal?: AbortSignal) => {
    const key = `${variable}/${stamp}`;
    const cached = docs.get(key);
    if (cached) return cached;
    const doc = (await (await get(`${baseUrl}/${key}.json`, signal)).json()) as DetailchartsFrameDoc;
    docs.set(key, doc);
    return doc;
  };

  const fileUrl = (manifest: FieldManifest, name: string) =>
    /^https?:/.test(name) ? name : `${baseUrl}/${manifest.variable}/${name.replace(/^\.\//, '')}`;

  return {
    async manifest(variable, signal) {
      let latest: DetailchartsLatest;
      try {
        // Served `no-cache`, so a reopened map revalidates it and moves on to the new run.
        latest = (await (await get(`${baseUrl}/latest.json`, signal)).json()) as DetailchartsLatest;
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new FieldsUnavailable(300);
      }

      const cadence = latest.cadence_minutes ?? baseLoop.denseStepMin;
      const stamps = loopStamps(latest.stamp, loopForCadence(baseLoop, cadence));
      const settled = await Promise.allSettled(
        stamps.map((stamp) => frameDoc(variable, stamp, signal))
      );
      if (signal?.aborted) throw new Error('fields: aborted');
      const found = settled
        .filter((r): r is PromiseFulfilledResult<DetailchartsFrameDoc> => r.status === 'fulfilled')
        .map((r) => r.value)
        .filter((doc) => doc.variable === variable);
      const built = manifestFromFrames(found, cadence);
      const manifest = built && { ...built, region };
      // Nothing in the window: the run is down or this variable was skipped (too few
      // anchor stations). Either way the next run is one cadence off.
      if (!manifest) throw new FieldsUnavailable(cadence * 60);
      return manifest;
    },

    overlayUrl(manifest, frame, solid = false) {
      return fileUrl(manifest, (solid && frame.png_solid_url) || frame.png_url);
    },

    async values(manifest, frame, signal) {
      const url = fileUrl(manifest, frame.values_url);
      const hit = rasters.get(url);
      if (hit) {
        // Re-inserted, so the map's order is least recently used first.
        rasters.delete(url);
        rasters.set(url, hit);
        return hit;
      }
      // Served with `Content-Encoding: gzip`, so the platform hands back the bare array.
      const response = await get(url, signal);
      const bytes = await response.arrayBuffer();
      const { rows, cols } = manifest.raster;
      if (bytes.byteLength !== rows * cols * 2) {
        // A raster of the wrong size is a changed product, not a bad pixel: sampling it
        // would place every reading somewhere other than where it was measured.
        throw new Error(
          `fields: raster is ${bytes.byteLength} bytes, manifest says ${rows * cols * 2}`
        );
      }
      const values = new Uint16Array(bytes);
      rasters.set(url, values);
      rasterBytes += values.byteLength;
      // Least recently used first; the raster just added always stays.
      for (const [key, old] of rasters) {
        if (rasterBytes <= maxRasterBytes || key === url) break;
        rasters.delete(key);
        rasterBytes -= old.byteLength;
      }
      return values;
    },
  };
}

// --- Regions ----------------------------------------------------------------

/**
 * The Detailcharts domains: the Benelux one (Netherlands, Belgium, Luxembourg and a
 * 20 km strip of Germany), Germany and Poland. Each is its own regression on its own
 * grid, published under its own prefix, and each paints only its own land — so they
 * tile the map, apart from the German strip that both Benelux and Germany cover.
 */
export type FieldRegion = 'benelux' | 'de' | 'pl';

/**
 * Bottom to top, which is the order they are drawn in; a value is read in the reverse.
 *
 * Benelux goes on top because of that strip: it runs every ten minutes where Germany
 * runs hourly, an hour behind, so where both have something to say the Benelux figure
 * is the fresher one. Germany and Poland do not overlap.
 */
export const FIELD_REGIONS: FieldRegion[] = ['de', 'pl', 'benelux'];

/** Where each region's files live under the bucket root. Benelux stays at the root,
 *  where the app read it before there were other regions. */
export const REGION_PREFIX: Record<FieldRegion, string> = { benelux: '', de: 'de', pl: 'pl' };

/** One region's loop of one variable, as the screens hold it. */
export interface RegionLoop {
  region: FieldRegion;
  manifest: FieldManifest;
  /** Oldest first. */
  frames: FieldFrame[];
}

/**
 * How long a frame stays on screen when no newer one has replaced it.
 *
 * One cadence, so Germany's frame for 13:00 covers 13:00 up to 14:00 and the last hour
 * of the loop has no German map — the run is an hour behind, and stretching its newest
 * frame over that hour would pass an hour-old picture off as now. At least the loop's
 * sparse step, so the half-hourly part further back is covered without gaps.
 */
export function holdMinutes(manifest: FieldManifest, loop: DetailchartsLoop = DETAILCHARTS_LOOP): number {
  return Math.max(manifest.cadence_minutes, loop.sparseStepMin);
}

/** The region's frame on screen at instant `t` (epoch ms): its newest frame at or
 *  before `t`, if that is still within `holdMinutes`. */
export function regionFrameAt(loop: RegionLoop, t: number): FieldFrame | undefined {
  let found: FieldFrame | undefined;
  let foundAt = 0;
  for (const frame of loop.frames) {
    const at = Date.parse(frame.time);
    if (at > t) break;
    found = frame;
    foundAt = at;
  }
  return found && t - foundAt < holdMinutes(loop.manifest) * 60_000 ? found : undefined;
}

/**
 * The slider's steps: every frame time of every region, oldest first.
 *
 * Cut at `totalHours` before the newest frame of any region. Germany's own loop reaches
 * twelve hours back from *its* newest frame, an hour and more before the others', and
 * without the cut the track would open on a stretch where only Germany is drawn.
 */
export function mergedTrack(
  loops: readonly RegionLoop[],
  totalHours: number = DETAILCHARTS_LOOP.totalHours
): string[] {
  const times = new Map<number, string>();
  for (const loop of loops) for (const f of loop.frames) times.set(Date.parse(f.time), f.time);
  if (!times.size) return [];
  const newest = Math.max(...times.keys());
  const oldest = newest - totalHours * 3600_000;
  return [...times.entries()]
    .filter(([t]) => t >= oldest)
    .sort((a, b) => a[0] - b[0])
    .map(([, time]) => time);
}

/** The frames of a region that are on screen at some step of the track; nothing else is
 *  worth downloading. Oldest first. */
export function framesOnTrack(loop: RegionLoop, track: readonly string[]): FieldFrame[] {
  const used = new Set<string>();
  for (const time of track) {
    const frame = regionFrameAt(loop, Date.parse(time));
    if (frame) used.add(frame.time);
  }
  return loop.frames.filter((f) => used.has(f.time));
}

/** Whether a coordinate falls inside a region's published box at all. */
export function regionCovers(manifest: FieldManifest, lat: number, lon: number): boolean {
  return pixelFor(manifest, lat, lon) != null;
}

/**
 * The value at a coordinate at instant `t`, across regions.
 *
 * Read from the top down, the way the map is drawn, so the figure is always the one of
 * the pixel a reader sees. A region falls through to the one under it only where it has
 * nothing to say — outside its box, no frame at `t`, or nodata. A raster that has not
 * arrived yet stops the search instead: the region underneath would print a number from
 * a map that is not the one on screen.
 */
export function sampleRegions(
  /** Bottom to top, as `FIELD_REGIONS`. */
  loops: readonly RegionLoop[],
  t: number,
  lat: number,
  lon: number,
  rasterOf: (region: FieldRegion, frame: FieldFrame) => Uint16Array | null | undefined
): number | null {
  for (let i = loops.length - 1; i >= 0; i--) {
    const loop = loops[i]!;
    if (!regionCovers(loop.manifest, lat, lon)) continue;
    const frame = regionFrameAt(loop, t);
    if (!frame) continue;
    const values = rasterOf(loop.region, frame);
    if (!values) return null;
    const value = sampleField(loop.manifest, values, lat, lon);
    if (value != null) return value;
  }
  return null;
}

/**
 * Whether any part of a box is on screen, with `marginPt` of slack around the viewport.
 *
 * Decides which regions' overlays are mounted at all: every frame is a texture, and
 * Poland's loop is a few hundred megabytes of them that a reader looking at Zeeland has
 * no use for.
 */
export function boundsInView(view: MapView, b: GeoBounds, marginPt = 0): boolean {
  const nw = screenPointFor(view, b.north, b.west);
  const se = screenPointFor(view, b.south, b.east);
  return (
    se.x >= -marginPt && nw.x <= view.width + marginPt &&
    se.y >= -marginPt && nw.y <= view.height + marginPt
  );
}

// --- The chart under the slider ---------------------------------------------

/**
 * Where an instant lands on the slider, as a fractional frame index; null outside the
 * loop. The slider spaces frames evenly while the loop thins out further back, so the
 * chart maps time through the frame times piecewise rather than linearly, and a station
 * reading lines up with the frame the thumb is on.
 */
export function frameIndexAt(frameTimesMs: readonly number[], t: number): number | null {
  const n = frameTimesMs.length;
  if (!n || t < frameTimesMs[0]! || t > frameTimesMs[n - 1]!) return null;
  if (n === 1) return 0;
  for (let i = 0; i < n - 1; i++) {
    const a = frameTimesMs[i]!;
    const b = frameTimesMs[i + 1]!;
    if (t <= b) return b === a ? i : i + (t - a) / (b - a);
  }
  return n - 1;
}

/** A station measurement as the field publishes it: °C, %, m/s. Station wind arrives
 *  in km/h from `core/sources/agroexact`. */
export function stationValueFor(
  variable: FieldVariable,
  row: { temp: number | null; humidity: number | null; wind: number | null }
): number | null {
  if (variable === 'temperature') return row.temp;
  if (variable === 'humidity') return row.humidity;
  return row.wind == null ? null : row.wind / MS_TO_KMH;
}
