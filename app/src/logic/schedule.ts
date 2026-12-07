/**
 * CORE WATERING ALGORITHM — ported verbatim from the web app.
 *
 * Key invariants (do not change without reading the web app's CLAUDE.md):
 *  - learned_interval and seasonal_multiplier are ALWAYS separate; the
 *    multiplier is applied at display time, never stored.
 *  - The species baseline is blended in as a prior (weight 2) so a single
 *    gap can't hijack the schedule; it only drifts as real gaps accumulate.
 *  - The clamp keeps the learned interval within 0.5x–2x the soil-adjusted
 *    baseline.
 */
import type { Plant, LightType } from '../types';
import { SOIL_TABLE } from './constants';

const MS_PER_DAY = 86_400_000;

// ---- seasonal multiplier (display-time only, never stored) -------------
export function getSeasonalMultiplier(lightType: LightType): number {
  if (lightType === 'grow') return 1.0;
  const month = new Date().getMonth() + 1; // 1-12
  if (month >= 11 || month <= 2) return 1.3; // Nov–Feb
  if (month === 9 || month === 10) return 1.15; // Sep–Oct
  return 1.0;
}

export function getSeasonLabel(): string {
  const m = new Date().getMonth() + 1;
  if (m >= 11 || m <= 2) return 'Winter';
  if (m >= 3 && m <= 5) return 'Spring';
  if (m >= 6 && m <= 8) return 'Summer';
  return 'Fall';
}

// ---- effective starting interval (soil-adjusted baseline) --------------
export function getEffectiveStartingInterval(plant: Plant): number {
  const soil = SOIL_TABLE[plant.soil_type];
  if (!soil || soil.mult === null) return 2; // carnivore peat: kept wet
  return plant.species_baseline_days * soil.mult;
}

// ---- learned interval (baseline prior + rolling last-5 gaps) -----------
export function getLearnedInterval(plant: Plant): number {
  const baseline = getEffectiveStartingInterval(plant);
  const gaps = plant.recent_valid_gaps || [];
  if (gaps.length === 0) return baseline;
  const PRIOR = 2; // baseline weighted as 2 pseudo-observations
  let sum = baseline * PRIOR;
  for (let i = 0; i < gaps.length; i++) sum += gaps[i];
  return sum / (PRIOR + gaps.length);
}

export function getClampedInterval(plant: Plant): number {
  const starting = getEffectiveStartingInterval(plant);
  const ci = getLearnedInterval(plant);
  const lo = starting * 0.5;
  const hi = starting * 2.0;
  return Math.max(lo, Math.min(hi, ci));
}

export function getNextDueDate(plant: Plant): Date | null {
  if (!plant.last_watered) return null; // never watered
  const clamped = getClampedInterval(plant);
  const seasonal = getSeasonalMultiplier(plant.light_type);
  let effective = clamped * seasonal;
  // Watered early last cycle: check again after the gap that was just observed.
  if (plant.check_after_days && plant.check_after_days > 0) {
    effective = Math.min(effective, plant.check_after_days);
  }
  const last = new Date(plant.last_watered);
  return new Date(last.getTime() + effective * MS_PER_DAY);
}

// ---- owner schedule adjustment ("water more / less often") -------------
/** Bounds for the "every N days" control. */
export const MIN_SCHEDULE_DAYS = 1;
export const MAX_SCHEDULE_DAYS = 90;
const MAX_ADJUSTMENTS_KEPT = 20;

/** The cadence the owner actually experiences: clamped interval × season. */
export function getEffectiveIntervalDays(plant: Plant): number {
  return getClampedInterval(plant) * getSeasonalMultiplier(plant.light_type);
}

/** Carnivore peat is kept wet on a fixed 2-day check, so it can't be tuned. */
export function canAdjustSchedule(plant: Plant): boolean {
  const soil = SOIL_TABLE[plant.soil_type];
  return !!soil && soil.mult !== null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Rescale a plant's schedule so its effective cadence becomes `targetDays`.
 *
 * Every term of the interval math is linear in (baseline, gaps): the prior
 * blend, the 0.5x–2x clamp and the seasonal multiplier all scale together. So
 * multiplying the baseline AND the learned gaps by the same factor moves the
 * displayed cadence by exactly that factor. Learning then carries on from the
 * new rhythm: gaps observed after the change already match it, so the
 * adjustment does not compound the way a stored multiplier on top of learning
 * would. Mutates `plant`; never touches last_watered (or any stored due date —
 * there is none). The seasonal multiplier stays display-time only.
 */
export function rescaleSchedule(plant: Plant, targetDays: number): number {
  const current = getEffectiveIntervalDays(plant);
  const target = Math.max(MIN_SCHEDULE_DAYS, Math.min(MAX_SCHEDULE_DAYS, targetDays));
  if (!canAdjustSchedule(plant) || !(current > 0)) return 1;
  const factor = target / current;
  if (Math.abs(factor - 1) < 1e-6) return 1;

  plant.species_baseline_days = round2(plant.species_baseline_days * factor);
  plant.recent_valid_gaps = (plant.recent_valid_gaps || []).map((g) => round2(g * factor));
  // A pending early-check is part of this cycle's cadence: move it the same way.
  if (plant.check_after_days && plant.check_after_days > 0) {
    plant.check_after_days = round2(plant.check_after_days * factor);
  }
  plant.current_interval = getLearnedInterval(plant);
  const log = (plant.schedule_adjustments || []).slice();
  log.push({ at: new Date().toISOString(), factor });
  plant.schedule_adjustments = log.slice(-MAX_ADJUSTMENTS_KEPT);
  return factor;
}

/**
 * Product of the owner adjustments made after a gap ended at `iso`. A gap that
 * was in the learning buffer when an adjustment happened got scaled by it, so a
 * rebuild from raw history multiplies the recomputed gap by the same amount.
 */
export function adjustmentFactorAfter(plant: Plant, iso: string): number {
  const t = new Date(iso).getTime();
  let f = 1;
  for (const a of plant.schedule_adjustments || []) {
    if (new Date(a.at).getTime() > t) f *= a.factor;
  }
  return f;
}

/** YYYY-MM-DD in local time (matches the watering-summary convention). */
function toYMD(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Every date (YYYY-MM-DD) a plant should be watered within an away window
 * [start, end], used to build a plant-sitter schedule. Steps from the plant's
 * real next-due date by its clamped × seasonal interval. A plant that is
 * already overdue at the window start gets its first watering on day one of the
 * window (the sitter can't water it in the past), then continues at interval.
 * Never-watered plants return [] (no learned cadence to project yet).
 */
export function getDueDatesInWindow(plant: Plant, start: Date, end: Date): string[] {
  const first = getNextDueDate(plant);
  if (!first) return [];
  const clamped = getClampedInterval(plant);
  const seasonal = getSeasonalMultiplier(plant.light_type);
  const stepMs = Math.max(1, clamped * seasonal) * MS_PER_DAY;

  const s = new Date(start);
  s.setHours(0, 0, 0, 0);
  const e = new Date(end);
  e.setHours(23, 59, 59, 999);

  // Anchor on the real due date, but never before the window (overdue → day one).
  let cur = first.getTime() < s.getTime() ? new Date(s) : new Date(first);
  const out: string[] = [];
  for (; cur.getTime() <= e.getTime(); cur = new Date(cur.getTime() + stepMs)) {
    const ymd = toYMD(cur);
    if (out[out.length - 1] !== ymd) out.push(ymd);
  }
  return out;
}

/** True while a "still wet" snooze is active (hidden from To Do until next day). */
export function isSnoozed(plant: Plant, now: Date = new Date()): boolean {
  return !!plant.snooze_until && new Date(plant.snooze_until).getTime() > now.getTime();
}

/** Whole-day delta until due. -Infinity = never watered (needs water now). */
export function getDaysUntilDue(plant: Plant): number {
  const due = getNextDueDate(plant);
  if (!due) return -Infinity;
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const d = new Date(due);
  d.setHours(0, 0, 0, 0);
  return Math.round((d.getTime() - now.getTime()) / MS_PER_DAY);
}

/** Push a new valid gap into the rolling window of 5 and recache the interval. */
export function updateIntervalFromGap(plant: Plant, gap: number): void {
  const gaps = (plant.recent_valid_gaps || []).slice();
  gaps.push(gap);
  if (gaps.length > 5) gaps.shift();
  plant.recent_valid_gaps = gaps;
  plant.current_interval = getLearnedInterval(plant);
}

// ---- display helpers ---------------------------------------------------
export function isWateredToday(plant: Plant): boolean {
  if (!plant.last_watered) return false;
  const lw = new Date(plant.last_watered);
  const now = new Date();
  return (
    lw.getFullYear() === now.getFullYear() &&
    lw.getMonth() === now.getMonth() &&
    lw.getDate() === now.getDate()
  );
}

export interface DueText {
  text: string;
  status: 'never' | 'overdue' | 'today' | 'soon' | 'later';
}

export function getDueText(plant: Plant): DueText {
  if (!plant.last_watered) return { text: 'Never watered', status: 'never' };
  if (isSnoozed(plant)) return { text: 'Still wet — check tomorrow', status: 'later' };
  const d = getDaysUntilDue(plant);
  if (d < -1) return { text: `${Math.abs(d)}d overdue`, status: 'overdue' };
  if (d === -1) return { text: '1d overdue', status: 'overdue' };
  if (d === 0) return { text: 'Due today', status: 'today' };
  if (d === 1) return { text: 'Due tomorrow', status: 'soon' };
  if (d === 2) return { text: 'In 2 days', status: 'soon' };
  return { text: `In ${d} days`, status: 'later' };
}

/** Short relative label for a last-watered date, e.g. "Today", "3d ago". */
export function relativeDayLabel(iso: string | null): string {
  if (!iso) return 'Never';
  const then = new Date(iso);
  then.setHours(0, 0, 0, 0);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const days = Math.round((now.getTime() - then.getTime()) / MS_PER_DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return then.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Format a Date for the "next due" detail row. */
export function formatDueDate(plant: Plant): string {
  const due = getNextDueDate(plant);
  if (!due) return 'After first watering';
  if (isSnoozed(plant)) return 'Still wet — check tomorrow';
  const d = getDaysUntilDue(plant);
  if (d < -1) return `${Math.abs(d)} days overdue`;
  if (d === -1) return '1 day overdue';
  if (d === 0) return 'Today';
  if (d === 1) return 'Tomorrow';
  return due.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
