import { Map, Marker, setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "./style.css";

setWorkerUrl(new URL(workerUrl, window.location.href).href);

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
  { id: "slope", label: "Lutning / Steepness", swatch: "slope" },
];

const PRESETS = [
  { id: "hela-parken", label: "Hela parken", img: "/presets/hela-parken.jpg" },
  { id: "toppen", label: "Toppen 182 m", img: "/presets/toppen.jpg" },
  { id: "dalstationen", label: "Dalstationen", img: "/presets/dalstationen.jpg" },
  { id: "2d-oversikt", label: "2D-översikt", img: "/presets/2d-oversikt.jpg" },
  { id: "loas-grona", label: "Loas Gröna", img: "/presets/loas-grona.jpg" },
  { id: "v-line", label: "V-Line", img: "/presets/v-line.jpg" },
  { id: "dh-sparet", label: "DH-Spåret", img: "/presets/dh-sparet.jpg" },
  { id: "pipeline-maggan", label: "Pipeline & Maggan", img: "/presets/pipeline-maggan.jpg" },
];

const TOUR_IDS = ["loas-grona", "v-line", "dh-sparet", "maggan"];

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
  exaggeration: 2.8,
  evening: false,
  windOn: false,
  layers: Object.fromEntries(LAYER_DEFS.map((l) => [l.id, l.id !== "slope"])),
  selectedId: null,
  hoverId: null,
  filter: "all",
  query: "",
  markers: { trails: [], labels: [], pois: [], chairs: [] },
  tour: null,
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
        tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 15,
        attribution: "Mapzen / Copernicus DEM",
      },
    },
    layers: [
      {
        id: "satellite",
        type: "raster",
        source: "satellite",
        paint: { "raster-fade-duration": 0 },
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

  map.addLayer({
    id: "lifts-casing",
    type: "line",
    source: "lifts",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ecfdf5", "line-width": 6, "line-opacity": 0.9 },
  });

  map.addLayer({
    id: "lifts-line",
    type: "line",
    source: "lifts",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#10b981", "line-width": 3.4 },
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
      "line-width": ["case", ["==", ["get", "difficulty"], "black"], 6.2, 5.4],
      "line-opacity": 0.85,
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
      "line-width": 4.2,
    },
  });

  map.addLayer({
    id: "climb-line",
    type: "line",
    source: "trails",
    filter: ["==", ["get", "difficulty"], "climb"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": COLORS.climb,
      "line-width": 3.8,
      "line-dasharray": [1.4, 1.2],
    },
  });

  map.addLayer({
    id: "trails-highlight",
    type: "line",
    source: "trails",
    filter: ["==", ["get", "id"], ""],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 8, "line-opacity": 0.55 },
  });
}

function setHighlight(id) {
  const map = state.map;
  if (!map.getLayer("trails-highlight")) return;
  map.setFilter("trails-highlight", ["==", ["get", "id"], id || ""]);
  const dim = id ? 0.28 : 1;
  ["trails-line", "trails-casing", "climb-line"].forEach((layer) => {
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
  }
  state.markers.trails.forEach((m) => {
    m.el.classList.toggle("active", m.id === id);
    m.el.style.opacity = !id || m.id === id ? "1" : "0.45";
  });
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
  map.setLayoutProperty("climb-line", "visibility", state.layers.climb ? "visible" : "none");
  ["lifts-line", "lifts-casing"].forEach((id) =>
    map.setLayoutProperty(id, "visibility", state.layers.lifts ? "visible" : "none"),
  );
  if (map.getLayer("slope-layer")) {
    map.setLayoutProperty("slope-layer", "visibility", state.layers.slope ? "visible" : "none");
  }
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

function flyPreset(id) {
  document.querySelectorAll(".preset-card").forEach((el) => el.classList.toggle("active", el.dataset.id === id));
  if (id === "hela-parken") return flyHome();
  if (id === "2d-oversikt") {
    setTerrainEnabled(false);
    state.map.flyTo({
      center: state.data?.park?.center || HOME.center,
      zoom: 13.7,
      pitch: 0,
      bearing: 0,
      duration: 1500,
    });
    return;
  }
  if (!state.is3d) setTerrainEnabled(true);
  if (id === "toppen") {
    state.map.flyTo({ center: [13.1025, 56.3789], zoom: 15.3, pitch: 68, bearing: -12, duration: 1600 });
    return;
  }
  if (id === "dalstationen") {
    state.map.flyTo({ center: [13.1088, 56.385], zoom: 15.6, pitch: 56, bearing: 18, duration: 1600 });
    return;
  }
  if (id === "pipeline-maggan") {
    flyPresetTrailGroup();
    return;
  }
  const trail = trailById(id);
  if (trail) selectTrail(trail.id, true);
}

function flyPresetTrailGroup() {
  const a = trailById("pipeline");
  const b = trailById("maggan");
  const mid = [
    (a.coordinates[Math.floor(a.coordinates.length * 0.45)][0] +
      b.coordinates[Math.floor(b.coordinates.length * 0.45)][0]) /
      2,
    (a.coordinates[Math.floor(a.coordinates.length * 0.45)][1] +
      b.coordinates[Math.floor(b.coordinates.length * 0.45)][1]) /
      2,
  ];
  state.map.flyTo({ center: mid, zoom: 15.15, pitch: 66, bearing: 198, duration: 1600 });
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
  $("trail-badge").textContent = trail.difficultyLabel;
  $("trail-badge").className = `diff-pill diff-${trail.difficulty}`;
  $("trail-name").textContent = trail.name;
  $("trail-desc").textContent = trail.description;
  $("trail-length").textContent = formatKm(trail.lengthKm);
  $("trail-drop").textContent = trail.climb ? `${trail.dropM} m upp` : `${trail.dropM} m`;
  $("trail-ele").textContent = `${trail.startEle}–${trail.endEle} m`;
  $("start-tour-btn").hidden = trail.climb;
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
  TOUR_IDS.forEach((id) => {
    const trail = trailById(id);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tour-item";
    btn.innerHTML = `<span class="diff-dot diff-${trail.difficulty}"></span><span><strong>${trail.name}</strong><br><small>Följ spåret nerför berget</small></span><span>▶</span>`;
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
    input.addEventListener("change", async () => {
      state.layers[input.dataset.layer] = input.checked;
      if (input.dataset.layer === "slope" && input.checked) await ensureSlopeLayer();
      applyLayerVisibility();
    });
  });
}

function renderPresets() {
  const wrap = $("preset-carousel");
  wrap.innerHTML = "";
  PRESETS.forEach((preset) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-card";
    btn.dataset.id = preset.id;
    btn.innerHTML = `<img src="${preset.img}" alt="" loading="lazy" decoding="async" /><span>${preset.label}</span>`;
    btn.addEventListener("click", () => flyPreset(preset.id));
    wrap.appendChild(btn);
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

function startTour(id) {
  const trail = trailById(id);
  if (!trail) return;
  stopTour(false);
  closePanels();
  closeTrailCard();
  if (!state.is3d) setTerrainEnabled(true);
  document.body.classList.add("touring");
  $("tour-bar").hidden = false;
  $("tour-title").textContent = trail.name;
  $("tour-sub").textContent = "3D-tur längs spåret";
  $("tour-pause").textContent = "Paus";
  const duration = Math.max(14000, trail.lengthKm * 9000);
  state.tour = {
    trail,
    duration,
    started: performance.now(),
    pausedAt: 0,
    paused: false,
    elapsed: 0,
  };
  requestAnimationFrame(tickTour);
}

function tickTour(now) {
  const tour = state.tour;
  if (!tour) return;
  if (!tour.paused) tour.elapsed = now - tour.started;
  const t = Math.min(1, tour.elapsed / tour.duration);
  const p = interpolateLine(tour.trail.coordinates, t);
  const look = interpolateLine(tour.trail.coordinates, Math.min(1, t + 0.04));
  state.map.jumpTo({
    center: [p[0], p[1]],
    zoom: 15.7,
    pitch: 68,
    bearing: bearing(p, look),
  });
  $("tour-sub").textContent = `${Math.round(t * 100)} % · ${Math.round(p[2])} m`;
  if (t >= 1) {
    stopTour(true);
    return;
  }
  tour.raf = requestAnimationFrame(tickTour);
}

function stopTour(restore) {
  if (state.tour?.raf) cancelAnimationFrame(state.tour.raf);
  state.tour = null;
  document.body.classList.remove("touring");
  $("tour-bar").hidden = true;
  if (restore) flyHome();
}

async function ensureSlopeLayer() {
  const map = state.map;
  if (map.getSource("slope")) return;
  const z = 14;
  const tiles = [
    [8787, 5070],
    [8788, 5070],
    [8787, 5071],
    [8788, 5071],
  ];
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size * 2;
  canvas.height = size * 2;
  const ctx = canvas.getContext("2d");
  const elev = new Float32Array(canvas.width * canvas.height);

  const loadTile = (x, y) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
    });

  try {
    for (const [x, y] of tiles) {
      const img = await loadTile(x, y);
      const ox = (x - 8787) * size;
      const oy = (y - 5070) * size;
      ctx.drawImage(img, ox, oy);
    }
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < elev.length; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      elev[i] = r * 256 + g + b / 256 - 32768;
    }
    const out = ctx.createImageData(canvas.width, canvas.height);
    const metersPerPx = 7.4;
    for (let y = 1; y < canvas.height - 1; y++) {
      for (let x = 1; x < canvas.width - 1; x++) {
        const i = y * canvas.width + x;
        const dzdx = (elev[i + 1] - elev[i - 1]) / (2 * metersPerPx);
        const dzdy = (elev[i + canvas.width] - elev[i - canvas.width]) / (2 * metersPerPx);
        const slope = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * (180 / Math.PI);
        const t = Math.max(0, Math.min(1, slope / 28));
        const r = Math.round(34 + t * 200);
        const g = Math.round(197 - t * 150);
        const b = Math.round(94 - t * 70);
        out.data[i * 4] = r;
        out.data[i * 4 + 1] = g;
        out.data[i * 4 + 2] = b;
        out.data[i * 4 + 3] = Math.round(40 + t * 140);
      }
    }
    ctx.putImageData(out, 0, 0);
    const west = (8787 / 2 ** z) * 360 - 180;
    const east = (8789 / 2 ** z) * 360 - 180;
    const n = Math.PI - (2 * Math.PI * 5070) / 2 ** z;
    const s = Math.PI - (2 * Math.PI * 5072) / 2 ** z;
    const north = (180 / Math.PI) * Math.atan(Math.sinh(n));
    const south = (180 / Math.PI) * Math.atan(Math.sinh(s));
    map.addSource("slope", {
      type: "image",
      url: canvas.toDataURL("image/png"),
      coordinates: [
        [west, north],
        [east, north],
        [east, south],
        [west, south],
      ],
    });
    map.addLayer(
      {
        id: "slope-layer",
        type: "raster",
        source: "slope",
        paint: { "raster-opacity": 0.72, "raster-fade-duration": 0 },
      },
      "lifts-casing",
    );
  } catch (err) {
    console.warn("Kunde inte bygga lutningslager", err);
  }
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
  $("btn-recenter").addEventListener("click", () => {
    if (state.map) flyHome();
  });
  $("btn-2d3d").addEventListener("click", () => {
    if (!state.map) return;
    const next = !state.is3d;
    setTerrainEnabled(next);
    state.map.easeTo({ pitch: next ? 62 : 0, bearing: next ? state.map.getBearing() : 0, duration: 800 });
  });
  $("btn-compass").addEventListener("click", () => state.map?.easeTo({ bearing: 0, duration: 600 }));
  $("btn-zoom-in").addEventListener("click", () => state.map?.zoomIn());
  $("btn-zoom-out").addEventListener("click", () => state.map?.zoomOut());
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
    state.tour.paused = !state.tour.paused;
    if (state.tour.paused) {
      state.tour.pausedAt = performance.now();
      $("tour-pause").textContent = "Spela";
    } else {
      state.tour.started += performance.now() - state.tour.pausedAt;
      $("tour-pause").textContent = "Paus";
    }
  });
  $("tour-exit").addEventListener("click", () => stopTour(true));
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.tour) stopTour(true);
      else {
        closePanels();
        closeTrailCard();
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

  const map = new Map({
    container: "map",
    style: mapStyle(),
    center: HOME.center,
    zoom: HOME.zoom,
    pitch: HOME.pitch,
    bearing: HOME.bearing,
    maxPitch: 80,
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    attributionControl: { compact: true },
    fadeDuration: 0,
  });
  state.map = map;

  const loaderTimeout = window.setTimeout(() => {
    if (!$("loader")) return;
    if (document.querySelector("canvas.maplibregl-canvas")) dismissLoader();
    else failLoader("Kartan kunde inte laddas. Ladda om sidan.");
  }, 4500);

  map.on("rotate", () => {
    $("compass-needle").style.transform = `rotate(${-map.getBearing()}deg)`;
  });

  map.on("error", (event) => {
    console.warn("Kartfel", event?.error || event);
  });

  map.on("style.load", () => {
    dismissLoader();
  });

  map.on("load", async () => {
    try {
      state.data = await dataPromise;
      if (state.data.park?.home) Object.assign(HOME, state.data.park.home);
      renderTrailList();
      renderTours();
      renderLayers();
      renderPresets();
      addSourcesAndLayers();
      addMarkers();
      applyLayerVisibility();
      applyMood();
      dismissLoader();
    } catch (err) {
      console.error(err);
      failLoader("Spårdata kunde inte laddas.");
    } finally {
      window.clearTimeout(loaderTimeout);
    }
  });

  map.on("mousemove", "trails-hit", (e) => {
    map.getCanvas().style.cursor = "pointer";
    const id = e.features?.[0]?.properties?.id;
    if (id && id !== state.hoverId) {
      state.hoverId = id;
      setHighlight(id);
    }
  });
  map.on("mouseleave", "trails-hit", () => {
    map.getCanvas().style.cursor = "";
    state.hoverId = null;
    setHighlight(state.selectedId);
  });
  map.on("click", "trails-hit", (e) => {
    const id = e.features?.[0]?.properties?.id;
    if (id) selectTrail(id, true);
  });
  map.on("click", (e) => {
    const hits = map.queryRenderedFeatures(e.point, { layers: ["trails-hit"] });
    if (!hits.length && !e.originalEvent.target.closest(".trail-card, .side-panel, .top-nav, .top-left")) {
      /* keep selection unless clicking empty map */
    }
  });

  requestAnimationFrame(animateChairs);
}

init().catch((err) => {
  console.error(err);
  failLoader("Kartan kunde inte laddas. Ladda om sidan.");
});
