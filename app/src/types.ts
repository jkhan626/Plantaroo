/** Domain types — mirror the field names used by the original web app's data model. */

export type MoisturePref = 'moist' | 'light_dry' | 'moderate_dry' | 'full_dry';
export type FertType = 'balanced' | 'orchid_30_10_10' | 'high_phosphorus' | 'none';
export type WaterSource = 'tap_ok' | 'distilled_or_rain';
export type LightType = 'natural' | 'grow';
export type SoilType =
  | 'chunky_aroid'
  | 'orchid_bark'
  | 'sphagnum_moss'
  | 'regular_perlite'
  | 'cactus_gritty'
  | 'carnivore_peat';
export type PotSize = 'small' | 'medium' | 'large';
export type PotMaterial = 'terracotta' | 'plastic' | 'glazed' | 'other';

/** The 6-field care profile resolved from the local DB (or manual entry). */
export interface PlantProfile {
  species_baseline_days: number;
  moisture_pref: MoisturePref;
  feed_every_n_waterings: number;
  fert_type: FertType;
  carnivore: boolean;
  water_source: WaterSource;
  /** Optional task defaults (Phase 2) — 0/undefined means the task is off. */
  mist_every_days?: number;
  clean_every_days?: number;
}

export interface Plant extends PlantProfile {
  id: number;
  name: string;
  room: string;
  light_type: LightType;
  soil_type: SoilType;
  photo: string | null; // data URI (base64) or null
  photo_history?: Array<{ date: string; photo: string }>; // timestamped photo history
  current_interval: number;
  recent_valid_gaps: number[];
  last_watered: string | null; // ISO timestamp
  last_fertilized: string | null;
  last_fed_at_count: number;
  no_fert_until: string | null; // ISO timestamp
  watering_count: number;
  notes: string;
  created_at: string;
  /** Care-task anchors (Phase 2) — all optional; due dates are computed, never stored. */
  last_misted?: string | null;
  last_cleaned?: string | null;
  last_pruned?: string | null;
  last_repotted?: string | null;
  /** "Still wet" snooze: hide from the To Do list until this ISO time (next day). */
  snooze_until?: string | null;
  /** Owner reported the soil still wet on this date, in the current watering cycle. */
  still_wet_at?: string | null;
  /**
   * Watered early last time: prompt a check after this many days (the gap that
   * was just observed) instead of waiting out the full learned interval. Lasts
   * one cycle — reset on every watering. Never feeds the learning model.
   */
  check_after_days?: number | null;
  /**
   * Owner's "water more / less often" adjustments, oldest first. Each one
   * rescaled the baseline and the learning buffer by `factor` at time `at`.
   * Kept so a history rebuild (unwater) can re-apply the same scaling to the
   * gaps it recomputes from raw events. Never holds due dates or seasonal data.
   */
  schedule_adjustments?: Array<{ at: string; factor: number }>;
  /** Rationale from the AI-tailored schedule shown at add time, if generated. */
  ai_rationale?: string;
  /** Optional pot details — inform the tailored schedule; never required. */
  pot_size?: PotSize;
  pot_material?: PotMaterial;
  pot_drainage?: boolean;
}

export type HistoryType =
  | 'Watered'
  | 'Watered + Fed'
  | 'Skipped'
  | 'Repotted'
  | 'Misted'
  | 'Cleaned'
  | 'Pruned'
  | 'Still wet';

export type LateReason = 'Still wet' | 'Too busy' | null;

export interface HistoryEntry {
  id: number;
  plantId: number;
  plantName: string;
  date: string; // ISO timestamp
  type: HistoryType;
  lateReason: LateReason;
}

/** Growth journal entry (Phase 4) — own doc so plant docs stay small. */
export interface JournalEntry {
  id: number;
  plant_id: number;
  date: string; // ISO timestamp
  photo: string | null; // data URI (~800px JPEG) or null for note-only
  note: string;
}

export type Store = 'plants' | 'history' | 'profileCache' | 'journal';
