import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type {
  FamiliarSpot,
  GeoPoint,
  QuestEventLog,
  TrackPoint,
  WarpSegment,
} from '../domain/types.ts';

const OPENFREEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const DEFAULT_CENTER: [number, number] = [139.767125, 35.681236]; // Tokyo Station
const DEFAULT_ZOOM = 12.2; // Approx. 5-10 km radius scale

const SPOTS_SOURCE_ID = 'sanpo-familiar-spots';
const SPOT_CIRCLES_SOURCE_ID = 'sanpo-familiar-spot-circles';
const TRACK_SOURCE_ID = 'sanpo-walk-track';
const WARP_SOURCE_ID = 'sanpo-warp-segments';
const USER_POINT_SOURCE_ID = 'sanpo-user-point';
const USER_ACCURACY_SOURCE_ID = 'sanpo-user-accuracy';
const EVENT_PINS_SOURCE_ID = 'sanpo-event-pins';

export const SUBWAY_LAYER_ID = 'sanpo-highlight-subway';
export const GROUND_RAIL_LAYER_ID = 'sanpo-highlight-rail';
export const WATERWAY_LAYER_ID = 'sanpo-highlight-waterway';

const DIRECTION_LAYER_IDS = [
  'sanpo-direction-arrows-roads',
  'sanpo-direction-arrows-track',
] as const;

export function buildTrackSegmentsGeoJson(
  track: readonly TrackPoint[],
): GeoJSON.FeatureCollection {
  const bySegment = new Map<number, [number, number][]>();
  for (const pt of track) {
    const list = bySegment.get(pt.segmentIndex) ?? [];
    list.push([pt.lng, pt.lat]);
    bySegment.set(pt.segmentIndex, list);
  }

  const features: GeoJSON.Feature[] = [];
  for (const [segmentIndex, coords] of bySegment.entries()) {
    if (coords.length < 2) continue;
    features.push({
      type: 'Feature',
      properties: { segmentIndex },
      geometry: {
        type: 'LineString',
        coordinates: coords,
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function buildWarpSegmentsGeoJson(
  warps: readonly WarpSegment[],
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const warp of warps) {
    if (!warp.fromPoint || !warp.toPoint) continue;
    features.push({
      type: 'Feature',
      properties: {
        id: warp.id,
        label: warp.label ?? '電車移動',
        fromSegmentIndex: warp.fromSegmentIndex,
        toSegmentIndex: warp.toSegmentIndex,
      },
      geometry: {
        type: 'LineString',
        coordinates: [
          [warp.fromPoint.lng, warp.fromPoint.lat],
          [warp.toPoint.lng, warp.toPoint.lat],
        ],
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function buildEventPinsGeoJson(
  events: readonly QuestEventLog[],
  selectedEventId?: string | null,
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const ev of events) {
    if (!ev.point) continue;
    features.push({
      type: 'Feature',
      properties: {
        id: ev.id,
        kind: ev.kind,
        timestamp: ev.timestamp,
        ruleTitle: ev.ruleTitle ?? '',
        detail: ev.detail,
        scoreDelta: ev.scoreDelta,
        selected: ev.id === selectedEventId ? 1 : 0,
      },
      geometry: {
        type: 'Point',
        coordinates: [ev.point.lng, ev.point.lat],
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

function createDirectionArrowImage(): ImageData {
  const size = 24;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = '#0f766e';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(4, 5);
    ctx.lineTo(20, 12);
    ctx.lineTo(4, 19);
    ctx.lineTo(8, 12);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  return (
    ctx?.getImageData(0, 0, size, size) ??
    new ImageData(new Uint8ClampedArray(size * size * 4), size, size)
  );
}

function createCirclePolygon(
  center: GeoPoint,
  radiusMeters: number,
  steps = 40,
): [number, number][] {
  const coords: [number, number][] = [];
  const earthRadius = 6_371_000;
  const latRad = (center.lat * Math.PI) / 180;
  const lngRad = (center.lng * Math.PI) / 180;
  const angularDist = radiusMeters / earthRadius;

  for (let i = 0; i <= steps; i++) {
    const bearing = (2 * Math.PI * i) / steps;
    const sinLat =
      Math.sin(latRad) * Math.cos(angularDist) +
      Math.cos(latRad) * Math.sin(angularDist) * Math.cos(bearing);
    const pointLat = Math.asin(sinLat);
    const pointLng =
      lngRad +
      Math.atan2(
        Math.sin(bearing) * Math.sin(angularDist) * Math.cos(latRad),
        Math.cos(angularDist) - Math.sin(latRad) * Math.sin(pointLat),
      );
    coords.push([(pointLng * 180) / Math.PI, (pointLat * 180) / Math.PI]);
  }
  return coords;
}

function formatPinPopupContent(ev: QuestEventLog): HTMLElement {
  const box = document.createElement('div');
  box.className = 'map-popup';

  const header = document.createElement('div');
  header.className = 'map-popup__header';

  const d = new Date(ev.timestamp);
  const timeStr = Number.isNaN(d.getTime())
    ? ''
    : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

  const timeEl = document.createElement('span');
  timeEl.className = 'map-popup__time';
  timeEl.textContent = timeStr;
  header.append(timeEl);

  if (ev.scoreDelta !== 0) {
    const deltaEl = document.createElement('span');
    deltaEl.className = `map-popup__delta ${ev.scoreDelta > 0 ? 'map-popup__delta--bonus' : 'map-popup__delta--penalty'}`;
    deltaEl.textContent =
      ev.scoreDelta > 0 ? `+${ev.scoreDelta}pt` : `${ev.scoreDelta}pt`;
    header.append(deltaEl);
  }
  box.append(header);

  if (ev.ruleTitle) {
    const titleEl = document.createElement('strong');
    titleEl.className = 'map-popup__title';
    titleEl.textContent = ev.ruleTitle;
    box.append(titleEl);
  }

  const detailEl = document.createElement('p');
  detailEl.className = 'map-popup__detail';
  detailEl.textContent = ev.detail;
  box.append(detailEl);

  return box;
}

export interface UserLocationPoint extends GeoPoint {
  accuracyMeters?: number;
}

export interface SanpoMapController {
  setDirectionIconsVisible(visible: boolean): void;
  setFamiliarSpots(spots: readonly FamiliarSpot[]): void;
  setTrackData(
    track: readonly TrackPoint[],
    warpSegments?: readonly WarpSegment[],
  ): void;
  setEventPins(
    events: readonly QuestEventLog[],
    selectedEventId?: string | null,
  ): void;
  focusEventPin(eventId: string): void;
  fitToData(): void;
  setUserLocation(
    point: UserLocationPoint,
    flyTo?: boolean,
  ): void;
  appendTrackPoint(point: GeoPoint): void;
  resize(): void;
  destroy(): void;
}

export interface CreateMapViewOptions {
  container: HTMLElement;
  initialCenter?: GeoPoint;
  initialUserLocation?: UserLocationPoint;
  initialSpots?: readonly FamiliarSpot[];
  initialTrack?: readonly TrackPoint[];
  initialWarpSegments?: readonly WarpSegment[];
  initialEventPins?: readonly QuestEventLog[];
  showDirectionIcons?: boolean;
  fitOnLoad?: boolean;
  enableGeolocateControl?: boolean;
  onStatusChange?: (message: string) => void;
  onEventPinClick?: (eventId: string) => void;
  onGeolocate?: (location: UserLocationPoint) => void;
}

export function createSanpoMapView(
  options: CreateMapViewOptions,
): SanpoMapController {
  const {
    container,
    initialCenter,
    initialUserLocation,
    initialSpots = [],
    initialTrack = [],
    initialWarpSegments = [],
    initialEventPins = [],
    showDirectionIcons = false,
    fitOnLoad = false,
    enableGeolocateControl = false,
    onStatusChange,
    onEventPinClick,
    onGeolocate,
  } = options;

  let isStyleReady = false;
  let directionIconsVisible = showDirectionIcons;
  let spotsCache: FamiliarSpot[] = [...initialSpots];
  let trackCache: TrackPoint[] = [...initialTrack];
  let warpCache: WarpSegment[] = [...initialWarpSegments];
  let eventPinsCache: QuestEventLog[] = [...initialEventPins];
  let selectedEventIdCache: string | null = null;
  let activePopup: maplibregl.Popup | null = null;

  const fallbackCenterPoint: GeoPoint | undefined =
    initialUserLocation ??
    initialCenter ??
    (trackCache.length > 0
      ? {
          lat: trackCache[trackCache.length - 1].lat,
          lng: trackCache[trackCache.length - 1].lng,
        }
      : eventPinsCache.find((e) => e.point)?.point);

  let userPointCache: UserLocationPoint | null = initialUserLocation ?? null;

  const map = new maplibregl.Map({
    container,
    style: OPENFREEMAP_STYLE_URL,
    center: fallbackCenterPoint
      ? [fallbackCenterPoint.lng, fallbackCenterPoint.lat]
      : DEFAULT_CENTER,
    zoom: DEFAULT_ZOOM,
    attributionControl: { compact: true },
  });

  map.addControl(
    new maplibregl.NavigationControl({ showCompass: true }),
    'top-right',
  );
  if (enableGeolocateControl) {
    const geolocateControl = new maplibregl.GeolocateControl({
      positionOptions: {
        enableHighAccuracy: true,
        timeout: 10_000,
      },
      trackUserLocation: true,
      showAccuracyCircle: true,
      showUserLocation: true,
    });
    geolocateControl.on('geolocate', (event: unknown) => {
      const coords = (
        event as {
          coords?: { latitude?: number; longitude?: number; accuracy?: number };
        }
      )?.coords;
      if (
        typeof coords?.latitude === 'number' &&
        typeof coords?.longitude === 'number'
      ) {
        const loc: UserLocationPoint = {
          lat: Number(coords.latitude.toFixed(6)),
          lng: Number(coords.longitude.toFixed(6)),
          accuracyMeters:
            typeof coords.accuracy === 'number' && Number.isFinite(coords.accuracy)
              ? Math.round(coords.accuracy)
              : undefined,
        };
        userPointCache = loc;
        if (isStyleReady) {
          updateUserPointGeoJson();
        }
        onGeolocate?.(loc);
      }
    });
    map.addControl(geolocateControl, 'top-right');
  }
  map.addControl(
    new maplibregl.ScaleControl({ maxWidth: 100, unit: 'metric' }),
    'bottom-left',
  );

  function updateSpotsGeoJson(): void {
    const pointSource = map.getSource(SPOTS_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    const circleSource = map.getSource(SPOT_CIRCLES_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;

    if (pointSource) {
      pointSource.setData({
        type: 'FeatureCollection',
        features: spotsCache.map((spot) => ({
          type: 'Feature',
          properties: { name: spot.name, radius: `${spot.radiusMeters}m` },
          geometry: { type: 'Point', coordinates: [spot.lng, spot.lat] },
        })),
      });
    }

    if (circleSource) {
      circleSource.setData({
        type: 'FeatureCollection',
        features: spotsCache.map((spot) => ({
          type: 'Feature',
          properties: { name: spot.name },
          geometry: {
            type: 'Polygon',
            coordinates: [createCirclePolygon(spot, spot.radiusMeters)],
          },
        })),
      });
    }
  }

  function updateTrackGeoJson(): void {
    const trackSource = map.getSource(TRACK_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (trackSource) {
      trackSource.setData(buildTrackSegmentsGeoJson(trackCache));
    }

    const warpSource = map.getSource(WARP_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (warpSource) {
      warpSource.setData(buildWarpSegmentsGeoJson(warpCache));
    }
  }

  function updateUserPointGeoJson(): void {
    const userSource = map.getSource(USER_POINT_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (userSource) {
      userSource.setData({
        type: 'FeatureCollection',
        features: userPointCache
          ? [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'Point',
                  coordinates: [userPointCache.lng, userPointCache.lat],
                },
              },
            ]
          : [],
      });
    }

    const accuracySource = map.getSource(USER_ACCURACY_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (accuracySource) {
      const acc = userPointCache?.accuracyMeters;
      accuracySource.setData({
        type: 'FeatureCollection',
        features:
          userPointCache && acc && acc >= 10
            ? [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      createCirclePolygon(
                        userPointCache,
                        Math.min(acc, 500),
                        36,
                      ),
                    ],
                  },
                },
              ]
            : [],
      });
    }
  }

  function updateEventPinsGeoJson(): void {
    const pinSource = map.getSource(EVENT_PINS_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (!pinSource) return;
    pinSource.setData(
      buildEventPinsGeoJson(eventPinsCache, selectedEventIdCache),
    );
  }

  function applyDirectionVisibility(): void {
    if (!isStyleReady) return;
    const vis = directionIconsVisible ? 'visible' : 'none';
    for (const layerId of DIRECTION_LAYER_IDS) {
      if (map.getLayer(layerId)) {
        map.setLayoutProperty(layerId, 'visibility', vis);
      }
    }
  }

  function showPopupForEvent(ev: QuestEventLog): void {
    if (!ev.point) return;
    activePopup?.remove();
    activePopup = new maplibregl.Popup({
      closeButton: true,
      closeOnClick: true,
      offset: 12,
      maxWidth: '240px',
    })
      .setLngLat([ev.point.lng, ev.point.lat])
      .setDOMContent(formatPinPopupContent(ev))
      .addTo(map);
  }

  function fitMapToData(): void {
    const coords: [number, number][] = [];
    for (const pt of trackCache) {
      coords.push([pt.lng, pt.lat]);
    }
    for (const ev of eventPinsCache) {
      if (ev.point) coords.push([ev.point.lng, ev.point.lat]);
    }
    if (coords.length === 0) return;
    if (coords.length === 1) {
      map.flyTo({ center: coords[0], zoom: 14.2, duration: 500 });
      return;
    }
    const bounds = new maplibregl.LngLatBounds(coords[0], coords[0]);
    for (const c of coords) bounds.extend(c);
    map.fitBounds(bounds, { padding: 48, maxZoom: 15.5, duration: 500 });
  }

  map.on('load', () => {
    isStyleReady = true;
    onStatusChange?.(
      'OpenFreeMap（地上鉄道・地下鉄点線・河川レイヤー強調）を表示中',
    );

    if (!map.hasImage('sanpo-direction-arrow')) {
      map.addImage('sanpo-direction-arrow', createDirectionArrowImage(), {
        pixelRatio: 2,
      });
    }

    const style = map.getStyle();
    const hasOpenMapTiles = Boolean(style.sources?.openmaptiles);

    // 1. Emphasize base water & rail style layers
    for (const layer of style.layers ?? []) {
      const idLower = layer.id.toLowerCase();
      if (
        layer.type === 'fill' &&
        (idLower.includes('water') || idLower.includes('river'))
      ) {
        try {
          map.setPaintProperty(layer.id, 'fill-color', '#7dd3fc');
          map.setPaintProperty(layer.id, 'fill-opacity', 0.72);
        } catch {
          // Ignore incompatible paint props
        }
      }
      if (layer.type === 'line' && idLower.includes('waterway')) {
        try {
          map.setPaintProperty(layer.id, 'line-color', '#0284c7');
        } catch {
          // Ignore
        }
      }
      if (
        layer.type === 'line' &&
        (idLower.includes('rail') || idLower.includes('transit'))
      ) {
        try {
          map.setPaintProperty(layer.id, 'line-color', '#c2410c');
        } catch {
          // Ignore
        }
      }
    }

    // 2. Explicit high-visibility vector emphasis layers:
    //    (a) Rivers/waterways, (b) Ground railway network, (c) Dashed subway/underground rail
    if (hasOpenMapTiles) {
      if (!map.getLayer(WATERWAY_LAYER_ID)) {
        map.addLayer({
          id: WATERWAY_LAYER_ID,
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'waterway',
          paint: {
            'line-color': '#0284c7',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2, 14, 5],
            'line-opacity': 0.88,
          },
        });
      }

      // Ground railways (exclude subway & underground tunnel sections)
      const groundRailFilter: maplibregl.FilterSpecification = [
        'all',
        ['in', ['get', 'class'], ['literal', ['rail', 'transit']]],
        ['!=', ['get', 'subclass'], 'subway'],
        ['!=', ['get', 'brunnel'], 'tunnel'],
      ];

      if (!map.getLayer(GROUND_RAIL_LAYER_ID)) {
        map.addLayer({
          id: GROUND_RAIL_LAYER_ID,
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          filter: groundRailFilter,
          paint: {
            'line-color': '#c2410c',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.2, 14, 4.2],
            'line-opacity': 0.92,
          },
        });
      }

      if (!map.getLayer('sanpo-highlight-rail-ties')) {
        map.addLayer({
          id: 'sanpo-highlight-rail-ties',
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          filter: groundRailFilter,
          paint: {
            'line-color': '#fff7ed',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.2, 14, 2],
            'line-dasharray': [2, 3],
            'line-opacity': 0.95,
          },
        });
      }

      // Subway / underground transit lines rendered in distinct purple dashed style
      const subwayFilter: maplibregl.FilterSpecification = [
        'all',
        ['in', ['get', 'class'], ['literal', ['rail', 'transit']]],
        [
          'any',
          ['==', ['get', 'subclass'], 'subway'],
          ['==', ['get', 'brunnel'], 'tunnel'],
        ],
      ];

      if (!map.getLayer(SUBWAY_LAYER_ID)) {
        map.addLayer({
          id: SUBWAY_LAYER_ID,
          type: 'line',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          filter: subwayFilter,
          paint: {
            'line-color': '#7c3aed',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2, 14, 3.8],
            'line-dasharray': [3, 2.5],
            'line-opacity': 0.92,
          },
        });
      }

      // Direction arrows on vector roads (default OFF)
      if (!map.getLayer('sanpo-direction-arrows-roads')) {
        map.addLayer({
          id: 'sanpo-direction-arrows-roads',
          type: 'symbol',
          source: 'openmaptiles',
          'source-layer': 'transportation',
          filter: [
            'in',
            ['get', 'class'],
            [
              'literal',
              ['primary', 'secondary', 'tertiary', 'minor', 'path'],
            ],
          ],
          layout: {
            visibility: directionIconsVisible ? 'visible' : 'none',
            'symbol-placement': 'line',
            'symbol-spacing': 90,
            'icon-image': 'sanpo-direction-arrow',
            'icon-size': 0.8,
            'icon-rotation-alignment': 'map',
            'icon-allow-overlap': false,
          },
        });
      }
    }

    // 3. Familiar Spots (circles + pins)
    map.addSource(SPOT_CIRCLES_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-spot-circles-fill',
      type: 'fill',
      source: SPOT_CIRCLES_SOURCE_ID,
      paint: {
        'fill-color': '#d97706',
        'fill-opacity': 0.14,
      },
    });
    map.addLayer({
      id: 'sanpo-spot-circles-stroke',
      type: 'line',
      source: SPOT_CIRCLES_SOURCE_ID,
      paint: {
        'line-color': '#b45309',
        'line-width': 1.5,
        'line-dasharray': [3, 2],
      },
    });

    map.addSource(SPOTS_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-spot-pins',
      type: 'circle',
      source: SPOTS_SOURCE_ID,
      paint: {
        'circle-radius': 6,
        'circle-color': '#d97706',
        'circle-stroke-width': 2,
        'circle-stroke-color': '#ffffff',
      },
    });

    // 4. Transit-warp dashed connectors (between walking segments)
    map.addSource(WARP_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-warp-line',
      type: 'line',
      source: WARP_SOURCE_ID,
      paint: {
        'line-color': '#64748b',
        'line-width': 2.5,
        'line-dasharray': [2, 3],
        'line-opacity': 0.85,
      },
    });

    // 5. Walk track segments + direction arrows (default OFF)
    map.addSource(TRACK_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-walk-track-line',
      type: 'line',
      source: TRACK_SOURCE_ID,
      paint: {
        'line-color': '#1b5e4b',
        'line-width': 4,
        'line-opacity': 0.9,
      },
    });
    map.addLayer({
      id: 'sanpo-direction-arrows-track',
      type: 'symbol',
      source: TRACK_SOURCE_ID,
      layout: {
        visibility: directionIconsVisible ? 'visible' : 'none',
        'symbol-placement': 'line',
        'symbol-spacing': 60,
        'icon-image': 'sanpo-direction-arrow',
        'icon-size': 1,
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
      },
    });

    // 6. Quest Event Pins (bonus / penalty / memo / refill / warp)
    map.addSource(EVENT_PINS_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-event-pins-selected-halo',
      type: 'circle',
      source: EVENT_PINS_SOURCE_ID,
      filter: ['==', ['get', 'selected'], 1],
      paint: {
        'circle-radius': 15,
        'circle-color': '#1b5e4b',
        'circle-opacity': 0.28,
      },
    });
    map.addLayer({
      id: 'sanpo-event-pins-circle',
      type: 'circle',
      source: EVENT_PINS_SOURCE_ID,
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'selected'], 1],
          9.5,
          7,
        ],
        'circle-color': [
          'match',
          ['get', 'kind'],
          'bonus',
          '#15803d',
          'penalty',
          '#be123c',
          'memo',
          '#d97706',
          'refill_add',
          '#4338ca',
          'refill_swap',
          '#4338ca',
          'warp',
          '#475569',
          '#0f766e',
        ],
        'circle-stroke-width': 2.2,
        'circle-stroke-color': '#ffffff',
      },
    });

    map.on('click', 'sanpo-event-pins-circle', (e) => {
      const feature = e.features?.[0];
      const eventId = feature?.properties?.id;
      if (typeof eventId !== 'string') return;
      const found = eventPinsCache.find((ev) => ev.id === eventId);
      if (found) {
        selectedEventIdCache = eventId;
        updateEventPinsGeoJson();
        showPopupForEvent(found);
        onEventPinClick?.(eventId);
      }
    });

    map.on('mouseenter', 'sanpo-event-pins-circle', () => {
      map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'sanpo-event-pins-circle', () => {
      map.getCanvas().style.cursor = '';
    });

    // 7. Current user location marker (vivid blue dot + halo + accuracy ring)
    map.addSource(USER_ACCURACY_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-user-accuracy-fill',
      type: 'fill',
      source: USER_ACCURACY_SOURCE_ID,
      paint: {
        'fill-color': '#2563eb',
        'fill-opacity': 0.12,
      },
    });
    map.addLayer({
      id: 'sanpo-user-accuracy-stroke',
      type: 'line',
      source: USER_ACCURACY_SOURCE_ID,
      paint: {
        'line-color': '#2563eb',
        'line-width': 1.2,
        'line-opacity': 0.4,
      },
    });

    map.addSource(USER_POINT_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'sanpo-user-point-halo',
      type: 'circle',
      source: USER_POINT_SOURCE_ID,
      paint: {
        'circle-radius': 18,
        'circle-color': '#2563eb',
        'circle-opacity': 0.22,
      },
    });
    map.addLayer({
      id: 'sanpo-user-point-dot',
      type: 'circle',
      source: USER_POINT_SOURCE_ID,
      paint: {
        'circle-radius': 7.5,
        'circle-color': '#2563eb',
        'circle-stroke-width': 3,
        'circle-stroke-color': '#ffffff',
      },
    });

    updateSpotsGeoJson();
    updateTrackGeoJson();
    updateEventPinsGeoJson();
    updateUserPointGeoJson();
    applyDirectionVisibility();

    if (fitOnLoad) {
      fitMapToData();
    }
  });

  map.on('error', () => {
    onStatusChange?.(
      '地図タイルの読み込みに失敗しました（オフラインでもルール判定は利用できます）',
    );
  });

  return {
    setDirectionIconsVisible(visible: boolean) {
      directionIconsVisible = visible;
      applyDirectionVisibility();
    },
    setFamiliarSpots(spots: readonly FamiliarSpot[]) {
      spotsCache = [...spots];
      if (isStyleReady) {
        updateSpotsGeoJson();
      }
    },
    setTrackData(
      track: readonly TrackPoint[],
      warpSegments: readonly WarpSegment[] = [],
    ) {
      trackCache = [...track];
      warpCache = [...warpSegments];
      if (trackCache.length > 0) {
        const latest = trackCache[trackCache.length - 1];
        userPointCache = { lat: latest.lat, lng: latest.lng };
      }
      if (isStyleReady) {
        updateTrackGeoJson();
        updateUserPointGeoJson();
      }
    },
    setEventPins(
      events: readonly QuestEventLog[],
      selectedEventId: string | null = null,
    ) {
      eventPinsCache = [...events];
      selectedEventIdCache = selectedEventId;
      if (isStyleReady) {
        updateEventPinsGeoJson();
      }
    },
    focusEventPin(eventId: string) {
      const found = eventPinsCache.find((ev) => ev.id === eventId);
      if (!found || !found.point) return;
      selectedEventIdCache = eventId;
      if (isStyleReady) {
        updateEventPinsGeoJson();
      }
      map.flyTo({
        center: [found.point.lng, found.point.lat],
        zoom: Math.max(map.getZoom(), 14.5),
        duration: 500,
      });
      showPopupForEvent(found);
    },
    fitToData() {
      if (isStyleReady) {
        fitMapToData();
      }
    },
    setUserLocation(point: UserLocationPoint, flyTo = true) {
      userPointCache = point;
      if (isStyleReady) {
        updateUserPointGeoJson();
      }
      if (flyTo) {
        map.flyTo({
          center: [point.lng, point.lat],
          zoom: Math.max(map.getZoom(), DEFAULT_ZOOM),
          duration: 600,
        });
      }
    },
    appendTrackPoint(point: GeoPoint) {
      const lastSeg =
        trackCache.length > 0
          ? trackCache[trackCache.length - 1].segmentIndex
          : 0;
      trackCache.push({
        lat: point.lat,
        lng: point.lng,
        timestamp: new Date().toISOString(),
        segmentIndex: lastSeg,
      });
      userPointCache = point;
      if (isStyleReady) {
        updateTrackGeoJson();
        updateUserPointGeoJson();
      }
    },
    resize() {
      map.resize();
    },
    destroy() {
      activePopup?.remove();
      map.remove();
    },
  };
}
