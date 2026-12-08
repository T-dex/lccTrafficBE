import sharp from "sharp";
import { CONFIG } from "./config.js";
import { memo } from "./memo.js";
import { skiTrafficTimePressure } from "./forecast.js";

const COTTONWOOD_URL =
  process.env.COTTONWOOD_ROAD_INFO_URL || "https://cottonwoodcanyons.udot.utah.gov/road-information/";
const UDOT_CCTV = process.env.UDOT_CCTV_URL_TEMPLATE || "https://www.udottraffic.utah.gov/map/Cctv/{id}";
const USER_AGENT = process.env.USER_AGENT || "AltaDriveEstimator/1.0 (personal trip planner)";

function cameraUrl(cam) {
  if (cam.url) return cam.url;
  return UDOT_CCTV.replace("{id}", String(cam.id));
}

// Labels containing closure / avalanche / hold are also matched by forecast.js.
const CLOSURE = "Road closure mentioned on sign";
const AVALANCHE = "Avalanche control / safety";
const HOLD = "Stop / hold";
const CRASH = "Crash reported";
const DELAY = "Delay warning";
const SLOW = "Slow traffic";
const TRACTION = "Traction restriction";
const BLOCKING = [CLOSURE, AVALANCHE, HOLD];

const SIGN_RULES = [
  [CLOSURE, /\bCLOS(ED|URE)\b/],
  [AVALANCHE, /\bAVALANCHE (CONTROL|WORK)\b/], // not the permanent "avalanche area" signs
  [HOLD, /\b(TRAFFIC|ROAD) HOLD\b|\bSTOPPED TRAFFIC\b/],
  [CRASH, /\b(CRASH|ACCIDENT)\b/],
  [DELAY, /\bDELAYS?\b/],
  [SLOW, /\bSLOW\b(?! DOWN)/],
  [TRACTION, /\b(TRACTION|CHAINS?|4WD|SNOW TIRES?)\b/],
];
const NOT_THE_ROAD = /\b(PARKING|LOTS?|TRAILHEADS?|LANES?|SHOULDERS?)( (IS|ARE))? (CLOSED|FULL)\b/g;
const NOT_YET = /\b(PLANNED|POSSIBLE)\b|^(?!.*\bUNTIL\b).*\bTOMORROW\b/;

/** The part of a sign that is about Little Cottonwood. A sign naming no canyon counts. */
function lccText(upper) {
  if (upper.includes("LITTLE COTTONWOOD")) {
    return upper
      .split(/(?=(?:BIG|LITTLE) COTTONWOOD)/)
      .filter((c) => !c.startsWith("BIG COTTONWOOD"))
      .join(" ");
  }
  return upper.includes("BIG COTTONWOOD") ? "" : upper;
}

/** @param {string} html */
export function parseSigns(html) {
  const messages = [];
  const alerts = new Set();
  const notices = [];
  let lccTopMinutes = null;
  const blockRe = /<div class="message-sign"[^>]*>(.*?)<\/div>/gis;
  let m;
  while ((m = blockRe.exec(html)) !== null) {
    const text = m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!text || text.toUpperCase() === "NO_MESSAGE") continue;
    messages.push(text);
    const lcc = lccText(text.toUpperCase());
    const time = lcc.match(/LITTLE COTTONWOOD.*?(\d+)\s*MIN/);
    if (time) lccTopMinutes = parseInt(time[1], 10);
    const road = lcc.replace(NOT_THE_ROAD, "");
    let matched = false;
    for (const [label, re] of SIGN_RULES) {
      if (!re.test(road)) continue;
      matched = true;
      if (BLOCKING.includes(label) && NOT_YET.test(road)) notices.push(`Heads-up on sign: ${text}`);
      else alerts.add(label);
    }
    // Never silently drop wording the rules don't know: show it, add no time.
    const rest = lcc.replace(/(BIG|LITTLE) COTTONWOOD( CANYON)? TOP \d+\s*MIN/g, "");
    if (!matched && /[A-Z]/.test(rest)) notices.push(`UDOT sign: ${text}`);
  }
  return { messages, lcc_top_minutes: lccTopMinutes, alerts: [...alerts], notices };
}

/**
 * What might slow the trip, why, and how many minutes to add.
 * A posted UDOT time already measures traffic, so then only the traction law adds time.
 * ponytail: minute values are hand-picked; tune them against logged real drives.
 */
export function explainDelay(signs, { weather = "", date = new Date() } = {}) {
  const posted = signs.lcc_top_minutes != null;
  const has = (a) => signs.alerts.includes(a);
  const guess = (min) => (posted ? 0 : min);

  const road = [];
  if (has(TRACTION)) road.push({ why: "Traction law posted", minutes: 8 });
  if (/snow|blizzard|sleet|freezing|wintry/i.test(weather) && !/chance/i.test(weather)) {
    const severe = /heavy|blizzard|blowing|freezing rain/i.test(weather);
    road.push({ why: `Weather at the top: ${weather}`, minutes: guess(severe ? 20 : 10) });
  }

  const traffic = [];
  for (const [label, min] of [[DELAY, 20], [CRASH, 15], [SLOW, 12]]) {
    if (has(label)) traffic.push({ why: label, minutes: guess(min) });
  }
  // Uphill trips only care about the morning rush.
  const [rush, [rushWhy]] = skiTrafficTimePressure(date);
  if (rush >= 0.5 && /morning/i.test(rushWhy)) {
    traffic.push({ why: rushWhy, minutes: guess(rush >= 0.7 ? 10 : 5) });
  }

  // Overlapping causes don't stack: only the worst of each group adds time.
  const items = [road, traffic].flatMap((group) =>
    group.sort((a, b) => b.minutes - a.minutes).map((r, i) => (i ? { ...r, minutes: 0 } : r))
  );
  const blocking = signs.alerts.filter((a) => BLOCKING.includes(a));
  for (const why of [...blocking, ...(signs.notices ?? [])]) items.push({ why, minutes: 0 });

  return {
    closed: blocking.length > 0,
    extra: items.reduce((sum, r) => sum + r.minutes, 0),
    items,
  };
}

export function fetchCottonwoodSigns(signal) {
  return memo("signs", 60_000, async () => {
    const r = await fetch(COTTONWOOD_URL, {
      headers: { "User-Agent": USER_AGENT },
      signal,
    });
    if (!r.ok) throw new Error(`Cottonwood fetch ${r.status}`);
    return parseSigns(await r.text());
  });
}

/**
 * @param {Buffer} buffer - JPEG/PNG image bytes
 * @returns {Promise<[number, string]>}
 */
async function roadCongestionScore(buffer) {
  const meta = await sharp(buffer).metadata();
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  const left = Math.floor(w * 0.12);
  const top = Math.floor(h * 0.42);
  const width = Math.max(1, Math.floor(w * 0.76));
  const height = Math.max(1, Math.floor(h * 0.5));

  const { data, info } = await sharp(buffer)
    .extract({ left, top, width, height })
    .resize(160, 90)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const W = info.width;
  const H = info.height;
  let edgeSum = 0;
  let brightSum = 0;
  let varSum = 0;
  let count = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = -data[i - 1] + data[i + 1];
      const gy = -data[i - W] + data[i + W];
      edgeSum += Math.sqrt(gx * gx + gy * gy);
      brightSum += data[i];
      count++;
    }
  }
  const edgeMean = edgeSum / Math.max(1, count) / 255;
  let b = 0;
  for (let i = 0; i < W * H; i++) b += data[i];
  const brightness = b / (W * H) / 255;
  const meanPx = b / (W * H);
  let s2 = 0;
  for (let i = 0; i < W * H; i++) {
    const d = data[i] - meanPx;
    s2 += d * d;
  }
  const std = Math.sqrt(s2 / (W * H)) / 255;

  if (brightness > 0.72 && edgeMean < 0.08) {
    return [0.15, "bright conditions (snow/night)"];
  }
  let score = Math.min(1, edgeMean * 2.2 + std * 1.4);
  if (brightness < 0.25) score = Math.min(1, score + 0.15);

  let detail;
  if (score < 0.22) detail = "light traffic";
  else if (score < 0.45) detail = "moderate flow";
  else if (score < 0.65) detail = "slow / heavy";
  else detail = "very congested";
  return [score, detail];
}

export async function scoreCamera(cam, signal) {
  const url = cameraUrl(cam);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal,
    });
    if (!r.ok) throw new Error(String(r.status));
    const buf = Buffer.from(await r.arrayBuffer());
    const [score, detail] = await roadCongestionScore(buf);
    return {
      id: String(cam.id),
      label: cam.label ?? String(cam.id),
      congestion: score,
      detail,
      image_url: url,
    };
  } catch (e) {
    return {
      id: String(cam.id),
      label: cam.label ?? String(cam.id),
      congestion: 0.35,
      detail: `unavailable (${e?.name || "Error"})`,
      image_url: url,
    };
  }
}

export function camerasForLcc() {
  return [...CONFIG.lcc_cameras, ...CONFIG.approach_cameras, ...CONFIG.wasatch_cameras];
}

/** Milliseconds; set CAMERA_CACHE_MS=0 to disable. Same LCC set for all users → shared cache. */
function cameraCacheTtlMs() {
  const n = Number(process.env.CAMERA_CACHE_MS);
  if (Number.isFinite(n) && n >= 0) return n;
  return 120_000;
}

let cameraCacheState = { scores: null, expiresAt: 0 };

let cameraScanInFlight = null;

async function runCameraScan(signal) {
  const cams = camerasForLcc();
  const out = [];
  for (const cam of cams) {
    out.push(await scoreCamera(cam, signal));
  }
  return out;
}

export async function scanCameras(signal) {
  const ttl = cameraCacheTtlMs();
  const now = Date.now();

  if (ttl > 0 && cameraCacheState.scores && now < cameraCacheState.expiresAt) {
    return cameraCacheState.scores;
  }

  if (ttl <= 0) {
    return runCameraScan(signal);
  }

  if (!cameraScanInFlight) {
    cameraScanInFlight = runCameraScan(signal)
      .then((scores) => {
        cameraCacheState = { scores, expiresAt: Date.now() + ttl };
        return scores;
      })
      .finally(() => {
        cameraScanInFlight = null;
      });
  }

  return cameraScanInFlight;
}

/** Camera list for display. Scores are not used for drive time. */
export function cameraBreakdown(scores, camsConfig) {
  const byId = Object.fromEntries(camsConfig.map((c) => [String(c.id), c]));
  return scores
    .filter((s) => byId[s.id])
    .map((s) => ({
      id: s.id,
      label: s.label,
      congestion: Math.round(s.congestion * 100) / 100,
      detail: s.detail,
      image_url: s.image_url,
    }));
}
