/**
 * The field overlays on the map, one region at a time and the regions stacked.
 *
 * Every frame goes up as its own image source and stepping only flips which one is
 * opaque — the rule `RadarLayer` is built on, and the reason both loops animate without
 * a blank between frames. Nothing is fetched, decoded or re-rasterised while the play
 * head is running.
 *
 * ## Under the basemap's own marks, and short of solid
 *
 * The layer is inserted into the basemap rather than laid over it, so the map keeps the
 * marks that make it a map. How deep is `LAYER_DEPTH.field` in `../radar/mapStyle`: under
 * the water as well as the boundaries and the names, which is a band deeper than either
 * rain layer goes. A field covers the whole country by design — unlike a shower, which
 * leaves most of the map alone — so a lake it painted over would simply cease to exist,
 * and without any of this the map loses every name it has the moment the layer comes up.
 *
 * It is drawn well short of solid on top of that. The overlay already carries its own
 * fade — its alpha is the posterior's uncertainty — and this is a second, flat one over
 * it, so the roads and the towns under the field still read as the ground it is drawn
 * on. Layer order decides what is painted over what; this decides how much of what is
 * underneath survives being covered. They are separate questions and this layer answers
 * both.
 *
 * ## A band in the basemap per region
 *
 * The regions are drawn Germany, Poland, Benelux from the bottom up (`FIELD_REGIONS`), so
 * the German strip shows the Benelux run. That order cannot rest on the order the frames
 * happen to mount in — a region scrolled into view later would land on top — so each
 * region gets an invisible anchor layer, mounted together and in order, and its frames
 * are inserted under its own anchor. A region can then come and go without moving.
 *
 * Only regions whose box is on screen are mounted: every frame is a texture, and a
 * reader looking at Zeeland has no use for Poland's.
 *
 * ## Linear resampling
 *
 * Where radar uses `nearest`. The radar's cells are measurements and interpolating them
 * invents precision; this is a *posterior mean field* — smooth by construction,
 * evaluated on a grid — so a smooth enlargement is closer to what the model says than a
 * staircase of kilometre squares would be.
 */
import { memo, useMemo } from 'react';
import { ImageSource, Layer } from '@maplibre/maplibre-react-native';
import type { LngLat } from '@maplibre/maplibre-react-native';
import {
  boundsInView, overlayBounds,
  type FieldFrame, type FieldManifest, type FieldRegion, type FieldSource,
} from '../../core/fields';
import type { GeoBounds } from '../../core/radar';
import type { MapView } from '../../core/radar/bubbles';
import type { FieldRegionLayer, FieldSources } from './useFields';

/** Slack around the viewport before a region is mounted, so a slow pan does not reveal
 *  an empty edge before the region's frames have been put up. */
const VIEW_MARGIN_PT = 120;

/**
 * How opaque the visible frame is drawn (0.7, at the client's direction, 2026-09-15).
 *
 * Well short of solid, and deliberately: roughly a third of the basemap comes through,
 * so the road network and the built-up areas still read as a faint ground under the
 * field. That is a different question from the layer order — the roads are *under* the
 * weather either way (`LAYER_DEPTH`), this decides how much of them survives the
 * covering. Lower than either rain layer, because a field covers the whole country and
 * would otherwise erase the map it is drawn on.
 */
const OVERLAY_OPACITY = 0.7;

const PAINT = {
  'raster-fade-duration': 0,
  'raster-opacity-transition': { duration: 0, delay: 0 },
  'raster-resampling': 'linear',
} as const;

/** MapLibre wants the four corners clockwise from the top left. */
function cornersOf(b: GeoBounds): [LngLat, LngLat, LngLat, LngLat] {
  return [
    [b.west, b.north],
    [b.east, b.north],
    [b.east, b.south],
    [b.west, b.south],
  ];
}

export interface FieldLayersProps {
  /** Bottom to top. */
  layers: readonly FieldRegionLayer[];
  sources: FieldSources;
  /** The style layer the whole band goes under. */
  beforeId?: string;
  /** The map on screen; null mounts every region. */
  view: MapView | null;
  /** Draw the pictures without the uncertainty fade (`Prefs.fieldFade` off). */
  solid?: boolean;
}

const anchorId = (region: FieldRegion) => `field-anchor-${region}`;
const HIDDEN = { visibility: 'none' } as const;

export function FieldLayers({ layers, sources, beforeId, view, solid = false }: FieldLayersProps) {
  return (
    <>
      {layers.map(({ region }) => (
        <Layer
          key={anchorId(region)}
          type="background"
          id={anchorId(region)}
          beforeId={beforeId}
          layout={HIDDEN}
        />
      ))}
      {layers.map((layer) => {
        const source = sources[layer.region];
        if (!source) return null;
        if (view && !boundsInView(view, layer.manifest.bounds_wgs84, VIEW_MARGIN_PT)) return null;
        return (
          <FieldLayer
            key={layer.region}
            region={layer.region}
            manifest={layer.manifest}
            frames={layer.frames}
            active={layer.active}
            source={source}
            beforeId={anchorId(layer.region)}
            solid={solid}
          />
        );
      })}
    </>
  );
}

export interface FieldLayerProps {
  region: FieldRegion;
  manifest: FieldManifest;
  frames: readonly FieldFrame[];
  /** The frame to show; none where the region has nothing for the moment. Everything
   *  else stays mounted at zero opacity. */
  active: FieldFrame | undefined;
  source: FieldSource;
  /** The style layer to draw beneath, so the labels stay on top. Undefined draws on
   *  top of everything, which is what happens while the style is still loading. */
  beforeId?: string;
  solid?: boolean;
}

export function FieldLayer({
  region, manifest, frames, active, source, beforeId, solid = false,
}: FieldLayerProps) {
  const { west, east, south, north } = overlayBounds(manifest);
  const corners = useMemo(
    () => cornersOf({ west, east, south, north }),
    [west, east, south, north]
  );

  return (
    <>
      {frames.map((frame) => {
        let url: string;
        try {
          url = source.overlayUrl(manifest, frame, solid);
        } catch {
          // A frame the source cannot draw is left out rather than mounted blank. On a
          // layer that fades out by design, a blank frame is indistinguishable from
          // ground the regression had nothing to say about.
          return null;
        }
        // The picture is part of the id, so flipping the setting replaces each image
        // source rather than asking MapLibre to swap a URL under a mounted one.
        const picture = solid && frame.png_solid_url ? 'solid' : 'faded';
        const id = `field-${region}-${manifest.variable}-${frame.time}-${picture}`;
        return (
          <FrameOverlay
            key={id}
            id={id}
            url={url}
            corners={corners}
            beforeId={beforeId}
            visible={frame.time === active?.time}
          />
        );
      })}
    </>
  );
}

/**
 * One frame, memoised on primitives: a slider step then re-renders the two frames whose
 * visibility changed instead of sending new props for every overlay across the bridge.
 */
const FrameOverlay = memo(function FrameOverlay({
  id, url, corners, beforeId, visible,
}: {
  id: string;
  url: string;
  corners: [LngLat, LngLat, LngLat, LngLat];
  beforeId?: string;
  visible: boolean;
}) {
  const paint = useMemo(
    () => ({ ...PAINT, 'raster-opacity': visible ? OVERLAY_OPACITY : 0 }),
    [visible]
  );
  return (
    <ImageSource id={id} url={url} coordinates={corners}>
      <Layer type="raster" id={`${id}-layer`} beforeId={beforeId} paint={paint} />
    </ImageSource>
  );
});
