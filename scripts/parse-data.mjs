import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const gpxPath = "/home/ubuntu/.cursor/projects/agent/uploads/vallasen-alla-spar_82d7.gpx";
const poiPath = "/home/ubuntu/.cursor/projects/agent/uploads/vallasen-pois_75ea.json";

const TRAIL_META = {
  "Loas Gröna": {
    id: "loas-grona",
    difficulty: "green",
    difficultyLabel: "Grön",
    officialLengthKm: 2.4,
    description:
      "Bred familjevänlig flowbana med svepande svängar, rollers och enklare hopp. Perfekt första spår och bra uppvärmning.",
  },
  "V-Line": {
    id: "v-line",
    difficulty: "blue",
    difficultyLabel: "Blå",
    description:
      "Lite brantare än Loas Gröna men med samma bredd. Öppen terräng, stora berms och rollers i snäll lutning.",
  },
  Spruffs: {
    id: "spruffs",
    difficulty: "blue",
    difficultyLabel: "Blå",
    description: "Maskingrävt spår fyllt med rollers och tighta svängar.",
  },
  Tårtan: {
    id: "tartan",
    difficulty: "red",
    difficultyLabel: "Röd",
    description:
      "Parkens flackaste singletrail, fylld med stenar, rötter och tighta svängar. Avslutas med stora berms och hopp.",
  },
  Maggan: {
    id: "maggan",
    difficulty: "red",
    difficultyLabel: "Röd",
    description:
      "Teknisk start med två klippbranter, sedan två broar och ett snabbt avslut med hopp och drop. Vill du undvika branten, ta vägen via Woodstock.",
  },
  Pipeline: {
    id: "pipeline",
    difficulty: "red",
    difficultyLabel: "Röd",
    description:
      "En Vallåsenfavorit med fart och flow: singletrail, byggda berms och småhopp.",
  },
  Woodstock: {
    id: "woodstock",
    difficulty: "red",
    difficultyLabel: "Röd",
    description:
      "Klassisk singletrail med rötter överallt. Kräver aktiv cykling för att hålla farten.",
  },
  "Oua-Oua": {
    id: "oua-oua",
    difficulty: "red",
    difficultyLabel: "Röd",
    description: "Stora berms, hopp och dropp. För dig som gillar fart och luft under hjulen.",
  },
  Old: {
    id: "old",
    difficulty: "black",
    difficultyLabel: "Svart",
    description:
      "Det första spåret på Vallåsen, numera ombyggt. Branta lösa partier blandas med flowig singletrail.",
  },
  "DH-Spåret": {
    id: "dh-sparet",
    difficulty: "black",
    difficultyLabel: "Svart",
    description: "Det klassiska svarta tävlingsspåret. Brant, stenigt och riktigt svårt.",
  },
  "Lilla Kycklingen": {
    id: "lilla-kycklingen",
    difficulty: "black",
    difficultyLabel: "Svart",
    description: "Händelserikt svart spår som börjar och avslutas med en klurig brant.",
  },
  "Tech Merchant": {
    id: "tech-merchant",
    difficulty: "black",
    difficultyLabel: "Svart",
    description: "Handgrävd led som slingrar sig genom granskogen parallellt med DH-spåret.",
  },
  "West Climb": {
    id: "west-climb",
    difficulty: "climb",
    difficultyLabel: "Klätterled",
    description:
      "Markerad röd klätterled på utsidan av parken. Stig och grusväg för dig som vill trampa till toppen.",
  },
};

function haversine(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function parseGpx(xml) {
  const tracks = [];
  const trkRe = /<trk>([\s\S]*?)<\/trk>/g;
  let m;
  while ((m = trkRe.exec(xml))) {
    const block = m[1];
    const name = (block.match(/<name>([^<]+)<\/name>/) || [])[1] || "";
    const pts = [];
    const ptRe =
      /<trkpt lat="([^"]+)" lon="([^"]+)">\s*<ele>([^<]+)<\/ele>\s*<\/trkpt>/g;
    let p;
    while ((p = ptRe.exec(block))) {
      pts.push([Number(p[2]), Number(p[1]), Number(p[3])]);
    }
    tracks.push({ name, pts });
  }
  return tracks;
}

function stats(coords) {
  let dist = 0;
  for (let i = 1; i < coords.length; i++) dist += haversine(coords[i - 1], coords[i]);
  const eles = coords.map((c) => c[2]);
  const startEle = coords[0][2];
  const endEle = coords[coords.length - 1][2];
  return {
    lengthKm: Math.round((dist / 1000) * 100) / 100,
    dropM: Math.round(Math.max(...eles) - Math.min(...eles)),
    startEle: Math.round(startEle),
    endEle: Math.round(endEle),
    minEle: Math.round(Math.min(...eles)),
    maxEle: Math.round(Math.max(...eles)),
  };
}

function boundsOf(coords) {
  let minLon = Infinity,
    minLat = Infinity,
    maxLon = -Infinity,
    maxLat = -Infinity;
  for (const [lon, lat] of coords) {
    minLon = Math.min(minLon, lon);
    minLat = Math.min(minLat, lat);
    maxLon = Math.max(maxLon, lon);
    maxLat = Math.max(maxLat, lat);
  }
  return [minLon, minLat, maxLon, maxLat];
}

function midpoint(coords) {
  const i = Math.floor(coords.length * 0.42);
  return coords[Math.max(0, Math.min(coords.length - 1, i))];
}

const gpx = fs.readFileSync(gpxPath, "utf8");
const pois = JSON.parse(fs.readFileSync(poiPath, "utf8"));
const tracks = parseGpx(gpx);

const trails = tracks.map((trk) => {
  const rawName = trk.name.replace(/\s*\([^)]+\)\s*$/, "").trim();
  const meta = TRAIL_META[rawName];
  if (!meta) throw new Error(`Unknown trail: ${trk.name}`);
  let coordinates = trk.pts;
  const climb = meta.difficulty === "climb";
  if (climb) coordinates = [...coordinates].reverse();
  const s = stats(coordinates);
  return {
    id: meta.id,
    name: rawName,
    difficulty: meta.difficulty,
    difficultyLabel: meta.difficultyLabel,
    description: meta.description,
    climb,
    lengthKm: s.lengthKm,
    officialLengthKm: meta.officialLengthKm || s.lengthKm,
    dropM: s.dropM,
    startEle: s.startEle,
    endEle: s.endEle,
    minEle: s.minEle,
    maxEle: s.maxEle,
    bounds: boundsOf(coordinates),
    badge: midpoint(coordinates),
    coordinates,
  };
});

const SUMMER_LIFTS = new Set(["København", "Vallåsen", "Malmö"]);
const lifts = pois.lifts
  .filter((lift) => SUMMER_LIFTS.has(lift.tags.name))
  .map((lift) => {
    const coordinates = lift.coords.map(([lat, lon]) => [lon, lat]);
    const start = coordinates[0];
    const end = coordinates[coordinates.length - 1];
    let dist = 0;
    for (let i = 1; i < coordinates.length; i++) dist += haversine(coordinates[i - 1], coordinates[i]);
    const occupancy = lift.tags["aerialway:occupancy"];
    const kind =
      lift.tags.aerialway === "chair_lift"
        ? occupancy
          ? `${occupancy}-sits stollift`
          : "Stollift"
        : "Sommarsläplift";
    return {
      id: lift.tags.name.toLowerCase().replace("ø", "o"),
      name: lift.tags.name,
      kind,
      summer: true,
      lengthM: Math.round(dist),
      start,
      end,
      coordinates,
    };
  });

const facilities = [
  {
    id: "dalstation",
    name: "Dalstation / Lift",
    kind: "lift",
    icon: "lift",
    coord: [13.10895, 56.38455],
  },
  {
    id: "parkering",
    name: "Parkering",
    kind: "parking",
    icon: "parking",
    coord: [13.10984, 56.38592],
  },
  {
    id: "uthyrning",
    name: "Cykeluthyrning & Verkstad",
    kind: "service",
    icon: "workshop",
    coord: [13.10861, 56.38511],
  },
  {
    id: "cafe",
    name: "Café & Mat",
    kind: "food",
    icon: "cafe",
    coord: [13.1097, 56.38496],
  },
  {
    id: "cykeltvatt",
    name: "Cykeltvätt",
    kind: "service",
    icon: "wash",
    coord: [13.10968, 56.38483],
  },
];

const labels = [
  { id: "toppen", text: "Toppen · 182 m", kind: "peak", coord: [13.10248, 56.37882] },
  { id: "dalen", text: "Dalstationen · 54 m", kind: "base", coord: [13.10849, 56.3852] },
  { id: "kobenhavn", text: "København Stollift", kind: "lift", coord: [13.10592, 56.38177] },
  { id: "vallasen-lift", text: "Vallåsen Stollift", kind: "lift", coord: [13.10062, 56.3814] },
  { id: "malmo-lift", text: "Malmö Släplift", kind: "lift", coord: [13.10709, 56.38262] },
];

const park = {
  name: "Vallåsen Bike Park",
  subtitle: "Hallandsåsen · sommar MTB",
  center: [13.1034, 56.3822],
  weather: { lat: 56.382, lon: 13.102 },
  stats: {
    trails: trails.length,
    lifts: lifts.length,
    dropM: 136,
  },
  home: {
    center: [13.1036, 56.3824],
    zoom: 13.55,
    pitch: 62,
    bearing: -18,
  },
};

const outDir = path.join(root, "public/data");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "park.json"), JSON.stringify({ park, trails, lifts, facilities, labels }, null, 2));
fs.copyFileSync(gpxPath, path.join(root, "public/data/vallasen-alla-spar.gpx"));
fs.copyFileSync(poiPath, path.join(root, "public/data/vallasen-pois.json"));

console.log(
  JSON.stringify(
    {
      trails: trails.map((t) => ({
        id: t.id,
        name: t.name,
        difficulty: t.difficulty,
        lengthKm: t.lengthKm,
        dropM: t.dropM,
        pts: t.coordinates.length,
        climb: t.climb,
        start: t.coordinates[0],
        end: t.coordinates[t.coordinates.length - 1],
      })),
      lifts: lifts.map((l) => ({ id: l.id, name: l.name, lengthM: l.lengthM, pts: l.coordinates.length })),
    },
    null,
    2,
  ),
);
