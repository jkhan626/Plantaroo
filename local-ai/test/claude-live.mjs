// Live check of the Claude backend: one identify, one profile, one diagnose,
// through the same prompts + normalizers the server uses. Costs ~2 cents.
//   ANTHROPIC_API_KEY=... node test/claude-live.mjs
import { readFileSync } from 'node:fs';
import { claudeChatJson } from '../lib/claude.js';
import { costOf } from '../lib/spend.js';
import {
  IDENTIFY_SYSTEM,
  IDENTIFY_USER,
  PROFILE_SYSTEM,
  profileUserPrompt,
  DIAGNOSE_SYSTEM,
  diagnoseUserPrompt,
} from '../lib/prompts.js';
import {
  normalizeIdentify,
  normalizeProfile,
  normalizeDiagnose,
  validateProfileBody,
  validateDiagnoseBody,
} from '../lib/normalize.js';

const model = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
let total = 0;
const onUsage = (u) => (total += costOf(u));
const img = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url)).toString('base64');

async function timed(label, fn) {
  const t0 = Date.now();
  const out = await fn();
  console.log(`\n== ${label} (${Date.now() - t0} ms)`);
  console.log(JSON.stringify(out, null, 2));
  if (!out) process.exitCode = 1;
}

await timed('identify monstera.jpg', async () => {
  const r = await claudeChatJson({
    model, timeoutMs: 50_000, numPredict: 400, mime: 'image/jpeg', onUsage,
    messages: [
      { role: 'system', content: IDENTIFY_SYSTEM },
      { role: 'user', content: IDENTIFY_USER, images: [img('monstera.jpg')] },
    ],
  });
  return normalizeIdentify(r.parsed);
});

await timed('profile Monstera deliciosa', async () => {
  const body = validateProfileBody({ name: 'Monstera deliciosa', light_type: 'natural', soil_type: 'chunky_aroid', room: 'Living room' });
  const r = await claudeChatJson({
    model, timeoutMs: 25_000, numPredict: 700, onUsage,
    messages: [
      { role: 'system', content: PROFILE_SYSTEM },
      { role: 'user', content: profileUserPrompt(body.value) },
    ],
  });
  return normalizeProfile(r.parsed);
});

await timed('diagnose chlorosis.jpg', async () => {
  const body = validateDiagnoseBody({
    image: 'x', name: 'Pothos', light_type: 'natural', soil_type: 'regular_perlite', moisture_pref: 'light_dry',
    days_since_watered: 2, current_interval: 7, watering_count: 12,
    recent_events: [{ type: 'water', days_ago: 2 }, { type: 'still_wet', days_ago: 6 }], season: 'winter',
  });
  if (!body.ok) throw new Error(body.detail);
  const r = await claudeChatJson({
    model, timeoutMs: 35_000, numPredict: 700, mime: 'image/jpeg', effort: 'medium', onUsage,
    messages: [
      { role: 'system', content: DIAGNOSE_SYSTEM },
      { role: 'user', content: diagnoseUserPrompt(body.value), images: [img('chlorosis.jpg')] },
    ],
  });
  return normalizeDiagnose(r.parsed, { carnivore: false });
});

console.log(`\nEstimated cost of this run: $${total.toFixed(4)}`);
