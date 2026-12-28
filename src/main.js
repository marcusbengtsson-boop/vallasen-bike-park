import { Map, Marker, addProtocol, setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "./style.css";

setWorkerUrl(new URL(workerUrl, window.location.href).href);

const LANTMATERIET_ATTRIBUTION = "© Lantmäteriet (CC BY 4.0)";
const GLOBAL_DEM_MAXZOOM = 15;
const DEM_TILE_CACHE = new globalThis.Map();
let LOCAL_DEM_RANGES = {
  12: { x: [2196, 2197], y: [1267, 1267] },
  13: { x: [4393, 4394], y: [2534, 2535] },
  14: { x: [8787, 8789], y: [5069, 5071] },
  15: { x: [17574, 17578], y: [10139, 10143] },
  16: { x: [35148, 35157], y: [20278, 20287] },
};

async function loadTerrainMeta() {
  try {
    const res = await fetch("/data/terrain-meta.json");
    if (!res.ok) return;
    const meta = await res.json();
    if (!meta?.tile_ranges) return;
    const next = {};
    for (const [zoom, range] of Object.entries(meta.tile_ranges)) {
      next[Number(zoom)] = { x: range.x, y: range.y };
    }
    LOCAL_DEM_RANGES = next;
  } catch {
    /* keep bundled tile ranges */
  }
}

function localDemTile(z, x, y) {
  const range = LOCAL_DEM_RANGES[z];
  return !!range && x >= range.x[0] && x <= range.x[1] && y >= range.y[0] && y <= range.y[1];
}

function parentDemTile(z, x, y) {
  let zoom = z;
  let tileX = x;
  let tileY = y;
  while (zoom > GLOBAL_DEM_MAXZOOM) {
    zoom -= 1;
    tileX >>= 1;
    tileY >>= 1;
  }
  return { z: zoom, x: tileX, y: tileY };
}

function globalDemUrl(z, x, y) {
  const tile = parentDemTile(z, x, y);
  return `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${tile.z}/${tile.x}/${tile.y}.png`;
}

function isPng(buffer) {
  const bytes = new Uint8Array(buffer);
  return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function canvasPngBuffer(canvas) {
  if (typeof canvas.convertToBlob === "function") {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return blob.arrayBuffer();
  }
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("DEM PNG"))), "image/png");
  });
  return blob.arrayBuffer();
}

async function overzoomTerrarium(parentBuffer, z, x, y) {
  const parent = parentDemTile(z, x, y);
  const scale = 2 ** (z - parent.z);
  const quadX = ((x % scale) + scale) % scale;
  const quadY = ((y % scale) + scale) % scale;
  const bitmap = await createImageBitmap(new Blob([parentBuffer], { type: "image/png" }));
  const srcCanvas = makeCanvas(bitmap.width, bitmap.height);
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
  srcCtx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const src = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
  const srcSize = srcCanvas.width;
  const quad = srcSize / scale;
  const outSize = 256;
  const destCanvas = makeCanvas(outSize, outSize);
  const destCtx = destCanvas.getContext("2d");
  const dest = destCtx.createImageData(outSize, outSize);
  for (let py = 0; py < outSize; py++) {
    const sy = Math.min(srcSize - 1, Math.floor(quadY * quad + ((py + 0.5) * quad) / outSize));
    for (let px = 0; px < outSize; px++) {
      const sx = Math.min(srcSize - 1, Math.floor(quadX * quad + ((px + 0.5) * quad) / outSize));
      const si = (sy * srcSize + sx) * 4;
      const di = (py * outSize + px) * 4;
      dest.data[di] = src.data[si];
      dest.data[di + 1] = src.data[si + 1];
      dest.data[di + 2] = src.data[si + 2];
      dest.data[di + 3] = 255;
    }
  }
  destCtx.putImageData(dest, 0, 0);
  return canvasPngBuffer(destCanvas);
}

async function fetchDemTile(url, abortController) {
  const cached = DEM_TILE_CACHE.get(url);
  if (cached) return { data: cached.slice(0) };
  const response = await fetch(url, { signal: abortController.signal });
  if (!response.ok) throw new Error(`DEM ${response.status} ${url}`);
  const data = await response.arrayBuffer();
  if (!isPng(data)) throw new Error(`DEM inte PNG: ${url}`);
  DEM_TILE_CACHE.set(url, data);
  return { data: data.slice(0) };
}

async function fetchGlobalDemTile(z, x, y, abortController) {
  if (z <= GLOBAL_DEM_MAXZOOM) {
    return fetchDemTile(globalDemUrl(z, x, y), abortController);
  }
  const key = `overzoom:${z}/${x}/${y}`;
  const cached = DEM_TILE_CACHE.get(key);
  if (cached) return { data: cached.slice(0) };
  const parent = await fetchDemTile(globalDemUrl(z, x, y), abortController);
  const data = await overzoomTerrarium(parent.data, z, x, y);
  DEM_TILE_CACHE.set(key, data);
  return { data: data.slice(0) };
}

addProtocol("vallasen-dem", async (params, abortController) => {
  const match = params.url.match(/(\d+)\/(\d+)\/(\d+)/);
  if (!match) throw new Error(`Ogiltig DEM-url: ${params.url}`);
  const z = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (localDemTile(z, x, y)) {
    try {
      return await fetchDemTile(`/terrain-tiles/${z}/${x}/${y}.png`, abortController);
    } catch (err) {
      if (abortController.signal.aborted) throw err;
    }
  }
  return fetchGlobalDemTile(z, x, y, abortController);
});
const HOME = {
  center: [13.1048, 56.3826],
  zoom: 14.45,
  pitch: 64,
  bearing: 198,
};

const COLORS = {
  green: "#22c55e",
  blue: "#2563eb",
  red: "#dc2626",
  black: "#111827",
  climb: "#b45309",
};

const LAYER_DEFS = [
  { id: "green", label: "Grön", swatch: "green" },
  { id: "blue", label: "Blå", swatch: "blue" },
  { id: "red", label: "Röd", swatch: "red" },
  { id: "black", label: "Svart", swatch: "black" },
  { id: "climb", label: "Klätterled", swatch: "climb" },
  { id: "lifts", label: "Liftar", swatch: "lift" },
  { id: "service", label: "Parkering & Service", swatch: "service" },
  { id: "labels", label: "Topp-etiketter", swatch: "labels" },
  { id: "forest", label: "3D-skog (Laserdata)", swatch: "forest" },
];

const POV_VIDEOS = {
  "loas-grona": { id: "nGP_ZDl3Wls", start: 0 },
  "v-line": { id: "UUE3YeKuU04", start: 391 },
  spruffs: { id: "UUE3YeKuU04", start: 587 },
  maggan: { id: "UUE3YeKuU04", start: 776 },
  woodstock: { id: "UUE3YeKuU04", start: 1012 },
  tartan: { id: "UUE3YeKuU04", start: 1225 },
  pipeline: { id: "UUE3YeKuU04", start: 1419 },
  "oua-oua": { id: "UUE3YeKuU04", start: 1562 },
  old: { id: "HLC-cl0Y0Ds", start: 0 },
  "dh-sparet": { id: "TbkIawDnD3o", start: 935 },
  "lilla-kycklingen": { id: "TbkIawDnD3o", start: 1059 },
  "tech-merchant": { id: "zEBKjP3jl6g", start: 958 },
};

const TOUR_SPEED_MPS = 34;

const WEATHER_FALLBACK = {
  temp: 8,
  wind: 18,
  dir: 240,
  code: 3,
  desc: "Växlande molnighet",
  icon: "⛅",
};

const state = {
  data: null,
  map: null,
  is3d: true,
  exaggeration: 1.2,
  evening: false,
  windOn: false,
  layers: Object.fromEntries(LAYER_DEFS.map((l) => [l.id, true])),
  selectedId: null,
  hoverId: null,
  filter: "all",
  query: "",
  markers: { trails: [], labels: [], pois: [], chairs: [] },
  tour: null,
  povTrailId: null,
  orbit: null,
  forestLoaded: false,
  forestLoading: false,
  trailOverlayOn: false,
  trailOverlay: null,
  wind: { particles: [], raf: 0, dir: 240, speed: 18 },
};

const $ = (id) => document.getElementById(id);

function weatherInfo(code) {
  if (code === 0) return { desc: "Klart", icon: "☀️" };
  if (code <= 2) return { desc: "Lätt molnighet", icon: "🌤️" };
  if (code === 3) return { desc: "Mulet", icon: "☁️" };
  if (code <= 48) return { desc: "Dimma", icon: "🌫️" };
  if (code <= 67) return { desc: "Regn", icon: "🌧️" };
  if (code <= 77) return { desc: "Snö", icon: "🌨️" };
  if (code <= 82) return { desc: "Skurar", icon: "🌦️" };
  return { desc: "Åska", icon: "⛈️" };
}

function formatKm(n) {
  return `${n.toFixed(2).replace(".", ",")} km`;
}

function trailById(id) {
  return state.data?.trails?.find((t) => t.id === id);
}

function lineFeature(id, coords, props) {
  return {
    type: "Feature",
    id,
    properties: { id, ...props },
    geometry: { type: "LineString", coordinates: coords.map((c) => [c[0], c[1]]) },
  };
}

function haversine(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearing(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(b[0] - a[0])) * Math.cos(toRad(b[1]));
  const x =
    Math.cos(toRad(a[1])) * Math.sin(toRad(b[1])) -
    Math.sin(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.cos(toRad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function lerpAngle(from, to, alpha) {
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * alpha + 360) % 360;
}

function pointAlongDistance(coords, cum, dist) {
  const total = cum[cum.length - 1] || 1;
  const target = Math.max(0, Math.min(total, dist));
  let i = 1;
  while (i < cum.length && cum[i] < target) i++;
  const a = coords[i - 1];
  const b = coords[Math.min(i, coords.length - 1)];
  const span = cum[i] - cum[i - 1] || 1;
  const u = (target - cum[i - 1]) / span;
  return [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    (a[2] ?? 0) + ((b[2] ?? 0) - (a[2] ?? 0)) * u,
  ];
}

function buildTourPath(coords) {
  const cleaned = [];
  coords.forEach((coord) => {
    if (!cleaned.length || haversine(cleaned[cleaned.length - 1], coord) > 0.8) {
      cleaned.push([coord[0], coord[1], coord[2] ?? 0]);
    }
  });
  const smoothed = cleaned.map((_, i) => {
    if (i === 0 || i === cleaned.length - 1) return cleaned[i];
    let lon = 0;
    let lat = 0;
    let ele = 0;
    let n = 0;
    for (let k = i - 2; k <= i + 2; k++) {
      const p = cleaned[Math.max(0, Math.min(cleaned.length - 1, k))];
      lon += p[0];
      lat += p[1];
      ele += p[2];
      n += 1;
    }
    return [lon / n, lat / n, ele / n];
  });
  const cum = [0];
  for (let i = 1; i < smoothed.length; i++) cum.push(cum[i - 1] + haversine(smoothed[i - 1], smoothed[i]));
  const total = cum[cum.length - 1] || 1;
  const points = [];
  const dists = [];
  for (let d = 0; d < total; d += 5) {
    points.push(pointAlongDistance(smoothed, cum, d));
    dists.push(d);
  }
  points.push(smoothed[smoothed.length - 1]);
  dists.push(total);
  return { points, dists, total };
}

function tourPoint(path, dist) {
  return pointAlongDistance(path.points, path.dists, dist);
}

function tourHeading(path, dist) {
  const lookAhead = Math.min(110, Math.max(60, path.total * 0.08));
  const from = tourPoint(path, dist);
  const toDist = Math.min(path.total, dist + lookAhead);
  const to = tourPoint(path, toDist);
  if (haversine(from, to) < 6) {
    const back = tourPoint(path, Math.max(0, dist - 40));
    return bearing(back, from);
  }
  return bearing(from, to);
}

function interpolateLine(coords, t) {
  if (coords.length === 1) return coords[0];
  const dists = [0];
  for (let i = 1; i < coords.length; i++) dists.push(dists[i - 1] + haversine(coords[i - 1], coords[i]));
  const target = Math.max(0, Math.min(1, t)) * dists[dists.length - 1];
  let i = 1;
  while (i < dists.length && dists[i] < target) i++;
  const a = coords[i - 1];
  const b = coords[Math.min(i, coords.length - 1)];
  const span = dists[i] - dists[i - 1] || 1;
  const u = (target - dists[i - 1]) / span;
  return [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    (a[2] ?? 0) + ((b[2] ?? 0) - (a[2] ?? 0)) * u,
  ];
}

function mapStyle() {
  return {
    version: 8,
    sources: {
      satellite: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        maxzoom: 18,
        attribution: "Esri, Maxar, Earthstar Geographics",
      },
      terrain: {
        type: "raster-dem",
        tiles: ["vallasen-dem://tiles/{z}/{x}/{y}"],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 16,
        attribution: `${LANTMATERIET_ATTRIBUTION} · Mapzen / Copernicus DEM`,
      },
      "terrain-shade": {
        type: "raster-dem",
        tiles: ["vallasen-dem://tiles/{z}/{x}/{y}"],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 16,
      },
    },
    layers: [
      {
        id: "background",
        type: "background",
        paint: { "background-color": "#1b3a24" },
      },
      {
        id: "satellite",
        type: "raster",
        source: "satellite",
        paint: { "raster-fade-duration": 0 },
      },
      {
        id: "hillshade",
        type: "hillshade",
        source: "terrain-shade",
        paint: {
          "hillshade-exaggeration": 0.28,
          "hillshade-shadow-color": "rgba(15, 23, 42, 0.34)",
          "hillshade-highlight-color": "rgba(255, 255, 255, 0.16)",
          "hillshade-accent-color": "rgba(27, 58, 36, 0.18)",
          "hillshade-illumination-anchor": "viewport",
        },
      },
    ],
    terrain: { source: "terrain", exaggeration: state.exaggeration },
    sky: {
      "sky-color": "#8ec8f5",
      "horizon-color": "#f8fafc",
      "fog-color": "#dbeafe",
      "sky-horizon-blend": 0.6,
      "horizon-fog-blend": 0.5,
      "fog-ground-blend": 0.4,
      "atmosphere-blend": 0.7,
    },
  };
}

function applyMood() {
  const map = state.map;
  document.body.classList.toggle("evening", state.evening);
  if (!map?.isStyleLoaded()) return;
  map.setPaintProperty("satellite", "raster-brightness-max", state.evening ? 0.48 : 1);
  map.setPaintProperty("satellite", "raster-saturation", state.evening ? -0.15 : 0.05);
  map.setPaintProperty("satellite", "raster-contrast", state.evening ? 0.12 : 0);
  map.setSky(
    state.evening
      ? {
          "sky-color": "#1e1b4b",
          "horizon-color": "#fb923c",
          "fog-color": "#312e81",
          "sky-horizon-blend": 0.7,
          "horizon-fog-blend": 0.6,
          "fog-ground-blend": 0.5,
          "atmosphere-blend": 0.85,
        }
      : {
          "sky-color": "#8ec8f5",
          "horizon-color": "#f8fafc",
          "fog-color": "#dbeafe",
          "sky-horizon-blend": 0.6,
          "horizon-fog-blend": 0.5,
          "fog-ground-blend": 0.4,
          "atmosphere-blend": 0.7,
        },
  );
}

function setTerrainEnabled(on) {
  const map = state.map;
  state.is3d = on;
  $("btn-2d3d").textContent = on ? "3D" : "2D";
  if (on) {
    map.setTerrain({ source: "terrain", exaggeration: state.exaggeration });
  } else {
    map.setTerrain(null);
  }
}

function visibleTrail(trail) {
  return state.layers[trail.difficulty];
}

function addSourcesAndLayers() {
  const map = state.map;
  const trails = state.data.trails;
  const lifts = state.data.lifts;

  map.addSource("trails", {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: trails.map((t) =>
        lineFeature(t.id, t.coordinates, {
          name: t.name,
          difficulty: t.difficulty,
          climb: t.climb,
        }),
      ),
    },
  });

  map.addSource("lifts", {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: lifts.map((l) => lineFeature(l.id, l.coordinates, { name: l.name })),
    },
  });

  map.addLayer({
    id: "trails-hit",
    type: "line",
    source: "trails",
    paint: { "line-color": "#000", "line-width": 18, "line-opacity": 0 },
  });

  scheduleForestLoad();

  map.addLayer({
    id: "lifts-casing",
    type: "line",
    source: "lifts",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ecfdf5", "line-width": 7.2, "line-opacity": 0.95 },
  });

  map.addLayer({
    id: "lifts-line",
    type: "line",
    source: "lifts",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#34d399", "line-width": 3.8 },
  });

  map.addLayer({
    id: "trails-casing",
    type: "line",
    source: "trails",
    filter: ["!=", ["get", "difficulty"], "climb"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": [
        "case",
        ["==", ["get", "difficulty"], "black"],
        "#ffffff",
        "#0f172a",
      ],
      "line-width": ["case", ["==", ["get", "difficulty"], "black"], 7.4, 6.6],
      "line-opacity": 0.92,
    },
  });

  map.addLayer({
    id: "trails-line",
    type: "line",
    source: "trails",
    filter: ["!=", ["get", "difficulty"], "climb"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": [
        "match",
        ["get", "difficulty"],
        "green",
        COLORS.green,
        "blue",
        COLORS.blue,
        "red",
        COLORS.red,
        "black",
        COLORS.black,
        COLORS.red,
      ],
      "line-width": 4.6,
    },
  });

  map.addLayer({
    id: "climb-casing",
    type: "line",
    source: "trails",
    filter: ["==", ["get", "difficulty"], "climb"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#fff7ed", "line-width": 6.4, "line-opacity": 0.9 },
  });

  map.addLayer({
    id: "climb-line",
    type: "line",
    source: "trails",
    filter: ["==", ["get", "difficulty"], "climb"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": COLORS.climb,
      "line-width": 4.1,
      "line-dasharray": [1.4, 1.2],
    },
  });

  map.addLayer({
    id: "trails-highlight",
    type: "line",
    source: "trails",
    filter: ["==", ["get", "id"], ""],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 9.2, "line-opacity": 0.62 },
  });
}

function setHighlight(id) {
  const map = state.map;
  if (!map.getLayer("trails-highlight")) return;
  map.setFilter("trails-highlight", ["==", ["get", "id"], id || ""]);
  const dim = id ? 0.28 : 1;
  ["trails-line", "trails-casing", "climb-line", "climb-casing"].forEach((layer) => {
    if (map.getLayer(layer)) map.setPaintProperty(layer, "line-opacity", dim);
  });
  if (id) {
    map.setPaintProperty("trails-line", "line-opacity", [
      "case",
      ["==", ["get", "id"], id],
      1,
      0.28,
    ]);
    map.setPaintProperty("climb-line", "line-opacity", [
      "case",
      ["==", ["get", "id"], id],
      1,
      0.28,
    ]);
    if (map.getLayer("climb-casing")) {
      map.setPaintProperty("climb-casing", "line-opacity", [
        "case",
        ["==", ["get", "id"], id],
        0.9,
        0.28,
      ]);
    }
  }
  state.markers.trails.forEach((m) => {
    m.el.classList.toggle("active", m.id === id);
    m.el.style.opacity = !id || m.id === id ? "1" : "0.45";
  });
  state.map?.triggerRepaint();
}

function ensureTrailOverlay() {
  const map = state.map;
  if (!map) return null;
  if (state.trailOverlay?.canvas?.isConnected) return state.trailOverlay;
  const canvas = document.createElement("canvas");
  canvas.id = "trail-overlay";
  canvas.setAttribute("aria-hidden", "true");
  map.getContainer().appendChild(canvas);
  state.trailOverlay = { canvas, ctx: canvas.getContext("2d") };
  resizeTrailOverlay();
  return state.trailOverlay;
}

function resizeTrailOverlay() {
  const overlay = state.trailOverlay;
  const map = state.map;
  if (!overlay || !map) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = map.getContainer().clientWidth;
  const height = map.getContainer().clientHeight;
  overlay.canvas.width = Math.max(1, Math.round(width * dpr));
  overlay.canvas.height = Math.max(1, Math.round(height * dpr));
  overlay.canvas.style.width = `${width}px`;
  overlay.canvas.style.height = `${height}px`;
  overlay.dpr = dpr;
}

function projectLine(coords) {
  const map = state.map;
  const points = [];
  for (let i = 0; i < coords.length; i++) {
    const point = map.project([coords[i][0], coords[i][1]]);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    points.push(point);
  }
  return points;
}

function strokeProjected(ctx, points, color, width, opacity, dash) {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.strokeStyle = color;
  ctx.globalAlpha = opacity;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.setLineDash(dash || []);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

function trailOverlayOpacity(id) {
  const active = state.hoverId || state.selectedId;
  if (!active) return 1;
  return id === active ? 1 : 0.28;
}

function drawTrailOverlay() {
  const overlay = ensureTrailOverlay();
  const map = state.map;
  if (!overlay || !map || !state.data) return;
  const ctx = overlay.ctx;
  const dpr = overlay.dpr || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, overlay.canvas.width, overlay.canvas.height);
  if (!forestCanopyVisible()) return;

  if (state.layers.lifts) {
    state.data.lifts.forEach((lift) => {
      const points = projectLine(lift.coordinates);
      strokeProjected(ctx, points, "#ecfdf5", 7.2, 0.95);
      strokeProjected(ctx, points, "#34d399", 3.8, 1);
    });
  }

  const highlightId = state.hoverId || state.selectedId;
  state.data.trails.forEach((trail) => {
    if (!visibleTrail(trail) && !(trail.climb && state.layers.climb)) return;
    if (trail.climb && !state.layers.climb) return;
    const points = projectLine(trail.coordinates);
    const opacity = trailOverlayOpacity(trail.id);
    if (trail.climb) {
      strokeProjected(ctx, points, "#fff7ed", 6.4, 0.9 * opacity);
      strokeProjected(ctx, points, COLORS.climb, 4.1, opacity, [6, 5]);
    } else {
      const casing = trail.difficulty === "black" ? "#ffffff" : "#0f172a";
      const casingWidth = trail.difficulty === "black" ? 7.4 : 6.6;
      strokeProjected(ctx, points, casing, casingWidth, 0.92 * opacity);
      strokeProjected(ctx, points, COLORS[trail.difficulty] || COLORS.red, 4.6, opacity);
    }
    if (highlightId && trail.id === highlightId) {
      strokeProjected(ctx, points, "#ffffff", 9.2, 0.62);
    }
  });
}

function distToSegment(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / len2));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function nearestTrailId(point, maxPx = 16) {
  if (!state.map || !state.data) return null;
  let bestId = null;
  let best = maxPx;
  state.data.trails.forEach((trail) => {
    if (trail.climb ? !state.layers.climb : !visibleTrail(trail)) return;
    const projected = projectLine(trail.coordinates);
    for (let i = 1; i < projected.length; i++) {
      const dist = distToSegment(point, projected[i - 1], projected[i]);
      if (dist < best) {
        best = dist;
        bestId = trail.id;
      }
    }
  });
  return bestId;
}

function forestCanopyVisible() {
  const map = state.map;
  if (!map || !state.layers.forest || !state.forestLoaded) return false;
  if (!map.getLayer("forest-3d")) return false;
  if (map.getLayoutProperty("forest-3d", "visibility") === "none") return false;
  return map.getZoom() >= 12.5;
}

function drapedTrailVisibility(on) {
  return on && !forestCanopyVisible() ? "visible" : "none";
}

function applyLayerVisibility() {
  const map = state.map;
  const diffs = ["green", "blue", "red", "black"];
  const shown = diffs.filter((d) => state.layers[d]);
  const trailFilter = shown.length
    ? ["in", ["get", "difficulty"], ["literal", shown]]
    : ["==", ["get", "id"], "__none__"];
  map.setFilter("trails-line", trailFilter);
  map.setFilter("trails-casing", trailFilter);
  map.setFilter("trails-hit", [
    "any",
    trailFilter,
    state.layers.climb ? ["==", ["get", "difficulty"], "climb"] : ["==", ["get", "id"], "__none__"],
  ]);
  if (map.getLayer("forest-3d")) {
    map.setLayoutProperty("forest-3d", "visibility", state.layers.forest ? "visible" : "none");
  }
  const overlayOn = forestCanopyVisible();
  state.trailOverlayOn = overlayOn;
  ["trails-line", "trails-casing", "trails-highlight"].forEach((id) => {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", overlayOn ? "none" : "visible");
  });
  ["climb-line", "climb-casing"].forEach((id) => {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", drapedTrailVisibility(state.layers.climb));
  });
  ["lifts-line", "lifts-casing"].forEach((id) =>
    map.setLayoutProperty(id, "visibility", drapedTrailVisibility(state.layers.lifts)),
  );
  state.markers.trails.forEach((m) => {
    const trail = trailById(m.id);
    m.marker.getElement().style.display = visibleTrail(trail) ? "" : "none";
  });
  state.markers.labels.forEach((m) => {
    m.marker.getElement().style.display = state.layers.labels ? "" : "none";
  });
  state.markers.pois.forEach((m) => {
    m.marker.getElement().style.display = state.layers.service ? "" : "none";
  });
  state.markers.chairs.forEach((m) => {
    m.marker.getElement().style.display = state.layers.lifts ? "" : "none";
  });
  map.triggerRepaint();
}

function scheduleForestLoad() {
  const map = state.map;
  if (!map || state.forestLoaded || state.forestLoading) return;
  const start = () => {
    if (!state.map || state.forestLoaded || state.forestLoading) return;
    if (state.map.getZoom() < 12.4) {
      state.map.once("zoomend", scheduleForestLoad);
      return;
    }
    loadForest();
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(start, { timeout: 900 });
  } else {
    window.setTimeout(start, 180);
  }
}

async function loadForest() {
  const map = state.map;
  if (!map || state.forestLoaded || state.forestLoading) return;
  state.forestLoading = true;
  try {
    const res = await fetch("/data/vallasen-forest-chm.geojson");
    if (!res.ok) throw new Error("forest");
    const data = await res.json();
    if (!state.map) return;
    if (state.map.getSource("forest")) {
      state.forestLoaded = true;
      return;
    }
    state.map.addSource("forest", {
      type: "geojson",
      data,
      attribution: LANTMATERIET_ATTRIBUTION,
    });
    state.map.addLayer(
      {
        id: "forest-3d",
        type: "fill-extrusion",
        source: "forest",
        minzoom: 12.5,
        layout: { visibility: state.layers.forest ? "visible" : "none" },
        paint: {
          "fill-extrusion-height": ["get", "h"],
          "fill-extrusion-base": 0,
          "fill-extrusion-color": [
            "interpolate",
            ["linear"],
            ["get", "h"],
            4,
            "#4a7c44",
            12,
            "#356634",
            20,
            "#254f29",
            30,
            "#1b3d20",
          ],
          "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 12.5, 0, 13.15, 0.78],
          "fill-extrusion-vertical-gradient": true,
        },
      },
      state.map.getLayer("trails-hit") ? "trails-hit" : undefined,
    );
    state.forestLoaded = true;
    applyLayerVisibility();
  } catch (err) {
    console.warn("3D-skog kunde inte laddas", err);
  } finally {
    state.forestLoading = false;
  }
}

function makeMarker(el, lngLat, anchor = "center") {
  return new Marker({ element: el, anchor, opacityWhenCovered: 0.15 }).setLngLat(lngLat).addTo(state.map);
}

function addMarkers() {
  state.data.trails.forEach((trail) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `trail-badge ${trail.difficulty}`;
    el.style.background = COLORS[trail.difficulty];
    el.textContent = trail.name;
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      selectTrail(trail.id, true);
    });
    el.addEventListener("mouseenter", () => {
      state.hoverId = trail.id;
      setHighlight(trail.id);
    });
    el.addEventListener("mouseleave", () => {
      state.hoverId = null;
      setHighlight(state.selectedId);
    });
    const badgeAt = trail.coordinates[Math.max(0, Math.floor(trail.coordinates.length * 0.28))];
    const marker = makeMarker(el, [badgeAt[0], badgeAt[1]]);
    state.markers.trails.push({ id: trail.id, marker, el });
  });

  state.data.labels.forEach((label) => {
    const el = document.createElement("div");
    el.className = `peak-label ${label.kind}`;
    el.textContent = label.kind === "peak" ? `▲ ${label.text}` : label.text;
    const marker = makeMarker(el, label.coord, "bottom");
    state.markers.labels.push({ marker, el });
  });

  const icons = { lift: "🚡", parking: "P", workshop: "🔧", cafe: "☕", wash: "🚿" };
  state.data.facilities.forEach((poi) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "poi-pin";
    el.title = poi.name;
    el.textContent = icons[poi.icon] || "•";
    el.addEventListener("click", () => {
      stopOrbit();
      state.map.flyTo({ center: poi.coord, zoom: 16.2, pitch: state.is3d ? 58 : 0, duration: 1400 });
    });
    const marker = makeMarker(el, poi.coord);
    state.markers.pois.push({ marker, el });
  });

  state.data.lifts.forEach((lift) => {
    const count = lift.id === "malmo" ? 4 : 6;
    for (let i = 0; i < count; i++) {
      const el = document.createElement("div");
      el.className = "lift-chair";
      const marker = makeMarker(el, lift.coordinates[0]);
      state.markers.chairs.push({ marker, el, lift, offset: i / count });
    }
  });
}

function animateChairs(now) {
  if (state.layers.lifts) {
    state.markers.chairs.forEach((chair) => {
      const t = (chair.offset + now / 28000) % 1;
      const p = interpolateLine(chair.lift.coordinates, t);
      chair.marker.setLngLat([p[0], p[1]]);
    });
  }
  requestAnimationFrame(animateChairs);
}

function flyHome() {
  const home = state.data?.park?.home || HOME;
  state.map.flyTo({
    center: home.center,
    zoom: home.zoom,
    pitch: state.is3d ? home.pitch : 0,
    bearing: state.is3d ? home.bearing : 0,
    duration: 1600,
  });
}

function drawElevation(trail) {
  const svg = $("elev-chart");
  const coords = trail.coordinates;
  const eles = coords.map((c) => c[2]);
  const min = Math.min(...eles);
  const max = Math.max(...eles);
  const w = 320;
  const h = 92;
  const pad = 10;
  const pts = eles.map((ele, i) => {
    const x = pad + (i / (eles.length - 1)) * (w - pad * 2);
    const y = h - pad - ((ele - min) / Math.max(1, max - min)) * (h - pad * 2);
    return [x, y];
  });
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${h - pad} L${pts[0][0].toFixed(1)},${h - pad} Z`;
  const color = COLORS[trail.difficulty];
  svg.innerHTML = `
    <path d="${area}" fill="${color}" opacity="0.18"></path>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="2.4"></path>
    <text x="10" y="14" fill="#64748b" font-size="10">${Math.round(max)} m</text>
    <text x="10" y="86" fill="#64748b" font-size="10">${Math.round(min)} m</text>
  `;
}

function openTrailCard(trail) {
  $("trail-card").hidden = false;
  document.body.classList.add("trail-open");
  $("trail-badge").textContent = trail.difficultyLabel;
  $("trail-badge").className = `diff-pill diff-${trail.difficulty}`;
  $("trail-name").textContent = trail.name;
  $("trail-desc").textContent = trail.description;
  $("trail-length").textContent = formatKm(trail.lengthKm);
  $("trail-drop").textContent = trail.climb ? `${trail.dropM} m upp` : `${trail.dropM} m`;
  $("trail-ele").textContent = `${trail.startEle}–${trail.endEle} m`;
  $("start-tour-btn").hidden = trail.climb;
  $("pov-btn").hidden = !POV_VIDEOS[trail.id];
  drawElevation(trail);
}

function flyToTrail(trail) {
  const mid = trail.coordinates[Math.floor(trail.coordinates.length * 0.45)];
  const span = Math.max(trail.bounds[2] - trail.bounds[0], trail.bounds[3] - trail.bounds[1]);
  const zoom = span > 0.012 ? 14.85 : span > 0.007 ? 15.25 : 15.7;
  state.map.flyTo({
    center: [mid[0], mid[1]],
    zoom,
    pitch: state.is3d ? 66 : 0,
    bearing: state.is3d ? 198 : 0,
    duration: 1600,
  });
}

function selectTrail(id, fly) {
  const trail = trailById(id);
  if (!trail) return;
  stopOrbit();
  state.selectedId = id;
  setHighlight(id);
  openTrailCard(trail);
  closePanels();
  if (fly) {
    if (!state.is3d) setTerrainEnabled(true);
    flyToTrail(trail);
  }
}

function closeTrailCard() {
  $("trail-card").hidden = true;
  document.body.classList.remove("trail-open");
  state.selectedId = null;
  setHighlight(null);
}

function renderTrailList() {
  if (!state.data) return;
  const list = $("trail-list");
  const q = state.query.trim().toLowerCase();
  const trails = state.data.trails.filter((t) => {
    const diffOk = state.filter === "all" || t.difficulty === state.filter;
    const textOk = !q || t.name.toLowerCase().includes(q) || t.difficultyLabel.toLowerCase().includes(q);
    return diffOk && textOk;
  });
  list.innerHTML = "";
  trails.forEach((trail) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "trail-item";
    btn.innerHTML = `<span class="diff-dot diff-${trail.difficulty}"></span><span><strong>${trail.name}</strong><br><small>${trail.difficultyLabel} · ${formatKm(trail.lengthKm)}</small></span><span>${trail.dropM} m</span>`;
    btn.addEventListener("click", () => selectTrail(trail.id, true));
    list.appendChild(btn);
  });
}

function renderTours() {
  const list = $("tour-list");
  list.innerHTML = "";
  state.data.trails
    .filter((trail) => !trail.climb)
    .forEach((trail) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tour-item";
      const pov = POV_VIDEOS[trail.id] ? " · POV-video" : "";
      btn.innerHTML = `<span class="diff-dot diff-${trail.difficulty}"></span><span><strong>${trail.name}</strong><br><small>Följ spåret nerför berget${pov}</small></span><span>▶</span>`;
      btn.addEventListener("click", () => startTour(trail.id));
      list.appendChild(btn);
    });
}

function renderLayers() {
  const list = $("layer-list");
  list.innerHTML = "";
  LAYER_DEFS.forEach((layer) => {
    const row = document.createElement("label");
    row.className = "layer-row";
    row.innerHTML = `<span class="layer-label"><i class="layer-swatch ${layer.swatch}"></i>${layer.label}</span><span class="switch"><input type="checkbox" ${state.layers[layer.id] ? "checked" : ""} data-layer="${layer.id}" /><span></span></span>`;
    list.appendChild(row);
  });
  list.querySelectorAll("input").forEach((input) => {
    input.addEventListener("change", () => {
      state.layers[input.dataset.layer] = input.checked;
      if (input.dataset.layer === "forest" && input.checked) scheduleForestLoad();
      applyLayerVisibility();
    });
  });
}

function closePanels() {
  document.querySelectorAll(".side-panel").forEach((p) => {
    p.hidden = true;
  });
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
}

function openPanel(name) {
  const panel = $(`panel-${name}`);
  const already = panel && !panel.hidden;
  closePanels();
  if (!already && panel) {
    panel.hidden = false;
    document.querySelector(`.nav-btn[data-panel="${name}"]`)?.classList.add("active");
  }
}

function youtubeWatchUrl(video) {
  return `https://www.youtube.com/watch?v=${video.id}&t=${video.start}s`;
}

function youtubeEmbedUrl(video) {
  return `https://www.youtube.com/embed/${video.id}?start=${video.start}&rel=0&playsinline=1`;
}

function openPov(trailId) {
  const trail = trailById(trailId);
  const video = POV_VIDEOS[trailId];
  if (!trail || !video) return;
  state.povTrailId = trailId;
  $("pov-panel").hidden = false;
  $("pov-title").textContent = `${trail.name} · POV`;
  $("pov-sub").textContent = "Riktig åktur från YouTube";
  $("pov-youtube").href = youtubeWatchUrl(video);
  const wrap = $("pov-frame-wrap");
  wrap.innerHTML = "";
  const iframe = document.createElement("iframe");
  iframe.src = youtubeEmbedUrl(video);
  iframe.title = `POV-video: ${trail.name}`;
  iframe.allow = "accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen";
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = "strict-origin-when-cross-origin";
  iframe.style.opacity = "0";
  iframe.addEventListener("load", () => {
    iframe.style.opacity = "1";
  });
  wrap.style.backgroundImage = `url("https://i.ytimg.com/vi/${video.id}/hqdefault.jpg")`;
  wrap.appendChild(iframe);
}

function closePov() {
  state.povTrailId = null;
  $("pov-panel").hidden = true;
  $("pov-panel").classList.remove("expanded");
  $("pov-expand").textContent = "Expandera";
  $("pov-frame-wrap").innerHTML = "";
  $("pov-frame-wrap").style.backgroundImage = "";
}

function collapseAttribution() {
  const attrib = document.querySelector(".maplibregl-ctrl-attrib");
  if (!attrib) return;
  attrib.classList.remove("maplibregl-compact-show");
  attrib.removeAttribute("open");
}

function setMapLocked(locked) {
  const map = state.map;
  if (!map) return;
  ["dragPan", "scrollZoom", "boxZoom", "dragRotate", "keyboard", "doubleClickZoom", "touchZoomRotate"].forEach((name) => {
    if (locked) map[name].disable();
    else map[name].enable();
  });
}

function updateRotateButton() {
  const btn = $("rotate-view-btn");
  const active = !!state.orbit;
  btn.classList.toggle("active", active);
  btn.setAttribute("aria-pressed", active ? "true" : "false");
  $("rotate-view-label").textContent = active ? "Stoppa rotation" : "Rotera vy";
  btn.setAttribute("aria-label", active ? "Stoppa rotation" : "Rotera vy");
}

function stopOrbit() {
  if (state.orbit?.raf) cancelAnimationFrame(state.orbit.raf);
  state.orbit = null;
  updateRotateButton();
}

function tickOrbit(now) {
  if (!state.orbit || !state.map) return;
  const elapsed = Math.max(0, (now - state.orbit.started) / 1000);
  const bearing = (state.orbit.startBearing + elapsed * 14 + 360) % 360;
  const pitchEase = Math.min(1, elapsed / 0.7);
  const pitch = state.orbit.startPitch + (58 - state.orbit.startPitch) * pitchEase;
  state.orbit.last = now;
  state.map.jumpTo({ bearing, pitch });
  state.orbit.raf = requestAnimationFrame(tickOrbit);
}

function toggleOrbit() {
  if (!state.map || state.tour) return;
  if (state.orbit) {
    stopOrbit();
    return;
  }
  if (!state.is3d) setTerrainEnabled(true);
  const now = performance.now();
  state.orbit = {
    started: now,
    last: now,
    startBearing: state.map.getBearing(),
    startPitch: state.map.getPitch(),
    raf: 0,
  };
  updateRotateButton();
  state.orbit.raf = requestAnimationFrame(tickOrbit);
}

function formatTourDistance(meters) {
  if (meters >= 1000) return `${(meters / 1000).toFixed(2).replace(".", ",")} km`;
  return `${Math.round(meters)} m`;
}

function tourZoom() {
  return window.innerWidth < 820 ? 14.72 : 14.95;
}

function tourCameraOptions(tour) {
  const rider = tourPoint(tour.path, tour.dist);
  const ahead = tourPoint(tour.path, Math.min(tour.path.total, tour.dist + 42));
  const terrain = state.map.queryTerrainElevation([ahead[0], ahead[1]]);
  const options = {
    center: [ahead[0], ahead[1]],
    zoom: tourZoom(),
    pitch: 58,
    bearing: tour.bearing,
  };
  if (terrain != null && terrain > 1) options.elevation = terrain;
  return { rider, ahead, options };
}

function renderTourFrame() {
  const tour = state.tour;
  if (!tour || !state.map) return;
  const { rider, options } = tourCameraOptions(tour);
  tour.bearing = lerpAngle(tour.bearing, tourHeading(tour.path, tour.dist), 0.08);
  options.bearing = tour.bearing;
  tour.rider.setLngLat([rider[0], rider[1]]);
  if (!tour.intro) state.map.jumpTo(options);
  const progress = tour.dist / tour.path.total;
  $("tour-progress").value = String(Math.round(progress * 1000));
  $("tour-sub").textContent = `${formatTourDistance(tour.dist)} · ${Math.round(rider[2])} m · ${Math.round(progress * 100)} %`;
}

function startTour(id) {
  const trail = trailById(id);
  if (!trail) return;
  stopOrbit();
  stopTour(false);
  closePanels();
  closeTrailCard();
  closePov();
  if (!state.is3d) setTerrainEnabled(true);
  setMapLocked(true);
  document.body.classList.add("touring");
  $("tour-bar").hidden = false;
  $("tour-title").textContent = trail.name;
  $("tour-pause").textContent = "Paus";
  $("tour-pov").hidden = !POV_VIDEOS[trail.id];
  document.querySelectorAll(".tour-speeds button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.speed === "1");
  });
  const path = buildTourPath(trail.coordinates);
  const start = tourPoint(path, 0);
  const riderEl = document.createElement("div");
  riderEl.className = "tour-rider";
  const rider = new Marker({ element: riderEl, anchor: "center" }).setLngLat([start[0], start[1]]).addTo(state.map);
  state.selectedId = trail.id;
  setHighlight(trail.id);
  state.tour = {
    trail,
    path,
    dist: 0,
    speed: 1,
    paused: false,
    lastNow: performance.now(),
    bearing: tourHeading(path, 0),
    rider,
    raf: 0,
    intro: true,
  };
  renderTourFrame();
  const tourRef = state.tour;
  const { options } = tourCameraOptions(tourRef);
  state.map.easeTo({ ...options, duration: 800, essential: true });
  const beginFollow = () => {
    if (state.tour !== tourRef || !state.tour.intro) return;
    state.tour.intro = false;
    state.tour.lastNow = performance.now();
    state.tour.raf = requestAnimationFrame(tickTour);
  };
  state.map.once("moveend", beginFollow);
  window.setTimeout(beginFollow, 1200);
}

function tickTour(now) {
  const tour = state.tour;
  if (!tour) return;
  const dt = Math.min(0.05, (now - tour.lastNow) / 1000);
  tour.lastNow = now;
  if (!tour.paused && !tour.intro) {
    tour.dist = Math.min(tour.path.total, tour.dist + TOUR_SPEED_MPS * tour.speed * dt);
  }
  renderTourFrame();
  if (tour.dist >= tour.path.total) {
    tour.paused = true;
    $("tour-pause").textContent = "Spela";
  }
  tour.raf = requestAnimationFrame(tickTour);
}

function stopTour(restore) {
  if (state.tour?.raf) cancelAnimationFrame(state.tour.raf);
  state.tour?.rider?.remove();
  state.tour = null;
  state.map?.stop();
  document.body.classList.remove("touring");
  $("tour-bar").hidden = true;
  setMapLocked(false);
  setHighlight(null);
  state.selectedId = null;
  if (restore) flyHome();
}

function startWind() {
  const canvas = $("wind-canvas");
  const ctx = canvas.getContext("2d");
  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  };
  resize();
  window.addEventListener("resize", resize);
  state.wind.particles = Array.from({ length: 70 }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height,
    l: 8 + Math.random() * 16,
  }));
  const step = () => {
    if (!state.windOn) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const rad = ((state.wind.dir + 180) * Math.PI) / 180;
    const spd = 0.6 + state.wind.speed / 30;
    ctx.strokeStyle = state.evening ? "rgba(255,255,255,0.28)" : "rgba(255,255,255,0.45)";
    ctx.lineWidth = 1.2;
    state.wind.particles.forEach((p) => {
      p.x += Math.cos(rad) * spd;
      p.y += Math.sin(rad) * spd;
      if (p.x < 0) p.x = canvas.width;
      if (p.x > canvas.width) p.x = 0;
      if (p.y < 0) p.y = canvas.height;
      if (p.y > canvas.height) p.y = 0;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - Math.cos(rad) * p.l, p.y - Math.sin(rad) * p.l);
      ctx.stroke();
    });
    state.wind.raf = requestAnimationFrame(step);
  };
  cancelAnimationFrame(state.wind.raf);
  step();
}

async function loadWeather() {
  try {
    const url =
      "https://api.open-meteo.com/v1/forecast?latitude=56.382&longitude=13.102&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m&timezone=Europe/Stockholm";
    const res = await fetch(url);
    if (!res.ok) throw new Error("weather");
    const json = await res.json();
    const cur = json.current;
    const info = weatherInfo(cur.weather_code);
    $("weather-temp").textContent = `${Math.round(cur.temperature_2m)}°`;
    $("weather-desc").textContent = `${info.desc} · ${Math.round(cur.wind_speed_10m)} km/h`;
    $("weather-icon").textContent = info.icon;
    state.wind.dir = cur.wind_direction_10m;
    state.wind.speed = cur.wind_speed_10m;
  } catch {
    $("weather-temp").textContent = `${WEATHER_FALLBACK.temp}°`;
    $("weather-desc").textContent = `${WEATHER_FALLBACK.desc} · ${WEATHER_FALLBACK.wind} km/h`;
    $("weather-icon").textContent = WEATHER_FALLBACK.icon;
  }
}

function bindUi() {
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => openPanel(btn.dataset.panel));
  });
  document.querySelectorAll("[data-close]").forEach((btn) => btn.addEventListener("click", closePanels));
  $("trail-card-close").addEventListener("click", closeTrailCard);
  $("trail-search").addEventListener("input", (e) => {
    state.query = e.target.value;
    renderTrailList();
  });
  $("difficulty-chips").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-diff]");
    if (!chip) return;
    state.filter = chip.dataset.diff;
    document.querySelectorAll("#difficulty-chips .chip").forEach((c) => c.classList.toggle("active", c === chip));
    renderTrailList();
  });
  $("start-tour-btn").addEventListener("click", () => {
    if (state.selectedId) startTour(state.selectedId);
  });
  $("pov-btn").addEventListener("click", () => {
    if (state.selectedId) openPov(state.selectedId);
  });
  $("pov-close").addEventListener("click", closePov);
  $("pov-expand").addEventListener("click", () => {
    const expanded = $("pov-panel").classList.toggle("expanded");
    $("pov-expand").textContent = expanded ? "Förminska" : "Expandera";
  });
  $("rotate-view-btn").addEventListener("click", toggleOrbit);
  $("btn-recenter").addEventListener("click", () => {
    stopOrbit();
    if (state.map) flyHome();
  });
  $("btn-2d3d").addEventListener("click", () => {
    if (!state.map) return;
    stopOrbit();
    const next = !state.is3d;
    setTerrainEnabled(next);
    state.map.easeTo({ pitch: next ? 62 : 0, bearing: next ? state.map.getBearing() : 0, duration: 800 });
  });
  $("btn-compass").addEventListener("click", () => {
    stopOrbit();
    state.map?.easeTo({ bearing: 0, duration: 600 });
  });
  $("btn-zoom-in").addEventListener("click", () => {
    stopOrbit();
    state.map?.zoomIn();
  });
  $("btn-zoom-out").addEventListener("click", () => {
    stopOrbit();
    state.map?.zoomOut();
  });
  $("mood-day").addEventListener("click", () => {
    state.evening = false;
    $("mood-day").classList.add("active");
    $("mood-evening").classList.remove("active");
    applyMood();
  });
  $("mood-evening").addEventListener("click", () => {
    state.evening = true;
    $("mood-evening").classList.add("active");
    $("mood-day").classList.remove("active");
    applyMood();
  });
  $("exag-slider").addEventListener("input", (e) => {
    state.exaggeration = Number(e.target.value);
    $("exag-value").textContent = `${state.exaggeration.toFixed(1).replace(".", ",")}×`;
    if (state.is3d && state.map) state.map.setTerrain({ source: "terrain", exaggeration: state.exaggeration });
  });
  $("wind-toggle").addEventListener("change", (e) => {
    state.windOn = e.target.checked;
    $("wind-canvas").classList.toggle("on", state.windOn);
    if (state.windOn) startWind();
  });
  $("tour-pause").addEventListener("click", () => {
    if (!state.tour) return;
    if (state.tour.dist >= state.tour.path.total) state.tour.dist = 0;
    state.tour.paused = !state.tour.paused;
    state.tour.lastNow = performance.now();
    $("tour-pause").textContent = state.tour.paused ? "Spela" : "Paus";
  });
  $("tour-exit").addEventListener("click", () => stopTour(true));
  $("tour-pov").addEventListener("click", () => {
    if (!state.tour) return;
    if (state.povTrailId === state.tour.trail.id && !$("pov-panel").hidden) closePov();
    else openPov(state.tour.trail.id);
  });
  $("tour-progress").addEventListener("input", (e) => {
    if (!state.tour) return;
    if (state.tour.intro) {
      state.map.stop();
      state.tour.intro = false;
      state.tour.raf = requestAnimationFrame(tickTour);
    }
    state.tour.dist = (Number(e.target.value) / 1000) * state.tour.path.total;
    state.tour.paused = true;
    state.tour.lastNow = performance.now();
    $("tour-pause").textContent = "Spela";
    renderTourFrame();
  });
  document.querySelector(".tour-speeds").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-speed]");
    if (!btn || !state.tour) return;
    state.tour.speed = Number(btn.dataset.speed);
    document.querySelectorAll(".tour-speeds button").forEach((el) => el.classList.toggle("active", el === btn));
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.tour) stopTour(true);
      else {
        closePanels();
        closeTrailCard();
        closePov();
      }
    }
  });
}

function hasWebGL2() {
  try {
    const canvas = document.createElement("canvas");
    return !!canvas.getContext("webgl2");
  } catch {
    return false;
  }
}

function setLoaderMessage(text) {
  const span = $("loader")?.querySelector("span");
  if (span) span.textContent = text;
}

let loaderRemoveTimer = 0;

function dismissLoader() {
  const loader = $("loader");
  if (!loader || loader.classList.contains("error")) return;
  loader.classList.add("hidden");
  window.clearTimeout(loaderRemoveTimer);
  loaderRemoveTimer = window.setTimeout(() => loader.remove(), 280);
}

function failLoader(text) {
  window.clearTimeout(loaderRemoveTimer);
  let loader = $("loader");
  if (!loader) {
    loader = document.createElement("div");
    loader.id = "loader";
    loader.className = "loader";
    loader.innerHTML =
      '<div class="loader-card"><strong>Vallåsen Bike Park</strong><span></span></div>';
    $("app")?.appendChild(loader);
  }
  loader.classList.remove("hidden");
  loader.classList.add("error");
  loader.style.pointerEvents = "auto";
  setLoaderMessage(text);
}

async function init() {
  bindUi();
  loadWeather();

  if (!hasWebGL2()) {
    failLoader("Den här webbläsaren saknar WebGL2, så 3D-kartan kan inte visas.");
    return;
  }

  const dataPromise = fetch("/data/park.json").then((res) => {
    if (!res.ok) throw new Error("park.json");
    return res.json();
  });

  await loadTerrainMeta();

  const map = new Map({
    container: "map",
    style: mapStyle(),
    center: HOME.center,
    zoom: HOME.zoom,
    pitch: HOME.pitch,
    bearing: HOME.bearing,
    maxPitch: 80,
    pixelRatio: Math.min(window.devicePixelRatio || 1, window.innerWidth < 820 ? 1.5 : 2),
    attributionControl: { compact: true },
    fadeDuration: 0,
  });
  state.map = map;

  const loaderTimeout = window.setTimeout(() => {
    if (!$("loader")) return;
    if (document.querySelector("canvas.maplibregl-canvas")) dismissLoader();
    else failLoader("Kartan kunde inte laddas. Ladda om sidan.");
  }, 4500);

  const syncCompass = () => {
    $("compass-needle").style.transform = `rotate(${-map.getBearing()}deg)`;
  };
  map.on("rotate", syncCompass);
  syncCompass();

  map.on("error", (event) => {
    console.warn("Kartfel", event?.error || event);
  });

  map.on("style.load", () => {
    dismissLoader();
    collapseAttribution();
  });

  map.on("load", async () => {
    try {
      state.data = await dataPromise;
      if (state.data.park?.home) Object.assign(HOME, state.data.park.home);
      renderTrailList();
      renderTours();
      renderLayers();
      addSourcesAndLayers();
      addMarkers();
      ensureTrailOverlay();
      applyLayerVisibility();
      applyMood();
      collapseAttribution();
      dismissLoader();
    } catch (err) {
      console.error(err);
      failLoader("Spårdata kunde inte laddas.");
    } finally {
      window.clearTimeout(loaderTimeout);
    }
  });

  map.on("dragstart", () => stopOrbit());
  map.getCanvas().addEventListener("pointerdown", () => stopOrbit());
  map.getCanvas().addEventListener("wheel", () => stopOrbit(), { passive: true });
  map.on("rotatestart", (e) => {
    if (e.originalEvent) stopOrbit();
  });
  map.on("pitchstart", (e) => {
    if (e.originalEvent) stopOrbit();
  });
  map.on("zoomstart", (e) => {
    if (e.originalEvent) stopOrbit();
  });
  map.on("zoom", () => {
    if (forestCanopyVisible() !== state.trailOverlayOn) applyLayerVisibility();
  });
  map.on("resize", resizeTrailOverlay);
  map.on("render", drawTrailOverlay);

  map.on("mousemove", "trails-hit", (e) => {
    if (state.tour) return;
    map.getCanvas().style.cursor = "pointer";
    const id = e.features?.[0]?.properties?.id;
    if (id && id !== state.hoverId) {
      state.hoverId = id;
      setHighlight(id);
    }
  });
  map.on("mouseleave", "trails-hit", () => {
    if (state.tour || forestCanopyVisible()) return;
    map.getCanvas().style.cursor = "";
    state.hoverId = null;
    setHighlight(state.selectedId);
  });
  map.on("mousemove", (e) => {
    if (state.tour || !forestCanopyVisible()) return;
    const id = nearestTrailId(e.point);
    map.getCanvas().style.cursor = id ? "pointer" : "";
    if (id !== state.hoverId) {
      state.hoverId = id;
      setHighlight(id || state.selectedId);
    }
  });
  map.on("click", "trails-hit", (e) => {
    if (state.tour) return;
    const id = e.features?.[0]?.properties?.id;
    if (id) selectTrail(id, true);
  });
  map.on("click", (e) => {
    if (state.tour || !forestCanopyVisible()) return;
    if (e.originalEvent?.target?.closest?.(".trail-card, .side-panel, .top-nav, .top-left, .trail-badge")) return;
    const id = nearestTrailId(e.point);
    if (id) selectTrail(id, true);
  });

  requestAnimationFrame(animateChairs);
}

init().catch((err) => {
  console.error(err);
  failLoader("Kartan kunde inte laddas. Ladda om sidan.");
});
