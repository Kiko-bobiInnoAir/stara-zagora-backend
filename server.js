const fs = require("fs")
const express = require("express")
const WebSocket = require("ws")
const zlib = require("zlib")
const vehicleProgress = new Map()
let routes = {}

try {


routes = JSON.parse(
fs.readFileSync("./routes.json", "utf8")
)

console.log("✅ Routes loaded")

} catch (e) {

console.log("⚠️ routes.json missing")
}

const app = express()
const PORT = process.env.PORT || 3000

const API = "https://api.livetransport.eu/stara-zagora"
const WS_URL = "wss://api.livetransport.eu/stara-zagora"

// Public /stops keeps the original Livetransport array format for the
// existing Android app. Internal maps use normalized stop objects.
let stopsCache = []
let normalizedStops = []
let stopsById = {}
let stopIdByBoardId = {}
let linesById = {}
let arrivalsCache = {}
const arrivalsFetchedAt = {}
const arrivalsPending = new Map()
const ARRIVALS_CACHE_TTL = 20000
let vehiclesCache = []
// Last WebSocket frame diagnostics: used to verify the upstream feed shape.
const vehicleFeedDiagnostics = {
    lastMessageAt: null,
    lastMessageError: null,
    lastFrameIsBinary: null,
    lastFrameBytes: null,
    lastFrameGzip: null,
    framesReceived: 0,
    emptyVehicleFrames: 0,
    nonEmptyVehicleFrames: 0,
    lastNonEmptyFrameAt: null,
    lastNonEmptyVehicleCount: 0,
    topLevelType: null,
    topLevelKeys: [],
    vehiclesPayloadType: null,
    vehiclesPayloadIsArray: false,
    vehiclesPayloadKeys: [],
    vehiclesPayloadLength: null,
    vehiclesPayloadSample: null,
    parsedRows: 0,
    cityRows: 0,
    bdzRows: 0,
    excludedNonCityRows: 0,
    sampleRows: [],
    connectAttempts: 0,
    currentHeaderProfile: null,
    lastConnectAt: null,
    lastCloseCode: null,
    watchdogReconnects: 0,
    lastUpgradeStatus: null,
    negotiatedExtensions: null,
    negotiatedProtocol: null
}

let ws = null
let isWSConnected = false

const lockedVehicles = {}
const lastKnownPositions = {}
const speedCache = {}

// Cache trip data so /liveTracking does not call livetransport.eu
// on every 3-second Android refresh.
const tripCache = {}
const TRIP_CACHE_TTL = 30000

function getCachedTrip(vehicleId) {
const cached = tripCache[vehicleId]
if (!cached) return null
if (Date.now() - cached.time > TRIP_CACHE_TTL) {
delete tripCache[vehicleId]
return null
}
return cached.data
}

// =======================
// TRIP CACHE
// =======================
async function getTripSafe(vehicleId) {

const cached = getCachedTrip(vehicleId)
if (cached) return cached

try {

const res = await fetch(
`${API}/vehicle/${encodeURIComponent(vehicleId)}/trip`
)

if (!res.ok) {
return null
}

const data = await res.json()

tripCache[vehicleId] = {
time: Date.now(),
data
}

return data

} catch (e) {

console.log("Trip error:", e.message)
return null
}
}

// =======================
// LOAD STOPS + LINES
// =======================
function normalizeStop(raw) {
    // /data returns route-specific stop rows as positional arrays:
    // [id, city, groups, localizedName, routeKey, [lat, lon], boardId, lineKeys]
    if (Array.isArray(raw)) {
        const id = String(raw[0] ?? "");
        const name = raw[3] ?? {};
        const coords = Array.isArray(raw[5]) ? raw[5] : null;
        const boardId = raw[6] != null ? String(raw[6]) : id;
        return { id, name, geo: coords ? { coords } : null, boardId, routeKey: String(raw[4] ?? ""), raw };
    }
    if (raw && typeof raw === "object") {
        const id = String(raw.id ?? "");
        const name = raw.name ?? {};
        const coords = raw.geo?.coords ?? (Array.isArray(raw.coords) ? raw.coords : null);
        const boardId = String(raw.boardId ?? raw.virtualBoardId ?? raw.id ?? "");
        return { ...raw, id, name, geo: raw.geo ?? (coords ? { coords } : null), boardId };
    }
    return null;
}

function localizedStopName(name) {
    if (typeof name === "string") return name;
    return name?.bg || name?.en || "";
}

// The first field in each upstream row is the stop ID used by the public
// stop page and virtual-board endpoint. raw[6] is retained as a legacy
// fallback only; it must not collapse different stops into one physical stop.
function uniquePhysicalStops(rows) {
    const byStopId = new Map();
    for (const stop of rows) {
        if (!stop?.id) continue;
        const key = String(stop.id);
        const old = byStopId.get(key);
        // Prefer a record with a usable localized name and coordinates.
        const score = (localizedStopName(stop.name) ? 1 : 0) + (stop.geo?.coords?.length === 2 ? 2 : 0);
        const oldScore = old ? (localizedStopName(old.name) ? 1 : 0) + (old.geo?.coords?.length === 2 ? 2 : 0) : -1;
        if (!old || score > oldScore) byStopId.set(key, stop);
    }
    return [...byStopId.values()];
}

// The live API currently returns arrivals as positional tuples, not objects.
// Convert only for backend logic; /arrivals continues returning raw upstream data.
function normalizeArrival(raw) {
    if (!Array.isArray(raw)) return raw && typeof raw === "object" ? raw : null;
    const trip = Array.isArray(raw[0]) ? raw[0] : [];
    const timing = Array.isArray(raw[1]) ? raw[1] : [];
    const destination = trip[7] && typeof trip[7] === "object" ? trip[7] : {};
    return {
        raw,
        tripId: trip[0] != null ? String(trip[0]) : "",
        lineId: trip[6] != null ? String(trip[6]) : (Array.isArray(trip[2]) ? String(trip[2][0] || "") : ""),
        destination,
        vehicleId: raw[2] != null ? String(raw[2]) : "",
        scheduled: Number(timing[0] || 0),
        delay: Number(timing[1] || 0)
    };
}

async function loadStops() {
    try {
        const res = await fetch(`${API}/data`)
        if (!res.ok) throw new Error(`Livetransport /data HTTP ${res.status}`)

        const data = await res.json()
        if (!data || !Array.isArray(data.stops)) {
            throw new Error("Unexpected /data format: stops array missing")
        }

        // Keep only Stara Zagora urban-transport rows. The upstream feed now
        // also contains BDZ rows (city field is "bdz").
        const allRawStops = data.stops;
        const cityRows = allRawStops.filter(raw => {
            if (Array.isArray(raw)) return String(raw[1] || "").toLowerCase() === "stara-zagora";
            if (raw && typeof raw === "object") {
                const city = raw.city ?? raw.operator ?? raw.network;
                return String(city || "").toLowerCase() === "stara-zagora";
            }
            return false;
        });

        const allNormalizedStops = cityRows.map(normalizeStop).filter(s => s && s.id);
        normalizedStops = uniquePhysicalStops(allNormalizedStops);

        // IMPORTANT: stop IDs (raw[0]) are the public IDs used by /stop/{id}
        // and /virtual-board/{id}. boardId/raw[6] is only a fallback and is
        // not unique; never use it as the output-map key.
        const rawByStopId = new Map();
        for (const stop of normalizedStops) {
            const raw = Array.isArray(stop.raw) ? stop.raw.slice() : stop.raw;
            if (Array.isArray(raw)) {
                const lineKeys = new Set();
                for (const candidate of allNormalizedStops) {
                    if (candidate.id === stop.id && Array.isArray(candidate.raw?.[7])) {
                        candidate.raw[7].forEach(k => lineKeys.add(String(k)));
                    }
                }
                if (lineKeys.size) raw[7] = [...lineKeys];
            }
            rawByStopId.set(stop.id, raw);
        }
        stopsCache = [...rawByStopId.values()];

        stopsById = {};
        stopIdByBoardId = {};
        const ambiguousBoardIds = new Set();
        for (const stop of normalizedStops) {
            stopsById[stop.id] = stop;
            if (stop.boardId) {
                if (stopIdByBoardId[stop.boardId] && stopIdByBoardId[stop.boardId] !== stop.id) {
                    ambiguousBoardIds.add(stop.boardId);
                } else if (!ambiguousBoardIds.has(stop.boardId)) {
                    stopIdByBoardId[stop.boardId] = stop.id;
                }
            }
        }
        for (const id of ambiguousBoardIds) delete stopIdByBoardId[id];

        console.log(`🚌 Upstream rows: ${allRawStops.length}; Stara Zagora rows: ${cityRows.length}; unique city stops by stop ID: ${normalizedStops.length}; excluded non-city rows: ${allRawStops.length - cityRows.length}`);

        // Current API uses "routes", not "lines".
        linesById = {};
        const upstreamLines = Array.isArray(data.routes) ? data.routes :
            (Array.isArray(data.lines) ? data.lines : []);

        for (const line of upstreamLines) {
            // Only keep city transport route rows when a city/operator field exists.
            if (Array.isArray(line)) {
                if (line[1] != null && String(line[1]).toLowerCase() !== "stara-zagora") continue;
                const lineId = String(line[5] ?? line[0] ?? "");
                if (lineId) linesById[lineId] = { id: lineId, name: line[5] ?? lineId, raw: line };
                if (line[0] != null) linesById[String(line[0])] = { id: String(line[0]), name: line[5] ?? line[0], raw: line };
            } else if (line && typeof line === "object") {
                const city = line.city ?? line.operator ?? line.network;
                if (city != null && String(city).toLowerCase() !== "stara-zagora") continue;
                const lineId = String(line.id ?? "");
                if (lineId) linesById[lineId] = line;
            }
        }

        console.log(`✅ Loaded ${normalizedStops.length} Stara Zagora stops and ${Object.keys(linesById).length} line keys`);
    } catch (e) {
        // Do not erase a previously valid cache if a temporary request fails.
        console.log("Stops load error:", e.message);
    }
}

// =======================
// QUEUE — serialized upstream requests, with shared promises per boardId
// =======================
const requestQueue = []
let isProcessing = false

function enqueue(stopId, force = false, fallbackId = null) {
    const key = String(stopId)
    const fallback = fallbackId != null && String(fallbackId) !== key ? String(fallbackId) : null;
    const cached = arrivalsCache[key]
    const fresh = cached && Date.now() - (arrivalsFetchedAt[key] || 0) < ARRIVALS_CACHE_TTL

    if (!force && fresh) return Promise.resolve(cached)
    if (arrivalsPending.has(key)) return arrivalsPending.get(key)

    const promise = new Promise((resolve, reject) => {
        requestQueue.push({ stopId: key, fallbackId: fallback, resolve, reject })
    })
    arrivalsPending.set(key, promise)
    return promise
}

async function processQueue() {
    if (isProcessing) return
    isProcessing = true

    while (true) {
        if (!requestQueue.length) {
            await delay(200)
            continue
        }

        const job = requestQueue.shift()
        const { stopId, fallbackId } = job
        try {
            // First use the actual stop ID (the ID visible in /#/.../stop/{id}).
            // Older upstream rows may also contain a legacy board ID at raw[6];
            // try it only if the primary stop ID returns 404.
            let res = await fetch(`${API}/virtual-board/${encodeURIComponent(stopId)}?limit=20`)
            let usedId = stopId;
            if (res.status === 404 && fallbackId) {
                res = await fetch(`${API}/virtual-board/${encodeURIComponent(fallbackId)}?limit=20`);
                usedId = fallbackId;
            }
            if (!res.ok) throw new Error(`LiveTransport virtual-board ${usedId}: HTTP ${res.status}`)

            const data = await res.json()
            const departures = Array.isArray(data)
                ? data
                : (Array.isArray(data?.departures) ? data.departures
                    : (Array.isArray(data?.data) ? data.data : []))

            arrivalsCache[stopId] = departures
            arrivalsFetchedAt[stopId] = Date.now()
            job.resolve(departures)
        } catch (e) {
            console.log(`Arrivals error for stopId ${stopId}${fallbackId ? ` (fallback ${fallbackId})` : ""}:`, e.message)
            job.reject(e)
        } finally {
            arrivalsPending.delete(stopId)
        }

        // 500 ms = at most 120 requests/minute, below upstream's 180/minute cap.
        await delay(500)
    }
}

// =======================
// ARRIVALS
// =======================
let currentIndex = 0
const BATCH_SIZE = 10

async function loadArrivals() {
if (!stopsCache.length) return


const batch = normalizedStops.slice(currentIndex, currentIndex + BATCH_SIZE)
for (const stop of batch) enqueue(stop.id, false, stop.boardId).catch(() => {})
currentIndex += BATCH_SIZE
if (currentIndex >= normalizedStops.length) currentIndex = 0


}

// =======================
// WS GPS
// =======================
function decodeWSMessage(message) {
    // ws may expose RawData as Buffer, ArrayBuffer, or an array of Buffers.
    let payload;
    if (Buffer.isBuffer(message)) {
        payload = message;
    } else if (Array.isArray(message)) {
        payload = Buffer.concat(message.map(part =>
            Buffer.isBuffer(part) ? part : Buffer.from(part)
        ));
    } else if (message instanceof ArrayBuffer) {
        payload = Buffer.from(message);
    } else if (ArrayBuffer.isView(message)) {
        payload = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
    } else {
        payload = Buffer.from(message);
    }

    if (!payload.length) throw new Error("empty WebSocket message");

    // LiveTransport's binary frames are GZIP-compressed JSON (1F 8B).
    // Also accept zlib/deflate wrappers for future upstream variants.
    const isGzip = payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b;
    const isZlib = payload.length >= 2 && payload[0] === 0x78;
    if (isGzip) {
        payload = zlib.gunzipSync(payload);
    } else if (isZlib) {
        try {
            payload = zlib.inflateSync(payload);
        } catch (_) {
            payload = zlib.inflateRawSync(payload);
        }
    }

    const text = payload.toString("utf8").replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("WebSocket payload decoded to empty text");

    let parsed = JSON.parse(text);
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
    return parsed;
}

function isVehicleRow(value) {
    if (Array.isArray(value)) {
        return value.length > 0 && (typeof value[0] === "string" || typeof value[0] === "number");
    }
    if (!value || typeof value !== "object") return false;
    const id = value.id ?? value.vehicleId ?? value.vehicle_id ?? value.vehicle ?? value.name;
    return id != null && (value.position != null || value.location != null || value.coordinates != null || value.coords != null || value.lat != null || value.latitude != null || value.geo != null || value.geometry != null || value.properties != null);
}

function extractVehicleRows(parsed) {
    if (parsed == null || typeof parsed !== "object") return [];

    const rows = [];
    const visited = new Set();

    // Confirmed LiveTransport v3 envelope: { timestamp, version, vehicles: [...] }.
    // Prefer this exact field so unrelated nested arrays are never mistaken for vehicles.
    if (Array.isArray(parsed.vehicles)) {
        return parsed.vehicles.filter(isVehicleRow);
    }
    if (parsed.vehicles && typeof parsed.vehicles === "object") {
        const values = Object.values(parsed.vehicles);
        const directRows = values.filter(isVehicleRow);
        if (directRows.length) return directRows;
    }

    function visit(value, depth = 0) {
        if (value == null || depth > 8) return;

        if (Array.isArray(value)) {
            // A positional vehicle tuple starts with its vehicle ID.
            // Do not descend into a recognized tuple: its nested metadata
            // arrays are not separate vehicles.
            if (isVehicleRow(value)) {
                rows.push(value);
                return;
            }
            for (const item of value) visit(item, depth + 1);
            return;
        }

        if (typeof value !== "object" || visited.has(value)) return;
        visited.add(value);

        if (value.type === "Feature" && value.properties) {
            const feature = { ...value.properties, geometry: value.geometry };
            if (isVehicleRow(feature)) rows.push(feature);
            else visit(value.properties, depth + 1);
            return;
        }

        if (isVehicleRow(value)) {
            rows.push(value);
            return;
        }

        // Walk every property instead of assuming the feed always uses
        // the same wrapper key (vehicles/data/items/features).
        for (const child of Object.values(value)) visit(child, depth + 1);
    }

    visit(parsed);

    const byId = new Map();
    for (const row of rows) {
        const id = vehicleKey(row);
        if (id) byId.set(id, row);
    }
    return [...byId.values()];
}

function vehicleKey(vehicle) {
    if (Array.isArray(vehicle)) return String(vehicle[0] ?? "");
    return String(vehicle?.id ?? vehicle?.vehicleId ?? vehicle?.vehicle_id ?? vehicle?.vehicle ?? vehicle?.name ?? "");
}

// Stara Zagora city fleet IDs from LiveTransport /models:
// 3/* = city buses (274 models); 11/* = trolleybuses (22 models).
// 2/* belongs to railway vehicles and is intentionally excluded from V1.
function isStaraZagoraCityVehicle(vehicle) {
    const id = vehicleKey(vehicle);
    return /^(3|11)\//.test(id);
}

// LiveTransport's combined WebSocket feed includes BDZ trains as well as
// Stara Zagora city buses. In the positional train tuple, raw[3] is metadata
// such as ["bv-2", "bdz", ...]. Exclude those rows before caching /vehicles.
function isBdzVehicle(vehicle) {
    if (Array.isArray(vehicle)) {
        const metadata = vehicle[3];
        return Array.isArray(metadata) &&
            metadata.some(value => String(value).toLowerCase() === "bdz");
    }
    if (!vehicle || typeof vehicle !== "object") return false;
    const direct = [
        vehicle.operator, vehicle.network, vehicle.city, vehicle.agency,
        vehicle.feed, vehicle.source
    ].filter(value => value != null).map(value => String(value).toLowerCase());
    if (direct.some(value => value === "bdz" || value.includes("bulgarian state rail"))) return true;
    const metadata = vehicle.metadata ?? vehicle.route ?? vehicle.properties?.metadata ??
        vehicle.properties?.route ?? vehicle.properties;
    if (Array.isArray(metadata)) {
        return metadata.some(value => String(value).toLowerCase() === "bdz");
    }
    if (metadata && typeof metadata === "object") {
        return Object.values(metadata).some(value =>
            typeof value === "string" && value.toLowerCase() === "bdz"
        );
    }
    return false;
}

function vehiclePosition(vehicle) {
    if (Array.isArray(vehicle)) {
        const coords = vehicle[8];
        if (Array.isArray(coords) && coords.length >= 2) {
            const lat = Number(coords[0]), lon = Number(coords[1]);
            if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
        }
        return null;
    }
    if (!vehicle || typeof vehicle !== "object") return null;
    const geoJsonCoords = vehicle.geometry?.coordinates;
    const candidates = [vehicle.position, vehicle.location, vehicle.coordinates, vehicle.coords, vehicle.geo?.coords, geoJsonCoords, vehicle.properties?.position, vehicle.properties?.location, vehicle.properties?.coordinates];
    for (const candidate of candidates) {
        if (Array.isArray(candidate) && candidate.length >= 2) {
            const geoJson = candidate === geoJsonCoords;
            const first = Number(candidate[0]), second = Number(candidate[1]);
            const lat = geoJson ? second : first, lon = geoJson ? first : second;
            if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
        }
        if (candidate && typeof candidate === "object") {
            const lat = Number(candidate.lat ?? candidate.latitude);
            const lon = Number(candidate.lon ?? candidate.lng ?? candidate.longitude);
            if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
        }
    }
    const lat = Number(vehicle.lat ?? vehicle.latitude ?? vehicle.properties?.lat ?? vehicle.properties?.latitude);
    const lon = Number(vehicle.lon ?? vehicle.lng ?? vehicle.longitude ?? vehicle.properties?.lon ?? vehicle.properties?.lng ?? vehicle.properties?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
    return null;
}

// Header profiles tried in rotation. The browser handshake of livetransport.eu
// carries a normal browser User-Agent; Node's ws sends none by default and
// some upstreams answer such clients with an empty feed. Profile 0 mimics the
// browser; profile 1 is the previous behaviour (kept as a fallback).
const WS_HEADER_PROFILES = [
    {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Origin": "https://livetransport.eu",
        "Accept-Language": "bg-BG,bg;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache"
    },
    {
        "Origin": "https://livetransport.eu",
        "Referer": "https://livetransport.eu/"
    }
]
const WS_STALE_MS = 45000        // no frame for this long => reconnect
const WS_NO_DATA_MS = 60000      // only empty frames for this long => next profile
let wsProfileIndex = 0
let wsReconnectTimer = null
let wsWatchdog = null
let wsOpenedAt = 0
let wsLastFrameAt = 0

function scheduleReconnect(delayMs = 3000) {
    if (wsReconnectTimer) return
    wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null
        connectWS()
    }, delayMs)
}

function startWsWatchdog(socket) {
    if (wsWatchdog) clearInterval(wsWatchdog)
    wsWatchdog = setInterval(() => {
        if (socket !== ws) return
        if (socket.readyState !== WebSocket.OPEN) return
        const now = Date.now()
        const silentFor = now - (wsLastFrameAt || wsOpenedAt)
        const noDataFor = now - wsOpenedAt
        const hasData = vehicleFeedDiagnostics.nonEmptyVehicleFrames > 0 &&
            vehicleFeedDiagnostics.lastNonEmptyFrameAt &&
            now - Date.parse(vehicleFeedDiagnostics.lastNonEmptyFrameAt) < WS_NO_DATA_MS
        if (silentFor > WS_STALE_MS || (!hasData && noDataFor > WS_NO_DATA_MS)) {
            vehicleFeedDiagnostics.watchdogReconnects++
            // Try the other handshake profile when the feed stays empty/silent.
            if (!hasData) wsProfileIndex = (wsProfileIndex + 1) % WS_HEADER_PROFILES.length
            console.log(`⏱️ WS watchdog: silent ${Math.round(silentFor/1000)}s, no data ${Math.round(noDataFor/1000)}s -> reconnect (profile ${wsProfileIndex})`)
            try { socket.terminate() } catch (_) {}
        } else {
            try { socket.ping() } catch (_) {}
        }
    }, 15000)
}

function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    const profile = WS_HEADER_PROFILES[wsProfileIndex % WS_HEADER_PROFILES.length]
    vehicleFeedDiagnostics.connectAttempts++
    vehicleFeedDiagnostics.currentHeaderProfile = wsProfileIndex % WS_HEADER_PROFILES.length
    vehicleFeedDiagnostics.lastConnectAt = new Date().toISOString()
    console.log(`🔌 Connecting LiveTransport WebSocket (header profile ${vehicleFeedDiagnostics.currentHeaderProfile})...`);
    ws = new WebSocket(WS_URL, {
        perMessageDeflate: true,
        handshakeTimeout: 15000,
        headers: profile
    });
    const thisSocket = ws

    ws.on("upgrade", (res) => {
        vehicleFeedDiagnostics.lastUpgradeStatus = res.statusCode
        vehicleFeedDiagnostics.negotiatedExtensions = res.headers["sec-websocket-extensions"] || null
        vehicleFeedDiagnostics.negotiatedProtocol = res.headers["sec-websocket-protocol"] || null
    });

    ws.on("open", () => {
        isWSConnected = true;
        wsOpenedAt = Date.now()
        wsLastFrameAt = 0
        startWsWatchdog(thisSocket)
        console.log("🟢 LiveTransport WebSocket connected");
    });

    ws.on("message", (msg, isBinary) => {
        // Record transport-level details before decoding. The ws package passes
        // RawData plus an isBinary flag for every incoming frame.
        let rawFrame;
        if (Buffer.isBuffer(msg)) rawFrame = msg;
        else if (Array.isArray(msg)) rawFrame = Buffer.concat(msg.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
        else if (msg instanceof ArrayBuffer) rawFrame = Buffer.from(msg);
        else if (ArrayBuffer.isView(msg)) rawFrame = Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength);
        else rawFrame = Buffer.from(msg);
        vehicleFeedDiagnostics.framesReceived++;
        wsLastFrameAt = Date.now();
        vehicleFeedDiagnostics.lastFrameIsBinary = Boolean(isBinary);
        vehicleFeedDiagnostics.lastFrameBytes = rawFrame.length;
        vehicleFeedDiagnostics.lastFrameGzip = rawFrame.length >= 2 && rawFrame[0] === 0x1f && rawFrame[1] === 0x8b;
        try {
            const parsed = decodeWSMessage(rawFrame);
            const allRows = extractVehicleRows(parsed);
            const cityRows = allRows.filter(isStaraZagoraCityVehicle);
            const excludedRows = allRows.filter(vehicle => !isStaraZagoraCityVehicle(vehicle));
            const bdzRows = excludedRows.filter(isBdzVehicle);

            vehicleFeedDiagnostics.lastMessageAt = new Date().toISOString();
            vehicleFeedDiagnostics.lastMessageError = null;
            vehicleFeedDiagnostics.topLevelType = Array.isArray(parsed) ? "array" : typeof parsed;
            vehicleFeedDiagnostics.topLevelKeys = parsed && !Array.isArray(parsed) && typeof parsed === "object"
                ? Object.keys(parsed).slice(0, 30) : [];
            const rawVehiclePayload = parsed && typeof parsed === "object" ? parsed.vehicles : undefined;
            vehicleFeedDiagnostics.vehiclesPayloadType = rawVehiclePayload === null ? "null" : typeof rawVehiclePayload;
            vehicleFeedDiagnostics.vehiclesPayloadIsArray = Array.isArray(rawVehiclePayload);
            vehicleFeedDiagnostics.vehiclesPayloadKeys = rawVehiclePayload && !Array.isArray(rawVehiclePayload) && typeof rawVehiclePayload === "object"
                ? Object.keys(rawVehiclePayload).slice(0, 30) : [];
            vehicleFeedDiagnostics.vehiclesPayloadLength = Array.isArray(rawVehiclePayload)
                ? rawVehiclePayload.length
                : (rawVehiclePayload && typeof rawVehiclePayload === "object" ? Object.keys(rawVehiclePayload).length : null);
            // Preserve a small raw sample so the actual upstream row format can be fixed precisely.
            // Truncation keeps the diagnostic endpoint safe to open in a browser.
            try {
                const rawSample = Array.isArray(rawVehiclePayload)
                    ? rawVehiclePayload.slice(0, 3)
                    : (rawVehiclePayload && typeof rawVehiclePayload === "object"
                        ? Object.fromEntries(Object.entries(rawVehiclePayload).slice(0, 3))
                        : rawVehiclePayload);
                const serialized = JSON.stringify(rawSample);
                vehicleFeedDiagnostics.vehiclesPayloadSample = serialized && serialized.length > 12000
                    ? serialized.slice(0, 12000) + "…[truncated]"
                    : (serialized ?? null);
            } catch (_) {
                vehicleFeedDiagnostics.vehiclesPayloadSample = "[unserializable payload]";
            }
            vehicleFeedDiagnostics.parsedRows = allRows.length;
            if (Array.isArray(rawVehiclePayload) && rawVehiclePayload.length === 0) {
                vehicleFeedDiagnostics.emptyVehicleFrames++;
            } else if (allRows.length > 0) {
                vehicleFeedDiagnostics.nonEmptyVehicleFrames++;
                vehicleFeedDiagnostics.lastNonEmptyFrameAt = vehicleFeedDiagnostics.lastMessageAt;
                vehicleFeedDiagnostics.lastNonEmptyVehicleCount = allRows.length;
            }
            vehicleFeedDiagnostics.cityRows = cityRows.length;
            vehicleFeedDiagnostics.bdzRows = bdzRows.length;
            vehicleFeedDiagnostics.excludedNonCityRows = excludedRows.length;
            vehicleFeedDiagnostics.sampleRows = allRows.slice(0, 5).map(row => ({
                id: vehicleKey(row),
                rowType: Array.isArray(row) ? "tuple" : "object",
                marker: Array.isArray(row) ? row[3] : (row.operator ?? row.network ?? row.city ?? null),
                isBdz: isBdzVehicle(row),
                isCityFleet: isStaraZagoraCityVehicle(row)
            }));

            if (bdzRows.length) {
                console.log(`🚆 Excluded ${bdzRows.length} BDZ trains; retained ${cityRows.length} city vehicles`);
            }

            if (cityRows.length) {
                // Cache ONLY rows without the BDZ marker. Preserve partial
                // updates while ensuring no train can remain in the cache.
                const merged = new Map(vehiclesCache
                    .filter(isStaraZagoraCityVehicle)
                    .map(v => [vehicleKey(v), v]).filter(([k]) => k));
                for (const vehicle of cityRows) {
                    const key = vehicleKey(vehicle);
                    if (key) merged.set(key, vehicle);
                }
                vehiclesCache = [...merged.values()];
                console.log(`🚌 City vehicle update: ${cityRows.length} rows; cached city vehicles: ${vehiclesCache.length}`);
            } else {
                console.log("⚠️ WebSocket frame parsed but contained no city vehicle rows; parsed rows:", allRows.length,
                    "BDZ rows:", bdzRows.length,
                    "top-level:", vehicleFeedDiagnostics.topLevelType,
                    vehicleFeedDiagnostics.topLevelKeys);
            }
        } catch (e) {
            vehicleFeedDiagnostics.lastMessageAt = new Date().toISOString();
            vehicleFeedDiagnostics.lastMessageError = e.message;
            console.log("WS parse/decompression error:", e.message);
        }
    });

    ws.on("close", (code, reason) => {
        isWSConnected = false;
        vehicleFeedDiagnostics.lastCloseCode = code;
        console.log(`🔴 LiveTransport WebSocket closed: ${code} ${String(reason || "")}`);
        if (thisSocket === ws) scheduleReconnect(3000);
    });

    ws.on("error", (e) => {
        isWSConnected = false;
        console.log("LiveTransport WebSocket error:", e.message);
        // close event performs the reconnect
    });
}

// =======================
// HELPERS
// =======================
function distance(lat1, lon1, lat2, lon2) {
const R = 6371000
const dLat = (lat2 - lat1) * Math.PI / 180
const dLon = (lon2 - lon1) * Math.PI / 180

const a =
Math.sin(dLat / 2) ** 2 +
Math.cos(lat1 * Math.PI / 180) *
Math.cos(lat2 * Math.PI / 180) *
Math.sin(dLon / 2) ** 2

return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function delay(ms) {
return new Promise(resolve => setTimeout(resolve, ms))
}

// =======================
// API
// =======================
app.get("/", (req, res) => {
res.send("Backend running")
})

app.get("/stops", (req, res) => {
res.json(stopsCache)
})

app.get("/arrivals/:stopId", async (req, res) => {
    const requestedId = String(req.params.stopId)

    // Prefer exact public stop ID. A legacy boardId alias is accepted only
    // when it maps unambiguously to one stop.
    const stop = stopsById[requestedId] || stopsById[stopIdByBoardId[requestedId]]
    const upstreamStopId = String(stop?.id || requestedId)
    const fallbackBoardId = stop?.boardId || null

    try {
        // Wait for the upstream response on a cache miss/stale entry.
        // Concurrent callers for the same boardId share one upstream request.
        const departures = await enqueue(upstreamStopId, false, fallbackBoardId)
        return res.json(departures)
    } catch (e) {
        // Do not disguise an upstream failure as a valid empty-arrivals result.
        return res.status(502).json({
            error: "Неуспешно зареждане на пристигащите от LiveTransport",
            stopId: upstreamStopId,
            fallbackBoardId,
            details: e.message
        })
    }
})

app.get("/vehicles", (req, res) => {
    // V1 returns only the Stara Zagora city fleet: buses (3/*) and
    // trolleybuses (11/*), based on the upstream /models catalogue.
    res.json(vehiclesCache.filter(isStaraZagoraCityVehicle))
})

app.get("/vehicles/diagnostic", (req, res) => {
    const cityVehicles = vehiclesCache.filter(isStaraZagoraCityVehicle);
    const bdzInCache = vehiclesCache.filter(isBdzVehicle).length;
    res.json({
        wsConnected: isWSConnected,
        cacheTotal: vehiclesCache.length,
        cityVehicles: cityVehicles.length,
        bdzInCache,
        busVehicles: cityVehicles.filter(v => vehicleKey(v).startsWith("3/")).length,
        trolleybusVehicles: cityVehicles.filter(v => vehicleKey(v).startsWith("11/")).length,
        feed: vehicleFeedDiagnostics,
        sampleCityVehicles: cityVehicles.slice(0, 5).map(vehicle => ({
            id: vehicleKey(vehicle),
            gps: vehiclePosition(vehicle),
            raw: vehicle
        }))
    });
})

app.get("/health", (req, res) => {
    res.json({
        ok: true,
        wsConnected: isWSConnected,
        vehicleCount: vehiclesCache.length,
        stopCount: stopsCache.length,
        lineKeyCount: Object.keys(linesById).length,
        arrivalsCached: Object.keys(arrivalsCache).length,
        timestamp: new Date().toISOString()
    })
})
app.get("/routes", (req, res) => {
res.json(routes)
})

app.get("/routesHtml", (req, res) => {

const htmlRoutes = {}

for (const lineId in routes) {

const route = routes[lineId]

if (!route?.stops?.length) continue

let directionKey =
(route.stops[0]?.name || "route")
.toLowerCase()
.replace(/\s+/g, "_") +
"_" +
(route.stops[route.stops.length - 1]?.name || "route")
.toLowerCase()
.replace(/\s+/g, "_")

htmlRoutes[directionKey] = route.stops.map((s, index) => {

const lat =
s?.geo?.coords?.[0] || 0

const lon =
s?.geo?.coords?.[1] || 0

return {

name: s.name || "Спирка",

lat: lat,

lon: lon,

a: String(s.id)
}
})
}

res.json(htmlRoutes)
})


// =======================
// LIVE TRACKING (FIXED)
// =======================
app.get("/liveTracking", async (req, res) => {

const tripId = req.query.tripId
    const requestedVehicleId = req.query.vehicleId

    if (!tripId && !requestedVehicleId) {
        return res.json({
            error: "Missing tripId or vehicleId"
        })
    }

try {

        let vehicleId =
            requestedVehicleId ||
            lockedVehicles[tripId]

let arrivalData = null

        // ==========================================
        // 🔥 ако е избрано превозно средство
        // директно го намираме по vehicle ID
        // ==========================================

        if (requestedVehicleId) {
            for (const stopId in arrivalsCache) {

                for (const rawArrival of arrivalsCache[stopId]) {
                    const a = normalizeArrival(rawArrival);
                    if (!a) continue;
                    if (a.vehicleId && a.vehicleId.split("/").pop() === requestedVehicleId) {

                        arrivalData = a

                        vehicleId = a.vehicleId

                        break
                    }
                }

                if (vehicleId) break
            }
        }

        // ==========================================
        // старият механизъм по tripId остава
        // ==========================================

        if (!vehicleId && tripId) {

            for (const stopId in arrivalsCache) {

                for (const rawArrival of arrivalsCache[stopId]) {
                    const a = normalizeArrival(rawArrival);
                    if (!a) continue;
                    if (a.tripId === tripId) {

                        arrivalData = a

                        if (a.vehicleId) {

                            vehicleId = a.vehicleId

                            lockedVehicles[tripId] =
                                vehicleId
                        }

                        break
                    }
                }

                if (arrivalData) break
            }
        }

        if (!vehicleId) {

            return res.json({
                error: "Vehicle not found yet"
            })
        }

for (const stopId in arrivalsCache) {
for (const rawArrival of arrivalsCache[stopId]) {
const a = normalizeArrival(rawArrival);
if (!a) continue;
if (a.tripId === tripId) {
arrivalData = a

if (!vehicleId && a.vehicleId) {
vehicleId = a.vehicleId
lockedVehicles[tripId] = vehicleId
}

break
}
}
if (arrivalData) break
}

if (!vehicleId) {
return res.json({ error: "Vehicle not found yet" })
}

const clean = vehicleId.split("/").pop()

const vehicleList = Array.isArray(vehiclesCache)
? vehiclesCache
: Object.values(vehiclesCache || {})

const vehicle = vehicleList.find(v =>
vehicleKey(v).split("/").pop() === clean
)

let lat, lon
const position = vehicle ? vehiclePosition(vehicle) : null

if (position) {
lat = position.lat
lon = position.lon
lastKnownPositions[vehicleId] = { lat, lon }
} else {
const last = lastKnownPositions[vehicleId]
if (!last) return res.json({ error: "Vehicle position not found" })

lat = last.lat
lon = last.lon
}

const now = Date.now()
let speed = 0

if (speedCache[vehicleId]) {
const prev = speedCache[vehicleId]

const dist = distance(prev.lat, prev.lon, lat, lon)
const time = (now - prev.time) / 1000

speed = time > 0 ? dist / time : 0
}

speedCache[vehicleId] = { lat, lon, time: now }

// ETA is calculated after we know the actual next stop.
let eta = 0
let etaTime = now

const tripData = await getTripSafe(vehicleId)
if (!tripData) console.log("Trip details not available for", vehicleId)

// =======================
// ✅ FIX ЛИНИЯ (94 вместо 22)
// =======================
let rawLineId =
tripData?.trip?.lineId ||
arrivalData?.lineId ||
""

const lineNumber =
linesById[rawLineId]?.name || rawLineId

const destination =
tripData?.trip?.destination?.bg ||
tripData?.destination?.bg ||
arrivalData?.destination?.bg ||
"unknown"

const directionKey = `${lineNumber}_${destination}`

// =======================
// =======================
// ✅ SAVE ROUTE ПРАВИЛНО
// =======================
if (tripData?.trip && lineNumber) {

const newStops =
(tripData.trip.stops || []).map(s => {

const full = stopsById[s.id]

return {

id: s.id,

name:
full?.name?.bg ||
full?.name ||
s.name ||
"Спирка",

geo: full?.geo,

scheduledTime: s.scheduled || 0

}
})

if (
!routes[directionKey] ||
!routes[directionKey].stops ||
newStops.length > routes[directionKey].stops.length
) {



routes[directionKey] = {
shape: String(tripData.trip.shape || ""),
stops: newStops
}

console.log("💾 ЗАПИСАНА ЛИНИЯ:", directionKey)

fs.writeFileSync(
"routes.json",
JSON.stringify(routes, null, 2)
)
}
}



let route = routes[directionKey] || null
console.log("directionKey =", directionKey)
console.log("route first =", route?.stops?.[0]?.name)
console.log("route last =", route?.stops?.at(-1)?.name)
// =======================
// ✅ NEXT STOP FIX (важно)
// =======================
let nextStop = null
let nextStopIndex = -1

if (route?.stops?.length) {

// Progress belongs to the selected trip, not only to the vehicle.
// This prevents an old route from being reused when the same bus
// starts another trip/line.
const progressKey = `${vehicleId}:${tripId}`
let progress = vehicleProgress.get(progressKey)

// First start: choose the stop nearest to the vehicle.
if (!progress) {

let nearestIndex = 0
let nearestDistance = Infinity

for (let i = 0; i < route.stops.length; i++) {

const stop = route.stops[i]

if (!stop?.geo?.coords) continue

const d = distance(
lat,
lon,
stop.geo.coords[0],
stop.geo.coords[1]
)

if (d < nearestDistance) {
nearestDistance = d
nearestIndex = i
}
}

progress = {
currentIndex: nearestIndex,
reachedCurrentStop: nearestDistance <= 20
}

} else {

const current = route.stops[progress.currentIndex]

if (current?.geo?.coords) {

const currentDistance = distance(
lat,
lon,
current.geo.coords[0],
current.geo.coords[1]
)

// The bus has reached the current stop.
if (currentDistance <= 20) {
progress.reachedCurrentStop = true
}

// Only after the bus has actually reached the stop and
// then moved more than 20 m away do we advance.
if (
progress.reachedCurrentStop &&
currentDistance > 20 &&
progress.currentIndex < route.stops.length - 1
) {
progress.currentIndex++
progress.reachedCurrentStop = false
}
}
}

vehicleProgress.set(progressKey, progress)

nextStopIndex = progress.currentIndex
nextStop = route.stops[nextStopIndex]

// Real ETA to the actual next stop.
if (nextStop?.geo?.coords) {

const distanceToNext = distance(
lat,
lon,
nextStop.geo.coords[0],
nextStop.geo.coords[1]
)

if (distanceToNext <= 20) {

eta = 0
etaTime = now

} else if (speed > 0.5) {

const etaSeconds = distanceToNext / speed
eta = Math.max(1, Math.round(etaSeconds / 60))
etaTime = now + Math.round(etaSeconds * 1000)

} else {

const scheduled = Number(nextStop.scheduledTime || 0)
const expected = scheduled > 0
? scheduled + (tripData?.delay ?? 0)
: 0

if (expected > now) {
eta = Math.max(
1,
Math.round((expected - now) / 60000)
)
etaTime = expected
} else {
eta = 0
etaTime = now
}
}
}
}

return res.json({
vehicleId,
lat,
lon,
eta,

scheduledStart:
tripData?.time?.scheduled || 0,

actualStart:
tripData?.time?.actual || 0,

direction:
tripData?.trip?.headsign ||
tripData?.trip?.direction ||
arrivalData?.destination?.bg ||
"",

nextStop: nextStop?.name || null,
nextStopIndex,
etaTime,

delay: tripData?.delay ?? 0,

lineId: lineNumber,

stops:
route?.stops?.length
? route.stops
: (tripData?.trip?.stops || []).map(s => {

const full = stopsById[s.id]

return {

id: s.id,

name:
full?.name?.bg ||
full?.name ||
s.name,

geo: full?.geo,

scheduledTime: s.scheduled || 0
}

}),

shape: route?.shape || []

})

} catch (e) {
console.log("Live error:", e.message)
res.json({ error: "Internal error" })
}
})
// =======================
// START
// =======================
app.listen(PORT, () => {
console.log("Server running on port " + PORT)
})

async function startServer() {
await loadStops()


processQueue()
connectWS()

setInterval(loadArrivals, 5000)
setInterval(loadStops, 5 * 60 * 1000)


}

startServer()