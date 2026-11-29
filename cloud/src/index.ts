import { makeFeatures, predict, type ErrorSample, type ModelContext, type Observation, type PredictionResult } from "./inference";
import { trainLocalFromExamples, type LearnedModel, type TrainingExample } from "./trainer";

interface Env {
  DB: D1Database;
  LOCATION_ID: string;
  TIMEZONE: string;
  LATITUDE: string;
  LONGITUDE: string;
  SYNC_KEY?: string;
}
type DbRow = Record<string, unknown>;

const HOURLY_FIELDS = [
  "temperature_2m", "relative_humidity_2m", "dew_point_2m", "precipitation", "rain", "snowfall",
  "weather_code", "cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high",
  "pressure_msl", "wind_speed_10m", "wind_gusts_10m", "shortwave_radiation"
];
const MODEL_VERSION = "templearn-cloud-62-v3-staged";
const HOUR = 3600;
const MAX_EXAMPLES = 4000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,x-templearn-key"
    }
  });
}
function authorized(request: Request, env: Env): boolean {
  return !!env.SYNC_KEY && request.headers.get("x-templearn-key") === env.SYNC_KEY;
}
function iso(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

/**
 * Match Kotlin Instant.atZone(timezone).truncatedTo(HOURS).plusHours(1).
 * We derive the active offset from the current instant, so non-whole-hour zones
 * and DST gaps/overlaps retain the same elapsed-hour behaviour as ZonedDateTime.
 */
function localHourFloorTimestampSec(timestampSec: number, timezone: string): number {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23"
    });
  } catch {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23"
    });
  }
  const fields = Object.fromEntries(
    formatter.formatToParts(new Date(timestampSec * 1000))
      .filter(part => part.type !== "literal")
      .map(part => [part.type, Number(part.value)])
  ) as Record<string, number>;
  const wallCurrentSec = Date.UTC(
    fields.year, fields.month - 1, fields.day,
    fields.hour, fields.minute, fields.second
  ) / 1000;
  const offsetSec = wallCurrentSec - timestampSec;
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour) / 1000 - offsetSec;
}
function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parseObservation(value: unknown): Observation | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const timestampSec = finiteNumber(row.timestampSec);
  const temperatureC = finiteNumber(row.temperatureC);
  if (timestampSec === null || temperatureC === null) return null;
  const optional = (key: string) => finiteNumber(row[key]);
  return {
    timestampSec, temperatureC,
    dewPointC: optional("dewPointC"), windSpeedKmh: optional("windSpeedKmh"),
    windGustKmh: optional("windGustKmh"), pressureHpa: optional("pressureHpa"),
    humidityPct: optional("humidityPct"), cloudCoverPct: optional("cloudCoverPct"),
    precipitationMm: optional("precipitationMm"), solarRadiationWm2: optional("solarRadiationWm2"),
    cloudLowPct: optional("cloudLowPct"), cloudMidPct: optional("cloudMidPct"),
    cloudHighPct: optional("cloudHighPct"), windDirectionDeg: optional("windDirectionDeg"),
    soilTemperatureC: optional("soilTemperatureC"), soilMoisture01cm: optional("soilMoisture01cm"),
    vaporPressureDeficitKpa: optional("vaporPressureDeficitKpa"),
    surfacePressureHpa: optional("surfacePressureHpa"), rainMm: optional("rainMm"),
    showersMm: optional("showersMm"), snowfallCm: optional("snowfallCm"),
    weatherCode: optional("weatherCode"), visibilityM: optional("visibilityM"),
    evapotranspirationMm: optional("evapotranspirationMm"), et0Mm: optional("et0Mm"),
    uvIndex: optional("uvIndex"), uvIndexClearSky: optional("uvIndexClearSky"),
    wetBulbTemperatureC: optional("wetBulbTemperatureC"), apparentTemperatureC: optional("apparentTemperatureC"),
    solarRadiationInstantWm2: optional("solarRadiationInstantWm2"), snowDepthM: optional("snowDepthM"),
    directRadiationWm2: optional("directRadiationWm2"), diffuseRadiationWm2: optional("diffuseRadiationWm2"),
    boundaryLayerHeightM: optional("boundaryLayerHeightM"), windSpeed100mKmh: optional("windSpeed100mKmh"),
    windDirection100mDeg: optional("windDirection100mDeg"), soilMoisture0To7cm: optional("soilMoisture0To7cm")
  };
}
function parsePayload(value: unknown): Observation | null {
  try { return parseObservation(JSON.parse(String(value))); } catch { return null; }
}
function contextFromProfile(body: any): ModelContext {
  return {
    latitude: finiteNumber(body?.latitude),
    longitude: finiteNumber(body?.longitude),
    elevationM: finiteNumber(body?.elevationM)
  };
}

async function ensureColumn(env: Env, table: string, column: string, declaration: string): Promise<void> {
  const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all<DbRow>();
  if (!(info.results || []).some(row => String(row.name) === column)) {
    await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`).run();
  }
}

async function ensureSchema(env: Env): Promise<void> {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS forecast_vintages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    target_time TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'templearn-algorithm',
    payload_json TEXT NOT NULL,
    UNIQUE(location_id, issued_at, target_time)
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_forecast_location_target ON forecast_vintages(location_id,target_time)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_forecast_location_issued ON forecast_vintages(location_id,issued_at)").run();

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_model_state (
    location_id TEXT PRIMARY KEY NOT NULL,
    weights_json TEXT NOT NULL,
    observations_json TEXT NOT NULL,
    feedback_json TEXT NOT NULL,
    context_json TEXT NOT NULL,
    timezone TEXT NOT NULL,
    model_version TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`).run();
  for (const [column, declaration] of [
    ["training_examples", "INTEGER NOT NULL DEFAULT 0"],
    ["validation_mae_c", "REAL"],
    ["validation_bias_c", "REAL"],
    ["validation_examples", "INTEGER NOT NULL DEFAULT 0"],
    ["trained_at_sec", "INTEGER NOT NULL DEFAULT 0"],
    ["training_start_sec", "INTEGER NOT NULL DEFAULT 0"],
    ["training_end_sec", "INTEGER NOT NULL DEFAULT 0"],
    ["trained_location_count", "INTEGER NOT NULL DEFAULT 1"],
    ["last_trained_through_sec", "INTEGER NOT NULL DEFAULT 0"],
    ["training_run_id", "TEXT"],
    ["dataset_fingerprint", "TEXT"],
    ["model_fingerprint", "TEXT"],
    ["trained_presentations", "INTEGER NOT NULL DEFAULT 0"],
    ["epochs_completed", "INTEGER NOT NULL DEFAULT 0"]
  ]) await ensureColumn(env, "cloud_model_state", column, declaration);

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_observations (
    location_id TEXT NOT NULL,
    timestamp_sec INTEGER NOT NULL,
    temperature_c REAL NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY(location_id,timestamp_sec)
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_cloud_observations_time ON cloud_observations(location_id,timestamp_sec)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_observation_counts (
    location_id TEXT PRIMARY KEY NOT NULL,
    observation_count INTEGER NOT NULL DEFAULT 0
  )`).run();

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_verified_forecasts (
    forecast_id INTEGER PRIMARY KEY,
    location_id TEXT NOT NULL,
    target_timestamp_sec INTEGER NOT NULL,
    predicted_temp_c REAL NOT NULL,
    actual_temp_c REAL NOT NULL,
    local_hour INTEGER NOT NULL,
    temperature_trend_c REAL NOT NULL,
    cloud_cover_pct REAL,
    solar_radiation_wm2 REAL,
    weather_code INTEGER,
    error_c REAL NOT NULL,
    verification_method TEXT NOT NULL DEFAULT 'LIVE',
    verified_at TEXT NOT NULL
  )`).run();
  await ensureColumn(env, "cloud_verified_forecasts", "verification_method", "TEXT NOT NULL DEFAULT 'LIVE'");
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_cloud_verified_time ON cloud_verified_forecasts(location_id,target_timestamp_sec)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_imported_feedback (
    location_id TEXT NOT NULL,
    target_timestamp_sec INTEGER NOT NULL,
    predicted_temp_c REAL NOT NULL,
    actual_temp_c REAL NOT NULL,
    local_hour INTEGER NOT NULL,
    temperature_trend_c REAL NOT NULL,
    cloud_cover_pct REAL,
    solar_radiation_wm2 REAL,
    weather_code INTEGER,
    PRIMARY KEY(location_id,target_timestamp_sec)
  )`).run();

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_bootstrap_state (
    location_id TEXT PRIMARY KEY NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,
    expected_rows INTEGER NOT NULL DEFAULT 0,
    uploaded_rows INTEGER NOT NULL DEFAULT 0,
    last_uploaded_timestamp_sec INTEGER NOT NULL DEFAULT 0,
    expected_feedback INTEGER NOT NULL DEFAULT 0,
    uploaded_feedback INTEGER NOT NULL DEFAULT 0,
    last_uploaded_feedback_timestamp_sec INTEGER NOT NULL DEFAULT 0,
    feedback_complete INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    completed_at TEXT
  )`).run();
  for (const [column, declaration] of [
    ["expected_feedback", "INTEGER NOT NULL DEFAULT 0"],
    ["uploaded_feedback", "INTEGER NOT NULL DEFAULT 0"],
    ["last_uploaded_feedback_timestamp_sec", "INTEGER NOT NULL DEFAULT 0"],
    ["feedback_complete", "INTEGER NOT NULL DEFAULT 0"]
  ]) await ensureColumn(env,"cloud_bootstrap_state",column,declaration);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_learning_state (
    location_id TEXT PRIMARY KEY NOT NULL,
    last_replay_target_sec INTEGER NOT NULL DEFAULT 0
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_locations (
    location_id TEXT PRIMARY KEY NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    elevation_m REAL,
    timezone TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_training_state (
    location_id TEXT PRIMARY KEY NOT NULL,
    phase TEXT NOT NULL,
    cursor_sec INTEGER NOT NULL DEFAULT 0,
    row_index INTEGER NOT NULL DEFAULT 0,
    stride INTEGER NOT NULL DEFAULT 4,
    source_end_sec INTEGER NOT NULL DEFAULT 0,
    observation_start_sec INTEGER NOT NULL DEFAULT 0,
    carry_json TEXT NOT NULL DEFAULT '[]',
    prepared_count INTEGER NOT NULL DEFAULT 0,
    target_sum REAL NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 0,
    example_offset INTEGER NOT NULL DEFAULT 0,
    weights_json TEXT,
    validation_abs_sum REAL NOT NULL DEFAULT 0,
    validation_error_sum REAL NOT NULL DEFAULT 0,
    validation_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_training_examples (
    location_id TEXT NOT NULL,
    example_index INTEGER NOT NULL,
    target_timestamp_sec INTEGER NOT NULL,
    features_json TEXT NOT NULL,
    target_normalized REAL NOT NULL,
    actual_c REAL NOT NULL,
    PRIMARY KEY(location_id,example_index),
    UNIQUE(location_id,target_timestamp_sec)
  )`).run();

  for (const [column, declaration] of [
    ["run_id", "TEXT"],
    ["dataset_hash", "TEXT NOT NULL DEFAULT ''"],
    ["trained_presentations", "INTEGER NOT NULL DEFAULT 0"]
  ]) await ensureColumn(env, "cloud_training_state", column, declaration);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_training_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    location_id TEXT NOT NULL,
    model_version TEXT NOT NULL,
    status TEXT NOT NULL,
    snapshot_start_sec INTEGER NOT NULL,
    snapshot_end_sec INTEGER NOT NULL,
    source_observation_count INTEGER NOT NULL,
    sampling_stride INTEGER NOT NULL,
    prepared_examples INTEGER NOT NULL DEFAULT 0,
    training_examples INTEGER NOT NULL DEFAULT 0,
    validation_examples INTEGER NOT NULL DEFAULT 0,
    epochs_required INTEGER NOT NULL,
    epochs_completed INTEGER NOT NULL DEFAULT 0,
    trained_presentations INTEGER NOT NULL DEFAULT 0,
    dataset_fingerprint TEXT,
    model_fingerprint TEXT,
    validation_mae_c REAL,
    validation_bias_c REAL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_cloud_training_runs_location ON cloud_training_runs(location_id,started_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_job_leases (
    location_id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    lease_until_sec INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_online_learning_log (
    location_id TEXT NOT NULL,
    from_timestamp_sec INTEGER NOT NULL,
    to_timestamp_sec INTEGER NOT NULL,
    observations_processed INTEGER NOT NULL,
    examples_learned INTEGER NOT NULL,
    model_version TEXT NOT NULL,
    before_model_fingerprint TEXT NOT NULL,
    after_model_fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(location_id,from_timestamp_sec),
    CHECK(to_timestamp_sec > from_timestamp_sec)
  )`).run();
  await ensureColumn(env, "cloud_training_examples", "run_id", "TEXT");
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cloud_recovery_state (
    location_id TEXT PRIMARY KEY NOT NULL,
    cursor_sec INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`).run();
}

async function getLocation(env: Env, locationId: string): Promise<{ context: ModelContext; timezone: string }> {
  const row = await env.DB.prepare("SELECT latitude,longitude,elevation_m,timezone FROM cloud_locations WHERE location_id=?")
    .bind(locationId).first<DbRow>();
  if (!row) return {
    context: { latitude: Number(env.LATITUDE), longitude: Number(env.LONGITUDE), elevationM: null },
    timezone: env.TIMEZONE
  };
  return {
    context: {
      latitude: Number(row.latitude), longitude: Number(row.longitude),
      elevationM: row.elevation_m == null ? null : Number(row.elevation_m)
    },
    timezone: String(row.timezone || env.TIMEZONE)
  };
}
async function bootstrapState(env: Env, locationId: string): Promise<DbRow | null> {
  return env.DB.prepare("SELECT complete,expected_rows,uploaded_rows,last_uploaded_timestamp_sec,expected_feedback,uploaded_feedback,last_uploaded_feedback_timestamp_sec,feedback_complete,started_at,completed_at FROM cloud_bootstrap_state WHERE location_id=?")
    .bind(locationId).first<DbRow>();
}

async function getObservationCount(env: Env, locationId: string): Promise<number> {
  const cached = await env.DB.prepare(
    "SELECT observation_count FROM cloud_observation_counts WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  if (cached) return Number(cached.observation_count || 0);

  // Seed the counter once for databases created before this optimisation.
  const result = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM cloud_observations WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  const count = Number(result?.count || 0);
  await env.DB.prepare(`INSERT OR IGNORE INTO cloud_observation_counts(location_id,observation_count)
    VALUES(?,?)`).bind(locationId,count).run();
  const seeded = await env.DB.prepare(
    "SELECT observation_count FROM cloud_observation_counts WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  return Number(seeded?.observation_count ?? count);
}

async function insertObservations(env: Env, locationId: string, observations: Observation[]): Promise<number> {
  if (!observations.length) return 0;
  // Seed once before any writes so a legacy database's existing rows are included.
  await getObservationCount(env,locationId);
  let inserted = 0;
  const statements = observations.map(row => env.DB.prepare(
    "INSERT OR IGNORE INTO cloud_observations (location_id,timestamp_sec,temperature_c,payload_json) VALUES (?,?,?,?)"
  ).bind(locationId, row.timestampSec, row.temperatureC, JSON.stringify(row)));
  // D1 batches stay deliberately small; this also keeps each transaction safely bounded.
  for (let offset = 0; offset < statements.length; offset += 100) {
    const results = await env.DB.batch(statements.slice(offset, offset + 100));
    for (const result of results) inserted += Number(result.meta?.changes || 0);
  }
  if (inserted > 0) {
    await env.DB.prepare(`UPDATE cloud_observation_counts SET observation_count=observation_count+?
      WHERE location_id=?`).bind(inserted,locationId).run();
  }
  return inserted;
}
function readApiValue(hourly: Record<string, unknown>, key: string, index: number): number | null {
  const values = hourly[key];
  if (!Array.isArray(values)) return null;
  return finiteNumber(values[index]);
}

/**
 * The app's live feed is deliberately the same Open-Meteo Best Match feed:
 * only completed past hours are retained, never forecast-hour temperatures.
 * INSERT OR IGNORE keeps the historical archive's existing overlap untouched.
 */
async function fetchPastObservations(env: Env, locationId: string, issuedSec: number): Promise<{ rows: Observation[]; inserted: number }> {
  const location = await getLocation(env, locationId);
  const params = new URLSearchParams({
    latitude: String(location.context.latitude ?? env.LATITUDE),
    longitude: String(location.context.longitude ?? env.LONGITUDE),
    hourly: HOURLY_FIELDS.join(","),
    timezone: location.timezone,
    past_hours: "96",
    forecast_hours: "0",
    timeformat: "unixtime",
    temperature_unit: "celsius",
    wind_speed_unit: "kmh",
    precipitation_unit: "mm",
    models: "best_match"
  });
  const response = await fetch("https://api.open-meteo.com/v1/forecast?" + params.toString(), {
    headers: { accept: "application/json", "user-agent": "TempLearn-Cloud/2.0" }
  });
  if (!response.ok) throw new Error("Open-Meteo 96-hour past-input request failed: HTTP " + response.status);
  const payload = await response.json() as { hourly?: Record<string, unknown> };
  const hourly = payload.hourly;
  if (!hourly || !Array.isArray(hourly.time)) throw new Error("Open-Meteo response has no hourly history");
  const times = hourly.time as unknown[];
  const completedBeforeSec = localHourFloorTimestampSec(issuedSec, location.timezone);
  const rows: Observation[] = [];
  for (let index = 0; index < times.length; index++) {
    const timestampSec = finiteNumber(times[index]);
    const temperatureC = readApiValue(hourly, "temperature_2m", index);
    if (timestampSec === null || timestampSec >= completedBeforeSec || temperatureC === null) continue;
    rows.push({
      timestampSec, temperatureC,
      humidityPct: readApiValue(hourly, "relative_humidity_2m", index),
      dewPointC: readApiValue(hourly, "dew_point_2m", index),
      precipitationMm: readApiValue(hourly, "precipitation", index),
      rainMm: readApiValue(hourly, "rain", index),
      snowfallCm: readApiValue(hourly, "snowfall", index),
      weatherCode: readApiValue(hourly, "weather_code", index),
      cloudCoverPct: readApiValue(hourly, "cloud_cover", index),
      cloudLowPct: readApiValue(hourly, "cloud_cover_low", index),
      cloudMidPct: readApiValue(hourly, "cloud_cover_mid", index),
      cloudHighPct: readApiValue(hourly, "cloud_cover_high", index),
      pressureHpa: readApiValue(hourly, "pressure_msl", index),
      windSpeedKmh: readApiValue(hourly, "wind_speed_10m", index),
      windGustKmh: readApiValue(hourly, "wind_gusts_10m", index),
      solarRadiationWm2: readApiValue(hourly, "shortwave_radiation", index)
    });
  }
  rows.sort((a, b) => a.timestampSec - b.timestampSec);
  if (rows.length < 3) throw new Error("Fewer than three completed hourly readings were returned by Open-Meteo");
  const inserted = await insertObservations(env, locationId, rows);
  return { rows, inserted };
}


function localDateString(timestampSec: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(timestampSec * 1000));
  const values = Object.fromEntries(parts.filter(x => x.type !== "literal").map(x => [x.type, x.value])) as Record<string,string>;
  return values.year + "-" + values.month + "-" + values.day;
}

/**
 * Recover the older part of a trailing outage using Open-Meteo's Historical
 * Weather API. The cursor advances in bounded seven-day windows and is stored
 * in D1, so an interruption never restarts the full gap.
 */
async function recoverOlderGap(
  env: Env, locationId: string, nowSec: number
): Promise<{ inserted: number; fromSec: number; toSec: number; complete: boolean }> {
  const location = await getLocation(env,locationId);
  const cutoffSec = localHourFloorTimestampSec(nowSec,location.timezone) - 96 * HOUR;
  let recovery = await env.DB.prepare(
    "SELECT cursor_sec FROM cloud_recovery_state WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  if (!recovery) {
    const latest = await env.DB.prepare(
      "SELECT MAX(timestamp_sec) AS latest FROM cloud_observations WHERE location_id=?"
    ).bind(locationId).first<DbRow>();
    const initialCursor = Number(latest?.latest || 0);
    await env.DB.prepare(`INSERT OR IGNORE INTO cloud_recovery_state(location_id,cursor_sec,updated_at)
      VALUES(?,?,?)`).bind(locationId,initialCursor,new Date().toISOString()).run();
    recovery = {cursor_sec:initialCursor};
  }
  let cursorSec = Number(recovery.cursor_sec || 0);
  // The normal 96-hour feed may already have filled the next boundary hour
  // since the previous recovery run. Skip over that known-good overlap instead
  // of repeatedly requesting it from the archive endpoint.
  const knownThrough = await env.DB.prepare(`SELECT MAX(timestamp_sec) AS latest
    FROM cloud_observations WHERE location_id=? AND timestamp_sec<=?`)
    .bind(locationId,cutoffSec).first<DbRow>();
  const knownTimestamp = Number(knownThrough?.latest || 0);
  if (knownTimestamp > cursorSec) {
    cursorSec = knownTimestamp;
    await env.DB.prepare("UPDATE cloud_recovery_state SET cursor_sec=?,updated_at=? WHERE location_id=?")
      .bind(cursorSec,new Date().toISOString(),locationId).run();
  }
  if (!cursorSec || cursorSec >= cutoffSec) {
    return {inserted:0,fromSec:cursorSec,toSec:cursorSec,complete:true};
  }

  const fromSec = cursorSec + HOUR;
  const toSec = Math.min(fromSec + 6 * 24 * HOUR,cutoffSec);
  const params = new URLSearchParams({
    latitude:String(location.context.latitude ?? env.LATITUDE),
    longitude:String(location.context.longitude ?? env.LONGITUDE),
    start_date:localDateString(fromSec,location.timezone),
    end_date:localDateString(toSec,location.timezone),
    hourly:HOURLY_FIELDS.join(","),
    timezone:location.timezone,
    timeformat:"unixtime",
    temperature_unit:"celsius",
    wind_speed_unit:"kmh",
    precipitation_unit:"mm"
  });
  const response = await fetch("https://archive-api.open-meteo.com/v1/archive?" + params.toString(),{
    headers:{accept:"application/json","user-agent":"TempLearn-Cloud/3.0"}
  });
  if (!response.ok) throw new Error("Open-Meteo archive recovery failed: HTTP " + response.status);
  const payload = await response.json() as {hourly?:Record<string,unknown>};
  const hourly = payload.hourly;
  if (!hourly || !Array.isArray(hourly.time)) {
    throw new Error("Open-Meteo archive response has no hourly history");
  }

  const times = hourly.time as unknown[];
  const rows: Observation[] = [];
  for (let index=0; index<times.length; index++) {
    const timestampSec = finiteNumber(times[index]);
    const temperatureC = readApiValue(hourly,"temperature_2m",index);
    if (timestampSec === null || timestampSec <= cursorSec || timestampSec > toSec ||
        timestampSec >= cutoffSec || temperatureC === null) continue;
    rows.push({
      timestampSec,temperatureC,
      humidityPct:readApiValue(hourly,"relative_humidity_2m",index),
      dewPointC:readApiValue(hourly,"dew_point_2m",index),
      precipitationMm:readApiValue(hourly,"precipitation",index),
      rainMm:readApiValue(hourly,"rain",index),
      snowfallCm:readApiValue(hourly,"snowfall",index),
      weatherCode:readApiValue(hourly,"weather_code",index),
      cloudCoverPct:readApiValue(hourly,"cloud_cover",index),
      cloudLowPct:readApiValue(hourly,"cloud_cover_low",index),
      cloudMidPct:readApiValue(hourly,"cloud_cover_mid",index),
      cloudHighPct:readApiValue(hourly,"cloud_cover_high",index),
      pressureHpa:readApiValue(hourly,"pressure_msl",index),
      windSpeedKmh:readApiValue(hourly,"wind_speed_10m",index),
      windGustKmh:readApiValue(hourly,"wind_gusts_10m",index),
      solarRadiationWm2:readApiValue(hourly,"shortwave_radiation",index)
    });
  }
  const inserted = rows.length ? await insertObservations(env,locationId,rows) : 0;
  // Advance even when the provider has no value for part of the requested range.
  await env.DB.prepare(`UPDATE cloud_recovery_state SET cursor_sec=?,updated_at=? WHERE location_id=?`)
    .bind(toSec,new Date().toISOString(),locationId).run();
  return {inserted,fromSec,toSec,complete:toSec>=cutoffSec};
}

async function loadTrainingExamples(
  env: Env,
  locationId: string,
  timezone: string,
  context: ModelContext,
  beforeTimestampSec?: number
): Promise<{ examples: TrainingExample[]; startSec: number; endSec: number; observationCount: number }> {
  // Match Android's getAllReadingsByLocation() sampling: retain four-row windows
  // at a stride of max(4, ceil(observationCount / 4000)), then make one target
  // example from each four-consecutive-hour window.
  const base = await env.DB.prepare(
    "SELECT COUNT(*) AS count,MIN(timestamp_sec) AS first_ts,MAX(timestamp_sec) AS last_ts FROM cloud_observations WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  const observationCount = Number(base?.count || 0);
  if (observationCount < 4) return { examples: [], startSec: Number(base?.first_ts || 0), endSec: Number(base?.last_ts || 0), observationCount };
  // Rank the COMPLETE history before applying a replay cutoff. Android's sampler
  // chooses four-hour windows by absolute history index, then replay filters those
  // selected readings to pre-cutoff times. This preserves the same sampling schedule.
  const sql = `
    WITH ranked AS (
      SELECT timestamp_sec,payload_json,
        ROW_NUMBER() OVER (ORDER BY timestamp_sec ASC) AS row_num
      FROM cloud_observations
      WHERE location_id=?
    ),
    sequenced AS (
      SELECT timestamp_sec,payload_json,row_num,
        LAG(timestamp_sec,1) OVER (ORDER BY row_num) AS p1_ts,
        LAG(payload_json,1) OVER (ORDER BY row_num) AS p1_json,
        LAG(timestamp_sec,2) OVER (ORDER BY row_num) AS p2_ts,
        LAG(payload_json,2) OVER (ORDER BY row_num) AS p2_json,
        LAG(timestamp_sec,3) OVER (ORDER BY row_num) AS p3_ts,
        LAG(payload_json,3) OVER (ORDER BY row_num) AS p3_json
      FROM ranked
    )
    SELECT timestamp_sec,payload_json,p1_json,p2_json,p3_json
    FROM sequenced
    WHERE ((row_num - 1) % MAX(4,CAST((? + 3999) / 4000 AS INTEGER))) = 3
      AND timestamp_sec-p1_ts=3600 AND p1_ts-p2_ts=3600 AND p2_ts-p3_ts=3600
      AND (? IS NULL OR timestamp_sec < ?)
    ORDER BY timestamp_sec ASC
  `;
  const queryParams = [locationId, observationCount, beforeTimestampSec ?? null, beforeTimestampSec ?? null];
  const result = await env.DB.prepare(sql).bind(...queryParams).all<DbRow>();
  const examples: TrainingExample[] = [];
  for (const row of result.results || []) {
    const target = parsePayload(row.payload_json);
    const p1 = parsePayload(row.p1_json);
    const p2 = parsePayload(row.p2_json);
    const p3 = parsePayload(row.p3_json);
    if (!target || !p1 || !p2 || !p3) continue;
    examples.push({
      features: makeFeatures(target.timestampSec, [p1, p2, p3], timezone, context),
      targetNormalized: (target.temperatureC - 20) / 10,
      actualC: target.temperatureC
    });
  }
  const startSec = beforeTimestampSec == null
    ? Number(base?.first_ts || 0)
    : Number((await env.DB.prepare("SELECT MIN(timestamp_sec) AS value FROM cloud_observations WHERE location_id=? AND timestamp_sec<?")
      .bind(locationId, beforeTimestampSec).first<DbRow>())?.value || 0);
  const endSec = beforeTimestampSec == null
    ? Number(base?.last_ts || 0)
    : Number((await env.DB.prepare("SELECT MAX(timestamp_sec) AS value FROM cloud_observations WHERE location_id=? AND timestamp_sec<?")
      .bind(locationId, beforeTimestampSec).first<DbRow>())?.value || 0);
  return { examples, startSec, endSec, observationCount };
}

async function loadModel(env: Env, locationId: string): Promise<{ model: LearnedModel; context: ModelContext; timezone: string; modelVersion: string } | null> {
  const row = await env.DB.prepare("SELECT * FROM cloud_model_state WHERE location_id=?").bind(locationId).first<DbRow>();
  if (!row) return null;
  let weights: number[];
  try { weights = JSON.parse(String(row.weights_json)); } catch { return null; }
  if (!Array.isArray(weights) || weights.length !== 62 || !weights.every(x => typeof x === "number" && Number.isFinite(x))) return null;
  let context: ModelContext = {};
  try { context = JSON.parse(String(row.context_json)) as ModelContext; } catch { /* keep empty context */ }
  return {
    model: {
      weights,
      trainingExamples: Number(row.training_examples || 0),
      validationMaeC: row.validation_mae_c == null ? Number.NaN : Number(row.validation_mae_c),
      validationBiasC: row.validation_bias_c == null ? Number.NaN : Number(row.validation_bias_c),
      validationExamples: Number(row.validation_examples || 0),
      trainedAtSec: Number(row.trained_at_sec || 0),
      trainingStartSec: Number(row.training_start_sec || 0),
      trainingEndSec: Number(row.training_end_sec || 0),
      trainedLocationCount: Number(row.trained_location_count || 1),
      trainingPriorWeights: null
    },
    context,
    timezone: String(row.timezone || "UTC"),
    modelVersion: String(row.model_version || MODEL_VERSION)
  };
}

interface ModelSaveAudit {
  runId?: string;
  datasetFingerprint?: string;
  modelFingerprint?: string;
  trainedPresentations?: number;
  epochsCompleted?: number;
  extraStatements?: D1PreparedStatement[];
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
}

async function saveTrainedModel(
  env: Env, modelId: string, model: LearnedModel,
  location: { context: ModelContext; timezone: string }, lastTrainedThroughSec: number,
  audit: ModelSaveAudit = {}
): Promise<void> {
  const latest = modelId === SHARED_MODEL_KEY ? [] : await latestObservations(env,modelId,3);
  const modelWrite = env.DB.prepare(`INSERT INTO cloud_model_state
    (location_id,weights_json,observations_json,feedback_json,context_json,timezone,model_version,updated_at,
     training_examples,validation_mae_c,validation_bias_c,validation_examples,trained_at_sec,
     training_start_sec,training_end_sec,trained_location_count,last_trained_through_sec,
     training_run_id,dataset_fingerprint,model_fingerprint,trained_presentations,epochs_completed)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(location_id) DO UPDATE SET
     weights_json=excluded.weights_json,observations_json=excluded.observations_json,feedback_json='[]',
     context_json=excluded.context_json,timezone=excluded.timezone,model_version=excluded.model_version,
     updated_at=excluded.updated_at,training_examples=excluded.training_examples,
     validation_mae_c=excluded.validation_mae_c,validation_bias_c=excluded.validation_bias_c,
     validation_examples=excluded.validation_examples,trained_at_sec=excluded.trained_at_sec,
     training_start_sec=excluded.training_start_sec,training_end_sec=excluded.training_end_sec,
     trained_location_count=excluded.trained_location_count,last_trained_through_sec=excluded.last_trained_through_sec,
     training_run_id=COALESCE(excluded.training_run_id,cloud_model_state.training_run_id),
     dataset_fingerprint=COALESCE(excluded.dataset_fingerprint,cloud_model_state.dataset_fingerprint),
     model_fingerprint=COALESCE(excluded.model_fingerprint,cloud_model_state.model_fingerprint),
     trained_presentations=COALESCE(excluded.trained_presentations,cloud_model_state.trained_presentations),
     epochs_completed=COALESCE(excluded.epochs_completed,cloud_model_state.epochs_completed)`)
    .bind(modelId,JSON.stringify(model.weights),JSON.stringify(latest),JSON.stringify([]),JSON.stringify(location.context),
      location.timezone,MODEL_VERSION,new Date().toISOString(),model.trainingExamples,model.validationMaeC,
      model.validationBiasC,model.validationExamples,model.trainedAtSec,model.trainingStartSec,
      model.trainingEndSec,model.trainedLocationCount,lastTrainedThroughSec,audit.runId ?? null,
      audit.datasetFingerprint ?? null,audit.modelFingerprint ?? null,audit.trainedPresentations ?? null,
      audit.epochsCompleted ?? null);
  // D1 batches are atomic: the model and its completion/online-learning ledger
  // either move forward together or remain at the preceding checkpoint.
  await env.DB.batch([modelWrite,...(audit.extraStatements || [])]);
}

const SHARED_MODEL_KEY = "__templearn_shared_weather_model__";

function prepareSeriesExamples(
  training: { examples: TrainingExample[]; startSec: number; endSec: number }
): SeriesExamples | null {
  const examples = training.examples;
  if (examples.length < 8) return null;
  const split = Math.min(Math.max(Math.floor(examples.length * 0.8),1),examples.length-1);
  return {
    all: examples,
    training: examples.slice(0,split),
    validation: examples.slice(split),
    startSec: training.startSec,
    endSec: training.endSec
  };
}

/** Port of Android historical pretraining: local model regularised toward the model
 * trained on the other bootstrapped locations, plus a persistent shared geographic model.
 */
async function trainModel(env: Env, locationId: string, beforeTimestampSec?: number): Promise<LearnedModel | null> {
  const activeLocation = await getLocation(env,locationId);
  const activeTraining = await loadTrainingExamples(env,locationId,activeLocation.timezone,activeLocation.context,beforeTimestampSec);

  if (beforeTimestampSec != null) {
    return trainLocalFromExamples(
      activeTraining.examples,activeTraining.startSec,activeTraining.endSec,null,Math.floor(Date.now()/1000)
    );
  }

  const locations = await env.DB.prepare(`SELECT l.location_id FROM cloud_locations l
    INNER JOIN cloud_bootstrap_state b ON b.location_id=l.location_id
    WHERE b.complete=1 ORDER BY l.location_id ASC`).all<DbRow>();

  const preparedByLocation = new Map<string,SeriesExamples>();
  for (const row of locations.results || []) {
    const id = String(row.location_id);
    const loc = await getLocation(env,id);
    const data = id === locationId ? activeTraining :
      await loadTrainingExamples(env,id,loc.timezone,loc.context);
    const prepared = prepareSeriesExamples(data);
    if (prepared) preparedByLocation.set(id,prepared);
  }

  const activePrepared = preparedByLocation.get(locationId);
  if (!activePrepared) return null;

  const otherSeries = [...preparedByLocation.entries()]
    .filter(([id])=>id!==locationId).map(([,value])=>value);
  const prior = trainSharedFromSeriesExamples(otherSeries,Math.floor(Date.now()/1000));
  const model = trainLocalFromExamples(
    activePrepared.all,activePrepared.startSec,activePrepared.endSec,prior,Math.floor(Date.now()/1000)
  );
  if (!model) return null;

  // With a single bootstrapped location, the shared model's training set and
  // chronological split are identical to the local model. Reuse the result
  // instead of running the same 250-epoch fit a second time.
  const shared = otherSeries.length === 0 ? model : trainSharedFromSeriesExamples(
    [...preparedByLocation.values()],Math.floor(Date.now()/1000)
  );
  await saveTrainedModel(env,locationId,model,activeLocation,activeTraining.endSec);
  if (shared) {
    await saveTrainedModel(env,SHARED_MODEL_KEY,shared,activeLocation,shared.trainingEndSec);
  }
  return model;
}


const PREPARE_ROWS_PER_STEP = 256;
const PREPARE_EXAMPLES_PER_STEP = 4;
const TRAIN_BATCH_SIZE = 64;
const TRAINING_EPOCHS = 8;
const TRAINING_LEARNING_RATE = 0.005;
const ONLINE_LEARNING_RATE = 0.0008;

async function ensureTrainingJob(env: Env, locationId: string): Promise<void> {
  const model = await loadModel(env,locationId);
  if (model?.modelVersion === MODEL_VERSION) return;
  if (!model) {
    // Until the historical trainer finishes its first pass, seed a transparent
    // persistence baseline so the service can still issue a forecast.
    const recent = await latestObservations(env,locationId,3);
    if (recent.length === 3 && recent[1].timestampSec-recent[0].timestampSec===HOUR &&
        recent[2].timestampSec-recent[1].timestampSec===HOUR) {
      const location = await getLocation(env,locationId);
      const weights = Array<number>(62).fill(0);
      weights[0] = (recent[2].temperatureC-20)/10;
      const trainedAtSec = Math.floor(Date.now()/1000);
      await env.DB.prepare(`INSERT OR IGNORE INTO cloud_model_state
        (location_id,weights_json,observations_json,feedback_json,context_json,timezone,model_version,updated_at,
         training_examples,validation_mae_c,validation_bias_c,validation_examples,trained_at_sec,
         training_start_sec,training_end_sec,trained_location_count,last_trained_through_sec)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(locationId,JSON.stringify(weights),JSON.stringify(recent),JSON.stringify([]),
          JSON.stringify(location.context),location.timezone,MODEL_VERSION+"-bootstrap",
          new Date().toISOString(),0,null,null,0,trainedAtSec,recent[0].timestampSec,
          recent[2].timestampSec,1,recent[2].timestampSec).run();
    }
  }
  const existing = await env.DB.prepare(
    "SELECT phase,run_id FROM cloud_training_state WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  if (existing && String(existing.phase) !== "READY" && String(existing.phase) !== "WAITING_DATA" &&
      String(existing.run_id || "")) return;

  // Do not snapshot the training set until the historical outage backfill has
  // reached the recent 96-hour live-feed boundary. Otherwise a small archive
  // could be fully prepared before later backfill pages are inserted.
  const location = await getLocation(env,locationId);
  const recovery = await env.DB.prepare(
    "SELECT cursor_sec FROM cloud_recovery_state WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  const recoveryCutoffSec = localHourFloorTimestampSec(
    Math.floor(Date.now()/1000),location.timezone
  ) - 96 * HOUR;
  if (!recovery || Number(recovery.cursor_sec || 0) < recoveryCutoffSec) return;

  const count = await getObservationCount(env,locationId);
  const summary = await env.DB.prepare(`SELECT MIN(timestamp_sec) AS first_ts,
    MAX(timestamp_sec) AS last_ts FROM cloud_observations WHERE location_id=?`)
    .bind(locationId).first<DbRow>();
  if (count < 32) return;

  const stride = Math.max(4,Math.ceil(count / 4000));
  const runId = crypto.randomUUID();
  const now = new Date().toISOString();
  const snapshotStartSec = Number(summary?.first_ts || 0);
  const snapshotEndSec = Number(summary?.last_ts || 0);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM cloud_training_examples WHERE location_id=?").bind(locationId),
    env.DB.prepare(`UPDATE cloud_training_runs SET status='SUPERSEDED',updated_at=?
      WHERE location_id=? AND status NOT IN ('COMPLETE','SUPERSEDED')`).bind(now,locationId),
    env.DB.prepare(`INSERT INTO cloud_training_runs
      (run_id,location_id,model_version,status,snapshot_start_sec,snapshot_end_sec,
       source_observation_count,sampling_stride,prepared_examples,training_examples,validation_examples,
       epochs_required,epochs_completed,trained_presentations,started_at,updated_at)
      VALUES(?,?,?,'PREPARING',?,?,?,?,0,0,0,?,0,0,?,?)`)
      .bind(runId,locationId,MODEL_VERSION,snapshotStartSec,snapshotEndSec,count,stride,TRAINING_EPOCHS,now,now),
    env.DB.prepare(`INSERT INTO cloud_training_state
      (location_id,phase,cursor_sec,row_index,stride,source_end_sec,observation_start_sec,carry_json,
       prepared_count,target_sum,epoch,example_offset,weights_json,validation_abs_sum,
       validation_error_sum,validation_count,run_id,dataset_hash,trained_presentations,updated_at)
      VALUES(?, 'PREPARE',0,0,?,?,?,'[]',0,0,0,0,NULL,0,0,0,?,'',0,?)
      ON CONFLICT(location_id) DO UPDATE SET
        phase='PREPARE',cursor_sec=0,row_index=0,stride=excluded.stride,
        source_end_sec=excluded.source_end_sec,observation_start_sec=excluded.observation_start_sec,
        carry_json='[]',prepared_count=0,target_sum=0,epoch=0,example_offset=0,
        weights_json=NULL,validation_abs_sum=0,validation_error_sum=0,validation_count=0,
        run_id=excluded.run_id,dataset_hash='',trained_presentations=0,updated_at=excluded.updated_at`)
      .bind(locationId,stride,snapshotEndSec,snapshotStartSec,runId,now)
  ]);
}

async function trainingStatus(env: Env, locationId: string): Promise<Record<string,unknown> | null> {
  const row = await env.DB.prepare(`SELECT s.phase,s.row_index,s.stride,s.source_end_sec,s.prepared_count,
    s.epoch,s.example_offset,s.trained_presentations,s.dataset_hash,s.updated_at,s.run_id,
    r.status AS run_status,r.snapshot_start_sec,r.snapshot_end_sec,r.source_observation_count,
    r.training_examples,r.validation_examples,r.epochs_required,r.epochs_completed,r.dataset_fingerprint,
    r.model_fingerprint,r.validation_mae_c,r.validation_bias_c,r.started_at,r.completed_at
    FROM cloud_training_state s LEFT JOIN cloud_training_runs r ON r.run_id=s.run_id
    WHERE s.location_id=?`).bind(locationId).first<DbRow>();
  if (!row) return null;
  const online = await env.DB.prepare(`SELECT COUNT(*) AS batches,MAX(to_timestamp_sec) AS through_sec,
    SUM(observations_processed) AS observations_processed,SUM(examples_learned) AS examples_learned
    FROM cloud_online_learning_log WHERE location_id=?`).bind(locationId).first<DbRow>();
  const currentModel = await env.DB.prepare(
    "SELECT model_fingerprint,training_run_id FROM cloud_model_state WHERE location_id=?"
  ).bind(locationId).first<DbRow>();
  return {
    phase:String(row.phase),runId:row.run_id==null?null:String(row.run_id),
    runStatus:row.run_status==null?null:String(row.run_status),
    processedObservations:Number(row.row_index || 0),sourceObservationCount:Number(row.source_observation_count || 0),
    snapshotStartTimestampSec:Number(row.snapshot_start_sec || 0),
    snapshotEndTimestampSec:Number(row.snapshot_end_sec || row.source_end_sec || 0),
    samplingStride:Number(row.stride || 4),preparedExamples:Number(row.prepared_count || 0),
    trainingExamples:Number(row.training_examples || 0),validationExamples:Number(row.validation_examples || 0),
    epoch:Number(row.epoch || 0),epochsRequired:Number(row.epochs_required || TRAINING_EPOCHS),
    epochsCompleted:Number(row.epochs_completed ?? row.epoch ?? 0),
    trainedExamplePresentations:Number(row.trained_presentations || 0),
    datasetFingerprint:String(row.dataset_fingerprint || row.dataset_hash || ""),
    modelFingerprint:row.model_fingerprint==null?null:String(row.model_fingerprint),
    currentModelFingerprint:currentModel?.model_fingerprint==null?null:String(currentModel.model_fingerprint),
    modelTrainingRunId:currentModel?.training_run_id==null?null:String(currentModel.training_run_id),
    validationMaeC:row.validation_mae_c==null?null:Number(row.validation_mae_c),
    validationBiasC:row.validation_bias_c==null?null:Number(row.validation_bias_c),
    startedAt:row.started_at==null?null:String(row.started_at),
    completedAt:row.completed_at==null?null:String(row.completed_at),
    onlineLearning:{batches:Number(online?.batches||0),throughTimestampSec:Number(online?.through_sec||0),
      observationsProcessed:Number(online?.observations_processed||0),examplesLearned:Number(online?.examples_learned||0)},
    updatedAt:String(row.updated_at || "")
  };
}

function dotFeatures(weights: number[], features: number[]): number {
  let sum = 0;
  for (let index=0; index<62; index++) sum += weights[index] * features[index];
  return sum;
}

async function processTrainingStepLocked(env: Env, locationId: string): Promise<void> {
  await ensureTrainingJob(env,locationId);
  const state = await env.DB.prepare("SELECT * FROM cloud_training_state WHERE location_id=?")
    .bind(locationId).first<DbRow>();
  if (!state) return;
  const phase = String(state.phase);
  if (phase === "WAITING_DATA") return;
  if (phase === "READY") {
    await applyOnlineLearning(env,locationId,Math.floor(Date.now()/1000));
    return;
  }
  const runId = String(state.run_id || "");
  if (!runId) return;
  const location = await getLocation(env,locationId);

  if (phase === "PREPARE") {
    const cursorSec = Number(state.cursor_sec || 0);
    const sourceEndSec = Number(state.source_end_sec || 0);
    const stride = Number(state.stride || 4);
    const pageLimit = Math.min(PREPARE_ROWS_PER_STEP,Math.max(4,stride*PREPARE_EXAMPLES_PER_STEP));
    const result = await env.DB.prepare(`SELECT timestamp_sec,payload_json FROM cloud_observations
      WHERE location_id=? AND timestamp_sec>? AND timestamp_sec<=?
      ORDER BY timestamp_sec ASC LIMIT ?`)
      .bind(locationId,cursorSec,sourceEndSec,pageLimit).all<DbRow>();
    const rows = result.results || [];
    let window: Array<{timestampSec:number;observation:Observation|null}> = [];
    try { window = JSON.parse(String(state.carry_json || "[]")); } catch { window = []; }
    let rowIndex = Number(state.row_index || 0);
    let preparedCount = Number(state.prepared_count || 0);
    let targetSum = Number(state.target_sum || 0);
    let datasetHash = String(state.dataset_hash || "");
    let nextCursor = cursorSec;
    let consumedRows = 0;
    const inserts: D1PreparedStatement[] = [];
    for (const row of rows) {
      if (inserts.length >= PREPARE_EXAMPLES_PER_STEP) break;
      consumedRows++;
      const timestampSec = Number(row.timestamp_sec);
      const observation = parsePayload(row.payload_json);
      window.push({timestampSec,observation});
      if (window.length > 4) window.shift();
      rowIndex++;
      nextCursor = timestampSec;
      if ((rowIndex - 1) % stride !== 3 || window.length !== 4) continue;
      const complete = window.map(item=>item.observation)
        .filter((item): item is Observation => item !== null);
      if (complete.length !== 4) continue;
      if (complete.some((item,index)=>index>0&&item.timestampSec-complete[index-1].timestampSec!==HOUR)) continue;
      const target = complete[3];
      const features = makeFeatures(target.timestampSec,[complete[2],complete[1],complete[0]],
        location.timezone,location.context);
      const normalized = (target.temperatureC-20)/10;
      const featuresJson = JSON.stringify(features);
      const sampleRecord = JSON.stringify({targetTimestampSec:target.timestampSec,features,
        targetNormalized:normalized,actualC:target.temperatureC});
      datasetHash = await sha256Hex(datasetHash + "\n" + sampleRecord);
      inserts.push(env.DB.prepare(`INSERT OR IGNORE INTO cloud_training_examples
        (location_id,run_id,example_index,target_timestamp_sec,features_json,target_normalized,actual_c)
        VALUES(?,?,?,?,?,?,?)`).bind(locationId,runId,preparedCount,target.timestampSec,
          featuresJson,normalized,target.temperatureC));
      preparedCount++;
      targetSum += normalized;
    }
    let nextPhase = phase;
    let weightsJson = state.weights_json == null ? null : String(state.weights_json);
    // The loop may stop at the four-example budget before consuming a short
    // final page. Only mark preparation complete after every fetched row was read.
    if (rows.length < pageLimit && consumedRows === rows.length) {
      if (preparedCount < 8) {
        nextPhase = "WAITING_DATA";
      } else {
        nextPhase = "TRAIN";
        const initialWeights = Array<number>(62).fill(0);
        initialWeights[0] = targetSum / preparedCount;
        weightsJson = JSON.stringify(initialWeights);
      }
    }
    const now = new Date().toISOString();
    const trainCount = preparedCount >= 2
      ? Math.min(Math.max(Math.floor(preparedCount*0.8),1),preparedCount-1) : 0;
    const validationCount = Math.max(0,preparedCount-trainCount);
    // Samples, the resumable cursor and the rolling SHA-256 manifest are committed
    // together. A retried invocation cannot skip or double-count a sample.
    const checkpoint = env.DB.prepare(`UPDATE cloud_training_state SET phase=?,cursor_sec=?,row_index=?,
      carry_json=?,prepared_count=?,target_sum=?,weights_json=?,dataset_hash=?,updated_at=?
      WHERE location_id=? AND run_id=?`)
      .bind(nextPhase,nextCursor,rowIndex,JSON.stringify(window.slice(-3)),preparedCount,targetSum,
        weightsJson,datasetHash,now,locationId,runId);
    const audit = env.DB.prepare(`UPDATE cloud_training_runs SET status=?,prepared_examples=?,
      training_examples=?,validation_examples=?,dataset_fingerprint=?,updated_at=? WHERE run_id=?`)
      .bind(nextPhase==="TRAIN"?"TRAINING":nextPhase==="WAITING_DATA"?"WAITING_DATA":"PREPARING",
        preparedCount,trainCount,validationCount,datasetHash,now,runId);
    await env.DB.batch([...inserts,checkpoint,audit]);
    return;
  }

  const preparedCount = Number(state.prepared_count || 0);
  const trainingCount = Math.min(Math.max(Math.floor(preparedCount*0.8),1),preparedCount-1);
  let weights: number[];
  try { weights = JSON.parse(String(state.weights_json || "[]")); } catch { return; }
  if (!Array.isArray(weights) || weights.length !== 62) return;
  let offset = Number(state.example_offset || 0);

  if (phase === "TRAIN") {
    const result = await env.DB.prepare(`SELECT features_json,target_normalized FROM cloud_training_examples
      WHERE location_id=? AND run_id=? AND example_index>=? AND example_index<?
      ORDER BY example_index ASC LIMIT ?`)
      .bind(locationId,runId,offset,trainingCount,TRAIN_BATCH_SIZE).all<DbRow>();
    const rows = result.results || [];
    if (!rows.length) {
      const nextEpoch = Number(state.epoch || 0)+1;
      const nextPhase = nextEpoch>=TRAINING_EPOCHS?"VALIDATE":"TRAIN";
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(`UPDATE cloud_training_state SET phase=?,epoch=?,example_offset=0,updated_at=?
          WHERE location_id=? AND run_id=?`).bind(nextPhase,nextEpoch,now,locationId,runId),
        env.DB.prepare(`UPDATE cloud_training_runs SET status=?,epochs_completed=?,updated_at=? WHERE run_id=?`)
          .bind(nextPhase==="VALIDATE"?"VALIDATING":"TRAINING",nextEpoch,now,runId)
      ]);
      return;
    }
    const gradient = Array<number>(62).fill(0);
    let valid = 0;
    for (const row of rows) {
      let features: number[];
      try { features = JSON.parse(String(row.features_json)); } catch { continue; }
      if (!Array.isArray(features) || features.length !== 62) continue;
      const error = dotFeatures(weights,features)-Number(row.target_normalized);
      for (let index=0;index<62;index++) gradient[index] += 2*error*features[index];
      valid++;
    }
    if (valid) {
      for (let index=0;index<62;index++) {
        const regularization = index===0 ? 0 : 2*0.012*weights[index];
        weights[index] -= TRAINING_LEARNING_RATE*(gradient[index]/valid+regularization);
      }
    }
    offset += rows.length;
    const trainedPresentations = Number(state.trained_presentations || 0)+valid;
    const now = new Date().toISOString();
    const completedBatch = offset>=trainingCount;
    const nextEpoch = Number(state.epoch || 0)+(completedBatch?1:0);
    const nextPhase = completedBatch
      ? (nextEpoch>=TRAINING_EPOCHS?"VALIDATE":"TRAIN") : "TRAIN";
    const nextOffset = completedBatch ? (nextPhase==="VALIDATE"?trainingCount:0) : offset;
    await env.DB.batch([
      env.DB.prepare(`UPDATE cloud_training_state SET phase=?,epoch=?,example_offset=?,weights_json=?,
        trained_presentations=?,updated_at=? WHERE location_id=? AND run_id=?`)
        .bind(nextPhase,nextEpoch,nextOffset,JSON.stringify(weights),trainedPresentations,now,locationId,runId),
      env.DB.prepare(`UPDATE cloud_training_runs SET status=?,epochs_completed=?,trained_presentations=?,updated_at=?
        WHERE run_id=?`).bind(nextPhase==="VALIDATE"?"VALIDATING":"TRAINING",nextEpoch,trainedPresentations,now,runId)
    ]);
    return;
  }

  if (phase === "VALIDATE") {
    const result = await env.DB.prepare(`SELECT features_json,actual_c FROM cloud_training_examples
      WHERE location_id=? AND run_id=? AND example_index>=? ORDER BY example_index ASC LIMIT ?`)
      .bind(locationId,runId,offset,TRAIN_BATCH_SIZE).all<DbRow>();
    const rows = result.results || [];
    let absSum = Number(state.validation_abs_sum || 0);
    let errorSum = Number(state.validation_error_sum || 0);
    let count = Number(state.validation_count || 0);
    for (const row of rows) {
      let features: number[];
      try { features = JSON.parse(String(row.features_json)); } catch { continue; }
      if (!Array.isArray(features) || features.length !== 62) continue;
      const predictedC = dotFeatures(weights,features)*10+20;
      const error = predictedC-Number(row.actual_c);
      absSum += Math.abs(error);
      errorSum += error;
      count++;
    }
    offset += rows.length;
    const now = new Date().toISOString();
    const finished = !rows.length || offset>=preparedCount;
    const checkpoint = finished
      ? env.DB.prepare(`UPDATE cloud_training_state SET phase='FINALIZE',weights_json=?,
          validation_abs_sum=?,validation_error_sum=?,validation_count=?,updated_at=?
          WHERE location_id=? AND run_id=?`)
          .bind(JSON.stringify(weights),absSum,errorSum,count,now,locationId,runId)
      : env.DB.prepare(`UPDATE cloud_training_state SET example_offset=?,validation_abs_sum=?,
          validation_error_sum=?,validation_count=?,updated_at=? WHERE location_id=? AND run_id=?`)
          .bind(offset,absSum,errorSum,count,now,locationId,runId);
    const audit = env.DB.prepare(`UPDATE cloud_training_runs SET status=?,validation_examples=?,
      validation_mae_c=?,validation_bias_c=?,updated_at=? WHERE run_id=?`)
      .bind(finished?"FINALIZING":"VALIDATING",count,count?absSum/count:null,
        count?errorSum/count:null,now,runId);
    await env.DB.batch([checkpoint,audit]);
    return;
  }

  if (phase === "FINALIZE") {
    const count = Number(state.validation_count || 0);
    const model: LearnedModel = {
      weights,trainingExamples:preparedCount,
      validationMaeC:count?Number(state.validation_abs_sum || 0)/count:Number.NaN,
      validationBiasC:count?Number(state.validation_error_sum || 0)/count:Number.NaN,
      validationExamples:count,
      trainedAtSec:Math.floor(Date.now()/1000),
      trainingStartSec:Number(state.observation_start_sec || 0),
      trainingEndSec:Number(state.source_end_sec || 0),
      trainedLocationCount:1,trainingPriorWeights:null
    };
    const datasetFingerprint = String(state.dataset_hash || "");
    const modelFingerprint = await sha256Hex(JSON.stringify(weights));
    const completedAt = new Date().toISOString();
    // Model, completed-run proof and READY checkpoint commit atomically.
    await saveTrainedModel(env,locationId,model,location,Number(state.source_end_sec || 0),{
      runId,datasetFingerprint,modelFingerprint,
      trainedPresentations:Number(state.trained_presentations || 0),
      epochsCompleted:Number(state.epoch || 0),
      extraStatements:[
        env.DB.prepare(`UPDATE cloud_training_runs SET status='COMPLETE',prepared_examples=?,
          training_examples=?,validation_examples=?,epochs_completed=?,trained_presentations=?,
          dataset_fingerprint=?,model_fingerprint=?,validation_mae_c=?,validation_bias_c=?,
          completed_at=?,updated_at=? WHERE run_id=?`)
          .bind(preparedCount,trainingCount,count,Number(state.epoch || 0),
            Number(state.trained_presentations || 0),datasetFingerprint,modelFingerprint,
            model.validationMaeC,model.validationBiasC,completedAt,completedAt,runId),
        env.DB.prepare(`UPDATE cloud_training_state SET phase='READY',updated_at=?
          WHERE location_id=? AND run_id=?`).bind(completedAt,locationId,runId)
      ]
    });
  }
}

async function processTrainingStep(env: Env, locationId: string): Promise<void> {
  const owner = crypto.randomUUID();
  const nowSec = Math.floor(Date.now()/1000);
  // Atomic conditional upsert: overlapping Cron/manual invocations cannot share
  // a training cursor or apply the same online-learning batch twice.
  const acquired = await env.DB.prepare(`INSERT INTO cloud_job_leases
    (location_id,owner,lease_until_sec,generation) VALUES(?,?,?,1)
    ON CONFLICT(location_id) DO UPDATE SET owner=excluded.owner,
      lease_until_sec=excluded.lease_until_sec,generation=cloud_job_leases.generation+1
    WHERE cloud_job_leases.lease_until_sec < ?`)
    .bind(locationId,owner,nowSec+55,nowSec).run();
  if (Number(acquired.meta?.changes || 0) !== 1) return;
  try {
    await processTrainingStepLocked(env,locationId);
  } finally {
    // Ownership check ensures an expired earlier lease cannot release a newer one.
    await env.DB.prepare(`UPDATE cloud_job_leases SET lease_until_sec=0
      WHERE location_id=? AND owner=?`).bind(locationId,owner).run();
  }
}

/** Apply new completed observations to the current cloud model without refitting history. */
async function applyOnlineLearning(env: Env, locationId: string, nowSec: number, maxObservations = 3): Promise<number> {
  const stored = await loadModel(env,locationId);
  if (!stored || stored.modelVersion !== MODEL_VERSION) return 0;
  let cursorSec = stored.model.trainingEndSec;
  const seedRows = await env.DB.prepare(`SELECT payload_json FROM cloud_observations
    WHERE location_id=? AND timestamp_sec<=? ORDER BY timestamp_sec DESC LIMIT 3`)
    .bind(locationId,cursorSec).all<DbRow>();
  const history = (seedRows.results || []).map(row=>parsePayload(row.payload_json))
    .filter((x):x is Observation=>x!==null).reverse();
  if (!cursorSec || history.length < 3) return 0;
  const nextRows = await env.DB.prepare(`SELECT timestamp_sec,payload_json FROM cloud_observations
    WHERE location_id=? AND timestamp_sec>? ORDER BY timestamp_sec ASC LIMIT ?`)
    .bind(locationId,cursorSec,Math.max(1,Math.min(8,Math.floor(maxObservations)))).all<DbRow>();
  const weights = [...stored.model.weights];
  let learned = 0;
  for (const row of nextRows.results || []) {
    const target = parsePayload(row.payload_json);
    if (!target) continue;
    const recent = history.slice(-3);
    if (recent.length===3 && recent[1].timestampSec-recent[0].timestampSec===HOUR &&
        recent[2].timestampSec-recent[1].timestampSec===HOUR &&
        target.timestampSec-recent[2].timestampSec===HOUR) {
      const features = makeFeatures(target.timestampSec,[recent[2],recent[1],recent[0]],
        stored.timezone,stored.context);
      const normalized = (target.temperatureC-20)/10;
      const error = dotFeatures(weights,features)-normalized;
      for (let index=0;index<62;index++) {
        const regularization = index===0 ? 0 : 2*0.012*weights[index];
        weights[index] -= ONLINE_LEARNING_RATE*(2*error*features[index]+regularization);
      }
      learned++;
    }
    history.push(target);
    if (history.length>3) history.shift();
    cursorSec = target.timestampSec;
  }
  if (cursorSec <= stored.model.trainingEndSec) return 0;
  const model = {...stored.model,weights,trainingExamples:stored.model.trainingExamples+learned,
    trainedAtSec:nowSec,trainingEndSec:cursorSec};
  const beforeFingerprint = await sha256Hex(JSON.stringify(stored.model.weights));
  const afterFingerprint = await sha256Hex(JSON.stringify(weights));
  const fromTimestampSec = stored.model.trainingEndSec;
  const createdAt = new Date().toISOString();
  await saveTrainedModel(env,locationId,model,{context:stored.context,timezone:stored.timezone},cursorSec,{
    modelFingerprint:afterFingerprint,
    extraStatements:[env.DB.prepare(`INSERT INTO cloud_online_learning_log
      (location_id,from_timestamp_sec,to_timestamp_sec,observations_processed,examples_learned,
       model_version,before_model_fingerprint,after_model_fingerprint,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .bind(locationId,fromTimestampSec,cursorSec,(nextRows.results || []).length,learned,MODEL_VERSION,
        beforeFingerprint,afterFingerprint,createdAt)]
  });
  return learned;
}

async function latestObservations(env: Env, locationId: string, limit: number): Promise<Observation[]> {
  const rows = await env.DB.prepare(
    "SELECT payload_json FROM cloud_observations WHERE location_id=? ORDER BY timestamp_sec DESC LIMIT ?"
  ).bind(locationId, limit).all<DbRow>();
  return (rows.results || []).map(row => parsePayload(row.payload_json)).filter((x): x is Observation => x !== null).reverse();
}

async function loadCloudFeedback(env: Env, locationId: string, beforeTimestampSec?: number): Promise<ErrorSample[]> {
  const liveQuery = beforeTimestampSec == null
    ? env.DB.prepare(`SELECT target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,temperature_trend_c,
        cloud_cover_pct,solar_radiation_wm2,weather_code FROM cloud_verified_forecasts
        WHERE location_id=? ORDER BY target_timestamp_sec DESC LIMIT 256`).bind(locationId)
    : env.DB.prepare(`SELECT target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,temperature_trend_c,
        cloud_cover_pct,solar_radiation_wm2,weather_code FROM cloud_verified_forecasts
        WHERE location_id=? AND target_timestamp_sec<? ORDER BY target_timestamp_sec DESC LIMIT 256`).bind(locationId,beforeTimestampSec);
  const importedQuery = beforeTimestampSec == null
    ? env.DB.prepare(`SELECT target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,temperature_trend_c,
        cloud_cover_pct,solar_radiation_wm2,weather_code FROM cloud_imported_feedback
        WHERE location_id=? ORDER BY target_timestamp_sec DESC LIMIT 256`).bind(locationId)
    : env.DB.prepare(`SELECT target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,temperature_trend_c,
        cloud_cover_pct,solar_radiation_wm2,weather_code FROM cloud_imported_feedback
        WHERE location_id=? AND target_timestamp_sec<? ORDER BY target_timestamp_sec DESC LIMIT 256`).bind(locationId,beforeTimestampSec);
  const [liveResult, importedResult] = await Promise.all([
    liveQuery.all<DbRow>(), importedQuery.all<DbRow>()
  ]);
  const byTarget = new Map<number,ErrorSample>();
  for (const row of importedResult.results || []) {
    byTarget.set(Number(row.target_timestamp_sec),{
      targetTimestampSec:Number(row.target_timestamp_sec),predictedTempC:Number(row.predicted_temp_c),
      actualTempC:Number(row.actual_temp_c),localHour:Number(row.local_hour),
      temperatureTrendC:Number(row.temperature_trend_c),
      cloudCoverPct:row.cloud_cover_pct==null?null:Number(row.cloud_cover_pct),
      solarRadiationWm2:row.solar_radiation_wm2==null?null:Number(row.solar_radiation_wm2),
      weatherCode:row.weather_code==null?null:Number(row.weather_code)
    });
  }
  // A cloud-generated verification supersedes an imported local sample for the same target.
  for (const row of liveResult.results || []) {
    byTarget.set(Number(row.target_timestamp_sec),{
      targetTimestampSec:Number(row.target_timestamp_sec),predictedTempC:Number(row.predicted_temp_c),
      actualTempC:Number(row.actual_temp_c),localHour:Number(row.local_hour),
      temperatureTrendC:Number(row.temperature_trend_c),
      cloudCoverPct:row.cloud_cover_pct==null?null:Number(row.cloud_cover_pct),
      solarRadiationWm2:row.solar_radiation_wm2==null?null:Number(row.solar_radiation_wm2),
      weatherCode:row.weather_code==null?null:Number(row.weather_code)
    });
  }
  return [...byTarget.values()].sort((a,b)=>b.targetTimestampSec-a.targetTimestampSec).slice(0,256);
}

async function recordVerifiedForecast(
  env: Env, locationId: string, forecastId: number, prediction: PredictionResult,
  actualTempC: number, verificationMethod: "LIVE" | "WALK_FORWARD_REPLAY", verifiedAtSec: number
): Promise<void> {
  const error = actualTempC - prediction.predictedTempC;
  await env.DB.prepare(`INSERT OR IGNORE INTO cloud_verified_forecasts
    (forecast_id,location_id,target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,
     temperature_trend_c,cloud_cover_pct,solar_radiation_wm2,weather_code,error_c,verification_method,verified_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(forecastId,locationId,prediction.targetTimestampSec,prediction.predictedTempC,actualTempC,
      prediction.localHour,prediction.temperatureTrendC,prediction.cloudCoverPct,prediction.solarRadiationWm2,
      prediction.weatherCode,error,verificationMethod,iso(verifiedAtSec)).run();
}

async function reconcileLiveForecasts(env: Env, locationId: string, observations: Observation[], verifiedAtSec: number): Promise<number> {
  if (!observations.length) return 0;
  const minTimestamp = Math.min(...observations.map(row=>row.timestampSec));
  const maxTimestamp = Math.max(...observations.map(row=>row.timestampSec));
  const rows = await env.DB.prepare(`SELECT f.id,f.payload_json,o.timestamp_sec,o.temperature_c
    FROM forecast_vintages f
    INNER JOIN cloud_observations o ON o.location_id=f.location_id
      AND o.timestamp_sec=CAST(strftime('%s',f.target_time) AS INTEGER)
    LEFT JOIN cloud_verified_forecasts v ON v.forecast_id=f.id
    WHERE f.location_id=? AND f.source='templearn-algorithm'
      AND f.target_time>=? AND f.target_time<=? AND v.forecast_id IS NULL
    ORDER BY f.target_time ASC LIMIT 64`)
    .bind(locationId,iso(minTimestamp),iso(maxTimestamp)).all<DbRow>();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows.results || []) {
    let prediction: PredictionResult;
    try { prediction = JSON.parse(String(row.payload_json)) as PredictionResult; } catch { continue; }
    const predicted = finiteNumber(prediction.predictedTempC);
    const actual = finiteNumber(Number(row.temperature_c));
    if (predicted === null || actual === null) continue;
    const error = actual - predicted;
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO cloud_verified_forecasts
      (forecast_id,location_id,target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,
       temperature_trend_c,cloud_cover_pct,solar_radiation_wm2,weather_code,error_c,verification_method,verified_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(Number(row.id),locationId,Number(row.timestamp_sec),predicted,actual,
        prediction.localHour,prediction.temperatureTrendC,prediction.cloudCoverPct,
        prediction.solarRadiationWm2,prediction.weatherCode,error,"LIVE",iso(verifiedAtSec)));
  }
  let inserted = 0;
  for (let offset=0;offset<statements.length;offset+=100) {
    const result = await env.DB.batch(statements.slice(offset,offset+100));
    for (const item of result) inserted += Number(item.meta?.changes || 0);
  }
  return inserted;
}

async function runWalkForwardReplay(env: Env, locationId: string, nowSec: number): Promise<number> {
  const cutoff = nowSec - 24 * HOUR;
  const replayModel = await trainModel(env,locationId,cutoff);
  if (!replayModel) return 0;
  const location = await getLocation(env,locationId);
  const historyRows = await env.DB.prepare(`SELECT payload_json FROM cloud_observations
    WHERE location_id=? AND timestamp_sec<? ORDER BY timestamp_sec DESC LIMIT 72`)
    .bind(locationId,cutoff).all<DbRow>();
  const history: Observation[] = (historyRows.results || [])
    .map(row => parsePayload(row.payload_json)).filter((x): x is Observation => x !== null).reverse();
  const targetRows = await env.DB.prepare(`SELECT timestamp_sec,payload_json FROM cloud_observations
    WHERE location_id=? AND timestamp_sec>=? AND timestamp_sec<? ORDER BY timestamp_sec ASC`)
    .bind(locationId,cutoff,Math.floor(nowSec/HOUR)*HOUR).all<DbRow>();
  const replayState = await env.DB.prepare("SELECT last_replay_target_sec FROM cloud_learning_state WHERE location_id=?")
    .bind(locationId).first<DbRow>();
  let lastReplay = Number(replayState?.last_replay_target_sec || 0);
  let created = 0;
  let feedback = await loadCloudFeedback(env,locationId);
  for (const row of targetRows.results || []) {
    const target = parsePayload(row.payload_json);
    if (!target || target.timestampSec <= lastReplay) continue;
    const recent = history.slice(-3);
    if (recent.length === 3 && recent[1].timestampSec-recent[0].timestampSec===HOUR &&
        recent[2].timestampSec-recent[1].timestampSec===HOUR &&
        target.timestampSec-recent[2].timestampSec===HOUR) {
      const priorFeedback = feedback.filter(sample => sample.targetTimestampSec < target.timestampSec);
      const prediction = predict({
        weights: replayModel.weights, observations: recent, feedback: priorFeedback,
        targetTimestampSec: target.timestampSec, timezone: location.timezone,
        context: location.context, predictionMadeAtSec: recent[2].timestampSec,
        modelVersion: MODEL_VERSION + "-walk-forward"
      });
      const issued = iso(prediction.predictionMadeAtSec);
      const targetTime = iso(prediction.targetTimestampSec);
      await env.DB.prepare(`INSERT OR IGNORE INTO forecast_vintages
        (location_id,issued_at,target_time,source,payload_json) VALUES (?,?,?,'templearn-walk-forward-replay',?)`)
        .bind(locationId,issued,targetTime,JSON.stringify(prediction)).run();
      const vintage = await env.DB.prepare(`SELECT id FROM forecast_vintages
        WHERE location_id=? AND issued_at=? AND target_time=?`)
        .bind(locationId,issued,targetTime).first<DbRow>();
      if (vintage) {
        await recordVerifiedForecast(env,locationId,Number(vintage.id),prediction,target.temperatureC,"WALK_FORWARD_REPLAY",nowSec);
        feedback.unshift({
          targetTimestampSec: prediction.targetTimestampSec,
          predictedTempC: prediction.predictedTempC, actualTempC: target.temperatureC,
          localHour: prediction.localHour, temperatureTrendC: prediction.temperatureTrendC,
          cloudCoverPct: prediction.cloudCoverPct, solarRadiationWm2: prediction.solarRadiationWm2,
          weatherCode: prediction.weatherCode
        });
        feedback = feedback.slice(0,5000);
        created++;
      }
    }
    history.push(target);
    if (history.length > 72) history.shift();
    lastReplay = target.timestampSec;
  }
  await env.DB.prepare(`INSERT INTO cloud_learning_state(location_id,last_replay_target_sec) VALUES (?,?)
    ON CONFLICT(location_id) DO UPDATE SET last_replay_target_sec=excluded.last_replay_target_sec`)
    .bind(locationId,lastReplay).run();
  return created;
}

async function generateForecast(env: Env, locationId: string, nowSec: number): Promise<PredictionResult | null> {
  const location = await getLocation(env,locationId);
  const localState = await loadModel(env,locationId);
  const state = localState || await loadModel(env,SHARED_MODEL_KEY);
  if (!state) return null;
  const observations = await latestObservations(env,locationId,3);
  if (observations.length !== 3 ||
      observations[1].timestampSec-observations[0].timestampSec!==HOUR ||
      observations[2].timestampSec-observations[1].timestampSec!==HOUR) return null;
  // Current Mount Boyce/Sydney civil-hour boundaries align to UTC hour boundaries.
  // Only completed observations are features; no provider forecast temperatures are used.
  const targetSec = localHourFloorTimestampSec(nowSec, location.timezone) + HOUR;
  const feedback = await loadCloudFeedback(env,locationId);
  const prediction = predict({
    weights: state.model.weights, observations, feedback,
    targetTimestampSec: targetSec, timezone: location.timezone,
    context: location.context, predictionMadeAtSec: nowSec,
    modelVersion: localState ? state.modelVersion : state.modelVersion + "-shared-prior"
  });
  await env.DB.prepare(`INSERT OR IGNORE INTO forecast_vintages
    (location_id,issued_at,target_time,source,payload_json)
    VALUES (?,?,?,'templearn-algorithm',?)`)
    .bind(locationId,iso(nowSec),iso(targetSec),JSON.stringify(prediction)).run();
  return prediction;
}

async function syncLocation(env: Env, locationId: string, nowMs = Date.now()): Promise<Record<string, unknown>> {
  const bootstrap = await bootstrapState(env,locationId);
  if (!bootstrap || Number(bootstrap.complete) !== 1) {
    return { ok: false, location_id: locationId, reason: "Initial historical upload is not complete" };
  }
  const nowSec = Math.floor(nowMs / 1000);
  let syncStage = "recovery";
  try {
    const recovered = await recoverOlderGap(env,locationId,nowSec);
    syncStage = "live_observation_import";
    const fetched = await fetchPastObservations(env,locationId,nowSec);
    syncStage = "forecast_verification";
    const liveVerified = await reconcileLiveForecasts(env,locationId,fetched.rows,nowSec);
    syncStage = "training_job_setup";
    await ensureTrainingJob(env,locationId);
    syncStage = "online_learning";
    const onlineUpdates = await applyOnlineLearning(env,locationId,nowSec);
    syncStage = "model_load";
    const trained = await loadModel(env,locationId);
    syncStage = "forecast_generation";
    const prediction = await generateForecast(env,locationId,nowSec);
    syncStage = "count_queries";
    const counts = await getCounts(env,locationId);
    syncStage = "training_status";
    const training = await trainingStatus(env,locationId);
    return {
      ok: !!prediction,
      location_id: locationId,
      recovered_archive_rows: recovered.inserted,
      recovery_cursor_sec: recovered.toSec,
      recovery_complete: recovered.complete,
      newly_imported_96h_rows: fetched.inserted,
      live_forecasts_verified: liveVerified,
      online_learning_updates: onlineUpdates,
      model_ready: !!trained,
      training_examples: trained?.model.trainingExamples || 0,
      training,
      prediction,
      counts,
      input_source: "Open-Meteo Historical Weather recovery plus Best Match completed past hours"
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("TempLearn sync failed", { locationId, stage: syncStage, error: detail });
    throw new Error("SYNC_STAGE=" + syncStage + "; " + detail);
  }
  return {
    ok: !!prediction,
    location_id: locationId,
    recovered_archive_rows: recovered.inserted,
    recovery_cursor_sec: recovered.toSec,
    recovery_complete: recovered.complete,
    newly_imported_96h_rows: fetched.inserted,
    live_forecasts_verified: liveVerified,
    online_learning_updates: onlineUpdates,
    model_ready: !!trained,
    training_examples: trained?.model.trainingExamples || 0,
    training: await trainingStatus(env,locationId),
    prediction,
    counts,
    input_source: "Open-Meteo Historical Weather recovery plus Best Match completed past hours"
  };
}

async function getCounts(env: Env, locationId: string): Promise<Record<string, number>> {
  const observationCount = await getObservationCount(env,locationId);
  const live = await env.DB.prepare("SELECT COUNT(*) AS count FROM cloud_verified_forecasts WHERE location_id=? AND verification_method='LIVE'").bind(locationId).first<DbRow>();
  const replay = await env.DB.prepare("SELECT COUNT(*) AS count FROM cloud_verified_forecasts WHERE location_id=? AND verification_method='WALK_FORWARD_REPLAY'").bind(locationId).first<DbRow>();
  const pending = await env.DB.prepare(`SELECT COUNT(*) AS count FROM forecast_vintages f
    LEFT JOIN cloud_verified_forecasts v ON v.forecast_id=f.id
    WHERE f.location_id=? AND f.source='templearn-algorithm' AND v.forecast_id IS NULL`).bind(locationId).first<DbRow>();
  return {
    storedObservations: observationCount,
    liveVerified: Number(live?.count || 0),
    walkForwardVerified: Number(replay?.count || 0),
    pendingForecasts: Number(pending?.count || 0)
  };
}

async function dashboard(env: Env, locationId: string): Promise<Record<string, unknown>> {
  const state = await loadModel(env,locationId);
  const sharedState = await loadModel(env,SHARED_MODEL_KEY);
  const bootstrap = await bootstrapState(env,locationId);
  const observations = await latestObservations(env,locationId,72);
  const training = await trainingStatus(env,locationId);
  const latestForecastRow = await env.DB.prepare(`SELECT issued_at,target_time,payload_json FROM forecast_vintages
    WHERE location_id=? AND source='templearn-algorithm' ORDER BY issued_at DESC LIMIT 1`)
    .bind(locationId).first<DbRow>();
  const latestForecast = latestForecastRow ? {
    issuedAt: String(latestForecastRow.issued_at),
    targetTime: String(latestForecastRow.target_time),
    prediction: JSON.parse(String(latestForecastRow.payload_json))
  } : null;
  return {
    ok: true,
    locationId,
    bootstrap: {
      complete: Number(bootstrap?.complete || 0) === 1,
      expectedRows: Number(bootstrap?.expected_rows || 0),
      uploadedRows: Number(bootstrap?.uploaded_rows || 0),
      lastUploadedTimestampSec: Number(bootstrap?.last_uploaded_timestamp_sec || 0)
    },
    model: state ? {
      weights: state.model.weights,
      trainingExamples: state.model.trainingExamples,
      validationMaeC: state.model.validationMaeC,
      validationBiasC: state.model.validationBiasC,
      validationExamples: state.model.validationExamples,
      trainedAtSec: state.model.trainedAtSec,
      trainingStartSec: state.model.trainingStartSec,
      trainingEndSec: state.model.trainingEndSec,
      trainedLocationCount: state.model.trainedLocationCount,
      modelVersion: state.modelVersion,
      usesSharedPrior: !!state.model.trainingPriorWeights
    } : null,
    sharedModel: sharedState ? {
      weights: sharedState.model.weights,
      trainingExamples: sharedState.model.trainingExamples,
      validationMaeC: sharedState.model.validationMaeC,
      validationBiasC: sharedState.model.validationBiasC,
      validationExamples: sharedState.model.validationExamples,
      trainedAtSec: sharedState.model.trainedAtSec,
      trainedLocationCount: sharedState.model.trainedLocationCount,
      modelVersion: sharedState.modelVersion
    } : null,
    latestForecast,
    training,
    observations,
    counts: await getCounts(env,locationId)
  };
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,x-templearn-key"
  }});
  if (url.pathname === "/health" && request.method === "GET") {
    return json({
      ok: true, service: "templearn-cloud",
      engine: "cloud-authoritative 62-feature staged training + bounded online learning + live forecast verification",
      featureCount: 62, androidRole: "user-interface-and-cache",
      recentInputHours: 96, futureProviderTemperatureInputs: false
    });
  }
  if (url.pathname === "/v1/forecasts" && request.method === "GET") {
    await ensureSchema(env);
    const locationId = url.searchParams.get("locationId") || env.LOCATION_ID;
    const from = url.searchParams.get("from"), to = url.searchParams.get("to");
    if (!from || !to || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) {
      return json({ error: "Valid from and to ISO dates are required" },400);
    }
    const rows = await env.DB.prepare(`SELECT location_id,issued_at,target_time,source,payload_json
      FROM forecast_vintages WHERE location_id=? AND target_time>=? AND target_time<=?
      ORDER BY issued_at ASC,target_time ASC LIMIT 2000`)
      .bind(locationId,new Date(from).toISOString(),new Date(to).toISOString()).all<DbRow>();
    return json({ locationId, forecasts: (rows.results || []).map(row => ({
      locationId: row.location_id, issuedAt: row.issued_at, targetTime: row.target_time,
      source: row.source, prediction: JSON.parse(String(row.payload_json))
    })) });
  }
  if (url.pathname.startsWith("/v1/") && !authorized(request,env)) {
    return json({ error: "Unauthorized; configure the SYNC_KEY Worker secret" },401);
  }
  if (url.pathname === "/v1/bootstrap/status" && request.method === "GET") {
    await ensureSchema(env);
    const locationId = url.searchParams.get("locationId") || env.LOCATION_ID;
    const state = await bootstrapState(env,locationId);
    const observationCount = await getObservationCount(env,locationId);
    return json({
      ok: true, locationId,
      complete: Number(state?.complete || 0) === 1,
      expectedRows: Number(state?.expected_rows || 0),
      uploadedRows: Number(state?.uploaded_rows || 0),
      lastUploadedTimestampSec: Number(state?.last_uploaded_timestamp_sec || 0),
      expectedFeedbackRows: Number(state?.expected_feedback || 0),
      uploadedFeedbackRows: Number(state?.uploaded_feedback || 0),
      lastUploadedFeedbackTimestampSec: Number(state?.last_uploaded_feedback_timestamp_sec || 0),
      feedbackComplete: Number(state?.feedback_complete || 0) === 1,
      cloudObservationCount: observationCount
    });
  }
  if (url.pathname === "/v1/bootstrap/start" && request.method === "POST") {
    await ensureSchema(env);
    let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" },400); }
    const locationId = String(body.locationId || env.LOCATION_ID).trim();
    const latitude = finiteNumber(body.latitude), longitude = finiteNumber(body.longitude);
    const timezone = String(body.timezone || env.TIMEZONE);
    if (!locationId || latitude === null || latitude < -90 || latitude > 90 ||
        longitude === null || longitude < -180 || longitude > 180 || !timezone) {
      return json({ error: "A location ID, valid coordinates and IANA timezone are required" },400);
    }
    await env.DB.prepare(`INSERT INTO cloud_locations(location_id,latitude,longitude,elevation_m,timezone,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(location_id) DO UPDATE SET latitude=excluded.latitude,
      longitude=excluded.longitude,elevation_m=excluded.elevation_m,timezone=excluded.timezone,updated_at=excluded.updated_at`)
      .bind(locationId,latitude,longitude,finiteNumber(body.elevationM),timezone,new Date().toISOString()).run();
    const existing = await bootstrapState(env,locationId);
    if (!existing || Number(existing.complete) !== 1) {
      await env.DB.prepare(`INSERT INTO cloud_bootstrap_state
        (location_id,complete,expected_rows,uploaded_rows,last_uploaded_timestamp_sec,expected_feedback,
         uploaded_feedback,last_uploaded_feedback_timestamp_sec,feedback_complete,started_at)
        VALUES(?,0,?,0,0,?,0,0,0,?)
        ON CONFLICT(location_id) DO UPDATE SET
        expected_rows=excluded.expected_rows,expected_feedback=excluded.expected_feedback,started_at=excluded.started_at`)
        .bind(locationId,Math.max(0,Math.floor(Number(body.expectedRows || 0))),
          Math.max(0,Math.floor(Number(body.expectedFeedbackRows || 0))),new Date().toISOString()).run();
    }
    return json({ ok: true, locationId, alreadyComplete: Number(existing?.complete || 0) === 1 });
  }
  if (url.pathname === "/v1/bootstrap/batch" && request.method === "POST") {
    await ensureSchema(env);
    let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" },400); }
    const locationId = String(body.locationId || env.LOCATION_ID);
    if (!Array.isArray(body.observations) || body.observations.length < 1 || body.observations.length > 1500) {
      return json({ error: "Each history batch must contain 1–1500 observations" },400);
    }
    const state = await bootstrapState(env,locationId);
    if (!state || Number(state.complete) === 1) return json({ error: "Bootstrap is not open for this location" },409);
    const parsed = body.observations.map(parseObservation);
    if (parsed.some(row => row === null)) return json({ error: "Every observation must contain a finite timestamp and temperature" },400);
    const rows = parsed as Observation[];
    if (rows.some((row,i) => i > 0 && row.timestampSec <= rows[i-1].timestampSec)) {
      return json({ error: "History batches must be ordered by increasing timestamp" },400);
    }
    const inserted = await insertObservations(env,locationId,rows);
    const lastTimestamp = rows[rows.length-1].timestampSec;
    await env.DB.prepare(`UPDATE cloud_bootstrap_state SET uploaded_rows=uploaded_rows+?,
      last_uploaded_timestamp_sec=MAX(last_uploaded_timestamp_sec,?) WHERE location_id=?`)
      .bind(inserted,lastTimestamp,locationId).run();
    return json({ ok: true, received: rows.length, inserted, lastUploadedTimestampSec: lastTimestamp });
  }
  if (url.pathname === "/v1/bootstrap/feedback/batch" && request.method === "POST") {
    await ensureSchema(env);
    let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" },400); }
    const locationId = String(body.locationId || env.LOCATION_ID);
    if (!Array.isArray(body.feedback) || body.feedback.length < 1 || body.feedback.length > 1500) {
      return json({ error: "Each feedback batch must contain 1–1500 samples" },400);
    }
    const state = await bootstrapState(env,locationId);
    if (!state || Number(state.complete) === 1 || Number(state.feedback_complete) === 1) {
      return json({ error: "Feedback bootstrap is not open for this location" },409);
    }
    const samples = body.feedback.map((raw: any) => {
      const targetTimestampSec = finiteNumber(raw?.targetTimestampSec);
      const predictedTempC = finiteNumber(raw?.predictedTempC);
      const actualTempC = finiteNumber(raw?.actualTempC);
      const localHour = finiteNumber(raw?.localHour);
      const temperatureTrendC = finiteNumber(raw?.temperatureTrendC);
      if (targetTimestampSec === null || predictedTempC === null || actualTempC === null ||
          localHour === null || temperatureTrendC === null) return null;
      return {
        targetTimestampSec,predictedTempC,actualTempC,localHour,temperatureTrendC,
        cloudCoverPct:finiteNumber(raw?.cloudCoverPct),
        solarRadiationWm2:finiteNumber(raw?.solarRadiationWm2),
        weatherCode:finiteNumber(raw?.weatherCode)
      } as ErrorSample;
    });
    if (samples.some((sample: ErrorSample|null) => sample === null)) {
      return json({ error: "Every feedback sample must contain valid forecast and verification values" },400);
    }
    const rows = samples as ErrorSample[];
    if (rows.some((row,i)=>i>0&&row.targetTimestampSec<=rows[i-1].targetTimestampSec)) {
      return json({ error: "Feedback batches must be ordered by increasing target timestamp" },400);
    }
    const statements = rows.map(row=>env.DB.prepare(`INSERT OR IGNORE INTO cloud_imported_feedback
      (location_id,target_timestamp_sec,predicted_temp_c,actual_temp_c,local_hour,temperature_trend_c,
       cloud_cover_pct,solar_radiation_wm2,weather_code) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(locationId,row.targetTimestampSec,row.predictedTempC,row.actualTempC,row.localHour,
        row.temperatureTrendC,row.cloudCoverPct,row.solarRadiationWm2,row.weatherCode));
    let inserted = 0;
    for(let offset=0;offset<statements.length;offset+=100){
      const results=await env.DB.batch(statements.slice(offset,offset+100));
      for(const result of results) inserted+=Number(result.meta?.changes||0);
    }
    const lastTimestamp=rows[rows.length-1].targetTimestampSec;
    await env.DB.prepare(`UPDATE cloud_bootstrap_state SET uploaded_feedback=uploaded_feedback+?,
      last_uploaded_feedback_timestamp_sec=MAX(last_uploaded_feedback_timestamp_sec,?) WHERE location_id=?`)
      .bind(inserted,lastTimestamp,locationId).run();
    return json({ok:true,received:rows.length,inserted,lastUploadedFeedbackTimestampSec:lastTimestamp});
  }
  if (url.pathname === "/v1/bootstrap/feedback/complete" && request.method === "POST") {
    await ensureSchema(env);
    let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" },400); }
    const locationId=String(body.locationId||env.LOCATION_ID);
    const state=await bootstrapState(env,locationId);
    if(!state) return json({error:"Bootstrap was not started"},409);
    const count=await env.DB.prepare("SELECT COUNT(*) AS count FROM cloud_imported_feedback WHERE location_id=?")
      .bind(locationId).first<DbRow>();
    if(Number(count?.count||0)<Number(state.expected_feedback||0)){
      return json({error:"Existing feedback upload is incomplete",expectedRows:Number(state.expected_feedback||0),
        cloudRows:Number(count?.count||0)},409);
    }
    await env.DB.prepare("UPDATE cloud_bootstrap_state SET feedback_complete=1 WHERE location_id=?")
      .bind(locationId).run();
    return json({ok:true,feedbackRows:Number(count?.count||0)});
  }
  if (url.pathname === "/v1/bootstrap/complete" && request.method === "POST") {
    await ensureSchema(env);
    let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid JSON" },400); }
    const locationId = String(body.locationId || env.LOCATION_ID);
    const state = await bootstrapState(env,locationId);
    if (!state) return json({ error: "Bootstrap was not started" },409);
    const observationCount = await getObservationCount(env,locationId);
    if (observationCount < Number(state.expected_rows || 0)) {
      return json({ error: "Historical upload is incomplete", expectedRows: Number(state.expected_rows || 0), cloudRows: observationCount },409);
    }
    if (Number(state.feedback_complete || 0) !== 1) {
      return json({ error: "Existing verified forecast feedback has not finished uploading" },409);
    }
    await env.DB.prepare("UPDATE cloud_bootstrap_state SET complete=1,completed_at=? WHERE location_id=?")
      .bind(new Date().toISOString(),locationId).run();
    try { return json(await syncLocation(env,locationId)); }
    catch (error) { return json({ error: error instanceof Error ? error.message : "Cloud training failed" },422); }
  }
  if (url.pathname === "/v1/sync" && request.method === "POST") {
    await ensureSchema(env);
    let body: any = {}; try { body = await request.json(); } catch { /* default location */ }
    const locationId = String(body.locationId || env.LOCATION_ID);
    try { return json(await syncLocation(env,locationId)); }
    catch (error) { return json({ error: error instanceof Error ? error.message : "Cloud sync failed" },422); }
  }
  if (url.pathname === "/v1/training/status" && request.method === "GET") {
    await ensureSchema(env);
    const locationId = url.searchParams.get("locationId") || env.LOCATION_ID;
    return json({ok:true,locationId,training:await trainingStatus(env,locationId)});
  }
  if (url.pathname === "/v1/dashboard" && request.method === "GET") {
    await ensureSchema(env);
    const locationId = url.searchParams.get("locationId") || env.LOCATION_ID;
    return json(await dashboard(env,locationId));
  }
  if (url.pathname === "/v1/run" && request.method === "POST") {
    await ensureSchema(env);
    let body: any = {}; try { body = await request.json(); } catch { /* default location */ }
    try { return json(await syncLocation(env,String(body.locationId || env.LOCATION_ID))); }
    catch (error) { return json({ error: error instanceof Error ? error.message : "Cloud run failed" },422); }
  }
  return json({ error: "Not found" },404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request,env);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Unhandled cloud error" },500);
    }
  },
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    await ensureSchema(env);
    const rows = await env.DB.prepare("SELECT location_id FROM cloud_bootstrap_state WHERE complete=1").all<DbRow>();
    const runHourlySync = new Date(event.scheduledTime).getUTCMinutes() === 0;
    for (const row of rows.results || []) {
      const locationId = String(row.location_id);
      // A single minutely trigger handles both jobs. At minute zero it performs
      // the hourly collection first, then exactly one training checkpoint. This
      // avoids two concurrent Cron invocations racing the same D1 cursor.
      if (runHourlySync) {
        try { await syncLocation(env,locationId,event.scheduledTime); }
        catch (error) {
          // The next hourly run resumes from the persisted recovery cursor.
          console.error("TempLearn hourly cloud sync failed",locationId,error);
        }
      }
      try { await processTrainingStep(env,locationId); }
      catch (error) {
        // Training checkpoints make the next minute safe to retry.
        console.error("TempLearn staged training step failed",locationId,error);
      }
    }
  }
};
