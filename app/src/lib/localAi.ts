/**
 * Local AI service client — photo identification + AI-tailored care profiles.
 * Talks to the Claude-backed cloud server first, then the Ollama-backed one on Jamal's PC.
 * Every call requires a signed-in Firebase user (Authorization: Bearer <ID token>).
 *
 * Contract: never throw to the UI. Every export resolves to a typed result
 * so callers can render a quiet fallback instead of an error.
 */
import { currentUser } from './auth';
import type { MoisturePref, FertType, WaterSource, SoilType, LightType, PotSize, PotMaterial } from '../types';

export const CLOUD_AI_URL = 'https://plantaroo-ai.onrender.com';
export const LOCAL_AI_URL = 'https://jamal.taila00dc9.ts.net';

export type LocalAiFailureReason = 'offline' | 'rate_limited' | 'busy' | 'not_plant' | 'error';

export type LocalAiResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: LocalAiFailureReason; retryAfterS?: number };

export interface IdentifyCandidate {
  common_name: string;
  scientific_name: string;
  confidence: number; // 0–1
}

export interface IdentifyResult {
  candidates: IdentifyCandidate[];
  notes: string;
}

export interface AiProfile {
  species_baseline_days: number;
  moisture_pref: MoisturePref;
  feed_every_n_waterings: number;
  fert_type: FertType;
  carnivore: boolean;
  water_source: WaterSource;
  mist_every_days: number | null;
  clean_every_days: number | null;
  rationale: string;
  tips: string[];
}

export interface ProfileParams {
  name: string;
  scientific_name?: string;
  light_type: LightType;
  soil_type: SoilType;
  room?: string;
  pot_size?: PotSize;
  pot_material?: PotMaterial;
  pot_drainage?: boolean;
  notes?: string;
}

export type WateringVerdict = 'likely_overwatered' | 'likely_underwatered' | 'watering_ok' | 'unclear';

export interface DiagnoseEvent {
  type: 'water' | 'skip' | 'still_wet' | 'too_busy';
  days_ago: number;
}

export interface DiagnoseParams {
  image: string; // data URI, jpeg, 768px
  name: string;
  scientific_name?: string;
  light_type: LightType;
  soil_type: SoilType;
  moisture_pref: MoisturePref;
  days_since_watered: number | null;
  current_interval: number;
  watering_count: number;
  recent_events: DiagnoseEvent[]; // <=10, most recent first
  season: 'winter' | 'spring' | 'summer' | 'fall';
  notes?: string; // <=300 chars
  pot_size?: PotSize;
  pot_material?: PotMaterial;
  pot_drainage?: boolean;
  carnivore?: boolean;
}

export interface DiagnoseCause {
  cause: string;
  confidence: number; // 0-1
}

export interface DiagnoseResult {
  summary: string;
  watering_verdict: WateringVerdict;
  observations: string[];
  likely_causes: DiagnoseCause[];
  actions: string[];
  confidence: number; // 0-1
  not_a_plant: boolean;
}

const MOISTURE_PREFS: MoisturePref[] = ['moist', 'light_dry', 'moderate_dry', 'full_dry'];
const FERT_TYPES: FertType[] = ['balanced', 'orchid_30_10_10', 'high_phosphorus', 'none'];
const WATER_SOURCES: WaterSource[] = ['tap_ok', 'distilled_or_rain'];
const WATERING_VERDICTS: WateringVerdict[] = [
  'likely_overwatered',
  'likely_underwatered',
  'watering_ok',
  'unclear',
];

async function authHeaders(): Promise<Record<string, string> | null> {
  const user = currentUser();
  if (!user) return null;
  try {
    const token = await user.getIdToken();
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  } catch {
    return null;
  }
}

async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  if (externalSignal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), ms);
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function reasonFromStatus(status: number, body: any): LocalAiFailureReason {
  const code = body && typeof body === 'object' ? body.error : undefined;
  if (status === 429 || code === 'rate_limited') return 'rate_limited';
  if (status === 503 || code === 'busy') return 'busy';
  if (status === 504 || code === 'model_timeout') return 'busy';
  return 'error';
}

/**
 * Two interchangeable servers run the same API (local-ai/server.js):
 *  - CLOUD: Render, backed by Claude. Always reachable, but sleeps when idle
 *    (first wake ~30–50 s) and turns itself off past its monthly spend cap.
 *  - LOCAL: Jamal's PC via Tailscale Funnel, backed by Ollama. Free, PC-dependent.
 * Calls go to the cloud first and fall back to the PC on any server-side failure.
 */
const BASES = [CLOUD_AI_URL, LOCAL_AI_URL] as const;

/** GET /health per server. Positive results cached 60 s; a failed cloud probe
 *  only 10 s, because the probe itself wakes a sleeping Render instance. */
const healthCache = new Map<string, { at: number; ok: boolean }>();

async function serverHealthy(base: string): Promise<boolean> {
  const now = Date.now();
  const cached = healthCache.get(base);
  const ttl = cached?.ok || base !== CLOUD_AI_URL ? 60_000 : 10_000;
  if (cached && now - cached.at < ttl) return cached.ok;
  let ok = false;
  try {
    ok = await withTimeout(async (signal) => {
      const res = await fetch(`${base}/health`, { signal });
      if (!res.ok) return false;
      const body = await res.json().catch(() => null);
      return !!body?.ok;
    }, 4_000);
  } catch {
    ok = false;
  }
  healthCache.set(base, { at: now, ok });
  return ok;
}

/** True if either server can take a request. */
export async function localAiAvailable(): Promise<boolean> {
  const results = await Promise.all(BASES.map(serverHealthy));
  return results.some(Boolean);
}

/** Fire-and-forget: nudge the cloud server awake before the user needs it. */
export function warmAi(): void {
  fetch(`${CLOUD_AI_URL}/health`).catch(() => {});
}

async function postWithFallback<T>(
  path: string,
  payload: unknown,
  timeoutMs: number,
  validate: (body: any) => T | null,
  externalSignal?: AbortSignal,
): Promise<LocalAiResult<T>> {
  const headers = await authHeaders();
  if (!headers) return { ok: false, reason: 'offline' };
  const body = JSON.stringify(payload);
  let last: LocalAiResult<T> = { ok: false, reason: 'offline' };
  for (const base of BASES) {
    if (externalSignal?.aborted) return last;
    if (!(await serverHealthy(base))) continue;
    try {
      const res = await withTimeout(
        (signal) => fetch(`${base}${path}`, { method: 'POST', headers, body, signal }),
        timeoutMs,
        externalSignal,
      );
      const json = await res.json().catch(() => null);
      if (res.ok) {
        const validated = validate(json);
        if (validated) return { ok: true, data: validated };
        last = { ok: false, reason: 'error' };
      } else {
        last = { ok: false, reason: reasonFromStatus(res.status, json), retryAfterS: json?.retry_after_s };
        // Out of budget / down: stop routing here until the next health check.
        if (res.status === 503) healthCache.set(base, { at: Date.now(), ok: false });
      }
    } catch {
      if (externalSignal?.aborted) return { ok: false, reason: 'offline' };
      last = { ok: false, reason: 'offline' };
      healthCache.set(base, { at: Date.now(), ok: false });
    }
  }
  return last;
}

export async function identifyPlant(
  imageDataUri: string,
  opts?: { signal?: AbortSignal },
): Promise<LocalAiResult<IdentifyResult>> {
  const result = await postWithFallback('/api/identify', { image: imageDataUri }, 70_000, validateIdentifyResult, opts?.signal);
  if (result.ok && result.data.candidates.length === 0) return { ok: false, reason: 'not_plant' };
  return result;
}

export async function generateProfile(
  params: ProfileParams,
  opts?: { signal?: AbortSignal },
): Promise<LocalAiResult<AiProfile>> {
  return postWithFallback('/api/profile', params, 60_000, validateAiProfile, opts?.signal);
}

export async function diagnosePlant(
  params: DiagnoseParams,
  opts?: { signal?: AbortSignal },
): Promise<LocalAiResult<DiagnoseResult>> {
  return postWithFallback('/api/diagnose', params, 70_000, validateDiagnoseResult, opts?.signal);
}

// ---- validation helpers — coerce/reject defensively before trusting the model output ----

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateIdentifyResult(body: any): IdentifyResult | null {
  if (!body || !Array.isArray(body.candidates)) return null;
  const candidates: IdentifyCandidate[] = [];
  for (const c of body.candidates) {
    if (!c || typeof c.common_name !== 'string' || !c.common_name.trim()) continue;
    const confidence = isFiniteNumber(c.confidence) ? Math.max(0, Math.min(1, c.confidence)) : 0;
    candidates.push({
      common_name: c.common_name.trim(),
      scientific_name: typeof c.scientific_name === 'string' ? c.scientific_name.trim() : '',
      confidence,
    });
  }
  return { candidates: candidates.slice(0, 3), notes: typeof body.notes === 'string' ? body.notes : '' };
}

function validateAiProfile(body: any): AiProfile | null {
  if (!body) return null;
  if (!isFiniteNumber(body.species_baseline_days)) return null;
  const baseline = Math.round(Math.max(1, Math.min(90, body.species_baseline_days)));
  if (!MOISTURE_PREFS.includes(body.moisture_pref)) return null;
  if (!isFiniteNumber(body.feed_every_n_waterings)) return null;
  const feedEvery = Math.round(Math.max(0, Math.min(30, body.feed_every_n_waterings)));
  if (!FERT_TYPES.includes(body.fert_type)) return null;
  if (typeof body.carnivore !== 'boolean') return null;
  if (!WATER_SOURCES.includes(body.water_source)) return null;
  const mist =
    body.mist_every_days === null || body.mist_every_days === undefined
      ? null
      : isFiniteNumber(body.mist_every_days)
        ? Math.round(Math.max(1, Math.min(90, body.mist_every_days)))
        : null;
  const clean =
    body.clean_every_days === null || body.clean_every_days === undefined
      ? null
      : isFiniteNumber(body.clean_every_days)
        ? Math.round(Math.max(1, Math.min(90, body.clean_every_days)))
        : null;
  return {
    species_baseline_days: baseline,
    moisture_pref: body.moisture_pref,
    feed_every_n_waterings: feedEvery,
    fert_type: body.fert_type,
    carnivore: body.carnivore,
    water_source: body.water_source,
    mist_every_days: mist,
    clean_every_days: clean,
    rationale: typeof body.rationale === 'string' ? body.rationale : '',
    tips: Array.isArray(body.tips) ? body.tips.filter((t: unknown) => typeof t === 'string') : [],
  };
}

function validateDiagnoseResult(body: any): DiagnoseResult | null {
  if (!body || typeof body.summary !== 'string') return null;
  const verdict = WATERING_VERDICTS.includes(body.watering_verdict) ? body.watering_verdict : 'unclear';
  const observations = Array.isArray(body.observations)
    ? body.observations.filter((o: unknown) => typeof o === 'string').slice(0, 8)
    : [];
  const likely_causes = Array.isArray(body.likely_causes)
    ? body.likely_causes
        .filter((c: any) => c && typeof c.cause === 'string')
        .map((c: any) => ({
          cause: c.cause,
          confidence: isFiniteNumber(c.confidence) ? Math.max(0, Math.min(1, c.confidence)) : 0,
        }))
        .slice(0, 3)
    : [];
  const actions = Array.isArray(body.actions)
    ? body.actions.filter((a: unknown) => typeof a === 'string').slice(0, 8)
    : [];
  const confidence = isFiniteNumber(body.confidence) ? Math.max(0, Math.min(1, body.confidence)) : 0;
  return {
    summary: body.summary,
    watering_verdict: verdict,
    observations,
    likely_causes,
    actions,
    confidence,
    not_a_plant: body.not_a_plant === true,
  };
}
