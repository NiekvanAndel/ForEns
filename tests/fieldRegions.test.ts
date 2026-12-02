/**
 * The Detailcharts regions side by side: Benelux, Germany and Poland on one map and one
 * slider.
 *
 * What has to hold is that the map and the figures never disagree across a border, and
 * that Germany — an hour behind and hourly — is shown for exactly the instants it
 * describes and not stretched over the last hour of the loop.
 */
import { describe, expect, it } from 'vitest';
import {
  FIELD_REGIONS, boundsInView, detailchartsSource, framesOnTrack, holdMinutes,
  loopForCadence, loopStamps, manifestFromFrames, mergedTrack, regionFrameAt,
  sampleRegions, stampMs, stampOf,
  type DetailchartsFrameDoc, type FieldFrame, type FieldRegion, type RegionLoop,
} from '../core/fields';
import type { GeoBounds } from '../core/radar/types';
import { DEFAULT_PREFS, mergePrefs } from '../core/prefs';

const R = 6378137;
const mx = (lon: number) => (R * lon * Math.PI) / 180;
const my = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

const BOXES: Record<FieldRegion, GeoBounds> = {
  benelux: { west: 2.395, east: 7.605, south: 49.295, north: 53.705 },
  de: { west: 5.095, east: 15.805, south: 46.795, north: 55.505 },
  pl: { west: 13.295, east: 24.305, south: 48.895, north: 55.005 },
};
const CADENCE: Record<FieldRegion, number> = { benelux: 10, de: 60, pl: 10 };

function doc(region: FieldRegion, stamp: string): DetailchartsFrameDoc {
  const b = BOXES[region];
  return {
    variable: 'temperature',
    label: 'Temperature (2 m)',
    time: new Date(stampMs(stamp)!).toISOString().replace('.000Z', 'Z'),
    generated_at: '2026-12-02T14:50:00Z',
    source: 'measured',
    png: `${stamp}.png`,
    values: `${stamp}.bin`,
    projection: 'EPSG:3857',
    bounds_3857: [mx(b.west), my(b.south), mx(b.east), my(b.north)],
    bounds_wgs84: b,
    image: { rows: 20, cols: 20 },
    raster: {
      rows: 10, cols: 10, dtype: 'uint16', byte_order: 'little',
      scale: 0.01, offset: -50, nodata: 65535, unit: 'degC',
    },
    legend: { vmin: -20, vmax: 40, values: [-20, 40], colors: ['#000000', '#ffffff'] },
    fade: { source: 'uncertainty', opaque_below: 1, transparent_above: 3, unit: 'degC' },
    xval: {},
    stats: { uncertainty_median: 0.5, coverage: 0.5 },
  };
}

function loopOf(region: FieldRegion, stamps: string[]): RegionLoop {
  const manifest = { ...manifestFromFrames(stamps.map((s) => doc(region, s)), CADENCE[region])!, region };
  return { region, manifest, frames: manifest.frames };
}

/** A raster reading `celsius` everywhere, or nodata where `holes` says so. */
function raster(celsius: number, holes = false): Uint16Array {
  return new Uint16Array(100).fill(holes ? 65535 : Math.round((celsius + 50) / 0.01));
}

const at = (iso: string) => Date.parse(iso);

describe('Germany, hourly and an hour behind', () => {
  it('asks only for the whole hours the run writes', () => {
    const loop = loopForCadence(
      { denseHours: 2, denseStepMin: 10, totalHours: 12, sparseStepMin: 30 },
      60
    );
    const stamps = loopStamps('20261202T1300Z', loop);
    expect(stamps).toHaveLength(13);
    expect(stamps[0]).toBe('20261202T0100Z');
    expect(stamps[stamps.length - 1]).toBe('20261202T1300Z');
    expect(stamps.every((s) => s.endsWith('00Z'))).toBe(true);
  });

  it('leaves a ten-minute region alone', () => {
    const base = { denseHours: 2, denseStepMin: 10, totalHours: 12, sparseStepMin: 30 };
    expect(loopForCadence(base, 10)).toBe(base);
  });

  it('shows a German frame for its own hour and not after', () => {
    const de = loopOf('de', ['20261202T1200Z', '20261202T1300Z']);
    expect(holdMinutes(de.manifest)).toBe(60);
    expect(regionFrameAt(de, at('2026-12-02T12:59:00Z'))?.time).toBe('2026-12-02T12:00:00Z');
    expect(regionFrameAt(de, at('2026-12-02T13:00:00Z'))?.time).toBe('2026-12-02T13:00:00Z');
    expect(regionFrameAt(de, at('2026-12-02T13:50:00Z'))?.time).toBe('2026-12-02T13:00:00Z');
    // The last hour of the loop: no German map.
    expect(regionFrameAt(de, at('2026-12-02T14:00:00Z'))).toBeUndefined();
    expect(regionFrameAt(de, at('2026-12-02T14:40:00Z'))).toBeUndefined();
    // Before its first frame, nothing either.
    expect(regionFrameAt(de, at('2026-12-02T11:59:00Z'))).toBeUndefined();
  });

  it('holds a ten-minute region over the half-hourly stretch, and no longer', () => {
    const nl = loopOf('benelux', ['20261202T1000Z', '20261202T1030Z', '20261202T1440Z']);
    expect(regionFrameAt(nl, at('2026-12-02T10:20:00Z'))?.time).toBe('2026-12-02T10:00:00Z');
    expect(regionFrameAt(nl, at('2026-12-02T11:00:00Z'))).toBeUndefined();
    expect(regionFrameAt(nl, at('2026-12-02T14:50:00Z'))?.time).toBe('2026-12-02T14:40:00Z');
  });
});

describe('one slider over all regions', () => {
  const nl = loopOf('benelux', ['20261202T0240Z', '20261202T1430Z', '20261202T1440Z']);
  const pl = loopOf('pl', ['20261202T1420Z', '20261202T1430Z']);
  const de = loopOf('de', ['20261202T0100Z', '20261202T0200Z', '20261202T0300Z', '20261202T1300Z']);
  const loops = [de, pl, nl];

  it('steps through every region s frames, oldest first, without doubles', () => {
    const track = mergedTrack(loops);
    expect(track).toEqual([
      '2026-12-02T02:40:00Z', '2026-12-02T03:00:00Z', '2026-12-02T13:00:00Z',
      '2026-12-02T14:20:00Z', '2026-12-02T14:30:00Z', '2026-12-02T14:40:00Z',
    ]);
  });

  it('cuts Germany s older reach to the window of the newest region', () => {
    const track = mergedTrack(loops);
    expect(track).not.toContain('2026-12-02T01:00:00Z');
    expect(track).not.toContain('2026-12-02T02:00:00Z');
    // 01:00 is off the track entirely and not worth a download; 02:00 is still on
    // screen at the first step, 02:40, so it is.
    expect(framesOnTrack(de, track).map((f) => f.time)).toEqual([
      '2026-12-02T02:00:00Z', '2026-12-02T03:00:00Z', '2026-12-02T13:00:00Z',
    ]);
  });

  it('is empty with nothing loaded', () => {
    expect(mergedTrack([])).toEqual([]);
  });
});

describe('reading a value across regions', () => {
  const nl = loopOf('benelux', ['20261202T1300Z']);
  const de = loopOf('de', ['20261202T1300Z']);
  const pl = loopOf('pl', ['20261202T1300Z']);
  const loops = [de, pl, nl];
  const t = at('2026-12-02T13:10:00Z');

  const rasters = (over: Partial<Record<FieldRegion, Uint16Array | null>>) =>
    (region: FieldRegion, _frame: FieldFrame) =>
      region in over ? over[region] : { benelux: raster(10), de: raster(5), pl: raster(1) }[region];

  it('draws Germany at the bottom and Benelux on top', () => {
    expect(FIELD_REGIONS).toEqual(['de', 'pl', 'benelux']);
  });

  it('reads each place from its own region', () => {
    expect(sampleRegions(loops, t, 52.37, 4.89, rasters({}))).toBeCloseTo(10); // Amsterdam
    expect(sampleRegions(loops, t, 48.14, 11.58, rasters({}))).toBeCloseTo(5); // München
    expect(sampleRegions(loops, t, 52.23, 21.01, rasters({}))).toBeCloseTo(1); // Warschau
  });

  it('gives the German strip to Benelux, where it is drawn on top', () => {
    // Aachen lies in both boxes.
    expect(sampleRegions(loops, t, 50.78, 6.08, rasters({}))).toBeCloseTo(10);
  });

  it('falls through to the region underneath where the top one has nodata', () => {
    const holes = rasters({ benelux: raster(0, true) });
    expect(sampleRegions(loops, t, 51.0, 7.2, holes)).toBeCloseTo(5);
  });

  it('waits for a raster rather than print the one underneath', () => {
    expect(sampleRegions(loops, t, 50.78, 6.08, rasters({ benelux: null }))).toBeNull();
  });

  it('skips a region with no frame at that instant', () => {
    // Germany s 13:00 frame is gone at 14:10; the strip still reads Benelux, Munich nothing.
    const later = at('2026-12-02T14:10:00Z');
    const nlLater = loopOf('benelux', ['20261202T1400Z']);
    const all = [de, pl, nlLater];
    expect(sampleRegions(all, later, 48.14, 11.58, rasters({}))).toBeNull();
    expect(sampleRegions(all, later, 50.78, 6.08, rasters({}))).toBeCloseTo(10);
  });

  it('has nothing to say outside every box', () => {
    expect(sampleRegions(loops, t, 51.5, -0.13, rasters({}))).toBeNull(); // Londen
  });
});

describe('which regions are on screen', () => {
  const view = { center: [5.2, 52.1] as [number, number], zoom: 6, width: 390, height: 700 };

  it('mounts Benelux and Germany over the Netherlands, not Poland', () => {
    expect(boundsInView(view, BOXES.benelux)).toBe(true);
    expect(boundsInView(view, BOXES.de)).toBe(true);
    expect(boundsInView(view, BOXES.pl)).toBe(false);
  });

  it('mounts Poland once the map is over it', () => {
    expect(boundsInView({ ...view, center: [19, 52] }, BOXES.pl)).toBe(true);
    expect(boundsInView({ ...view, center: [19, 52] }, BOXES.benelux)).toBe(false);
  });
});

describe('the regional sources', () => {
  function fakeFetch(files: Record<string, unknown>) {
    const requested: string[] = [];
    const fetchImpl = (async (url: string) => {
      requested.push(url);
      const body = files[url];
      return {
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        json: async () => body,
        arrayBuffer: async () => body as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    return { fetchImpl, requested };
  }

  it('reads Germany from its own prefix, at its own cadence', async () => {
    const files: Record<string, unknown> = {
      'https://dc.test/de/latest.json': {
        region: 'de', cadence_minutes: 60, stamp: '20261202T1300Z', target: '', variables: ['temperature'],
      },
    };
    for (const s of ['20261202T1100Z', '20261202T1200Z', '20261202T1300Z']) {
      files[`https://dc.test/de/temperature/${s}.json`] = doc('de', s);
    }
    const { fetchImpl, requested } = fakeFetch(files);
    const source = detailchartsSource({ baseUrl: 'https://dc.test', region: 'de', fetchImpl });
    const manifest = await source.manifest('temperature');
    expect(manifest.region).toBe('de');
    expect(manifest.cadence_minutes).toBe(60);
    expect(manifest.frames).toHaveLength(3);
    // Thirteen hourly documents asked for, not thirty-three ten-minute ones.
    expect(requested.filter((u) => u.endsWith('Z.json'))).toHaveLength(13);
    expect(source.overlayUrl(manifest, manifest.frames[2]!)).toBe(
      'https://dc.test/de/temperature/20261202T1300Z.png'
    );
  });

  it('keeps Benelux at the bucket root', async () => {
    const stamp = stampOf(Date.UTC(2026, 11, 2, 14, 40));
    const { fetchImpl } = fakeFetch({
      'https://dc.test/latest.json': { stamp, target: '', variables: ['temperature'] },
      [`https://dc.test/temperature/${stamp}.json`]: doc('benelux', stamp),
    });
    const source = detailchartsSource({ baseUrl: 'https://dc.test', fetchImpl });
    const manifest = await source.manifest('temperature');
    expect(manifest.region).toBe('benelux');
    expect(manifest.cadence_minutes).toBe(10);
  });

  it('keeps rasters within a byte budget, newest kept', async () => {
    const stamps = ['20261202T1420Z', '20261202T1430Z', '20261202T1440Z'];
    const manifest = manifestFromFrames(stamps.map((s) => doc('benelux', s)))!;
    const files: Record<string, unknown> = {};
    for (const s of stamps) files[`https://dc.test/temperature/${s}.bin`] = new ArrayBuffer(200);
    const { fetchImpl, requested } = fakeFetch(files);
    // Room for two rasters of 200 bytes.
    const source = detailchartsSource({ baseUrl: 'https://dc.test', fetchImpl, maxRasterBytes: 450 });
    for (const f of manifest.frames) await source.values(manifest, f);
    await source.values(manifest, manifest.frames[2]!);
    await source.values(manifest, manifest.frames[1]!);
    expect(requested).toHaveLength(3);
    await source.values(manifest, manifest.frames[0]!);
    expect(requested).toHaveLength(4);
  });
});

describe('the uncertainty fade as a setting', () => {
  const withSolid = (stamp: string) => ({ ...doc('benelux', stamp), png_solid: `${stamp}_solid.png` });

  it('fades by default, and remembers when it is switched off', () => {
    expect(DEFAULT_PREFS.fieldFade).toBe(true);
    expect(mergePrefs({ fieldFade: false }).fieldFade).toBe(false);
    expect(mergePrefs({ fieldFade: 'no' }).fieldFade).toBe(true);
  });

  it('draws the solid twin when asked, and the faded picture otherwise', () => {
    const manifest = manifestFromFrames([withSolid('20261202T1430Z'), doc('benelux', '20261202T1440Z')])!;
    const source = detailchartsSource({ baseUrl: 'https://dc.test' });
    const [solidFrame, oldFrame] = manifest.frames;
    expect(solidFrame!.png_solid_url).toBe('20261202T1430Z_solid.png');
    expect(source.overlayUrl(manifest, solidFrame!, true)).toBe(
      'https://dc.test/temperature/20261202T1430Z_solid.png'
    );
    expect(source.overlayUrl(manifest, solidFrame!)).toBe(
      'https://dc.test/temperature/20261202T1430Z.png'
    );
    // A frame from before the pipeline wrote a solid twin keeps its faded picture.
    expect(source.overlayUrl(manifest, oldFrame!, true)).toBe(
      'https://dc.test/temperature/20261202T1440Z.png'
    );
  });
});
