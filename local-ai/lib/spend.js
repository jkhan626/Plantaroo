// Monthly Claude spend cap.
//
// Every Claude reply reports its token usage here; once the estimated spend for
// the current calendar month (UTC) reaches AI_MONTHLY_CAP_USD, the Claude routes
// answer 503 `ai_budget_exhausted` and /health reports not-ok, so the app falls
// back to the PC (Ollama) or to its bundled plant database.
//
// Persistence: Render's free tier sleeps and restarts, which would wipe an
// in-memory counter. When FIREBASE_SERVICE_ACCOUNT (the service-account JSON) is
// set, the running total lives in Firestore at aiSpend/{YYYY-MM} and is reloaded
// on boot. Without it the counter is memory-only, and /api/status says so.
//
// The figure is an ESTIMATE from token counts x list price. The Console's spend
// limit is the authoritative backstop; set it too.

const PRICE_IN = Number(process.env.CLAUDE_INPUT_USD_PER_MTOK || 2); // Sonnet 5.5
const PRICE_OUT = Number(process.env.CLAUDE_OUTPUT_USD_PER_MTOK || 10);

export function monthKey(d = new Date()) {
  return d.toISOString().slice(0, 7); // YYYY-MM, UTC
}

/** USD for one response's usage block. Output tokens include thinking. */
export function costOf(usage) {
  if (!usage) return 0;
  const input =
    (usage.input_tokens || 0) +
    (usage.cache_creation_input_tokens || 0) * 1.25 +
    (usage.cache_read_input_tokens || 0) * 0.1;
  const output = usage.output_tokens || 0;
  return (input * PRICE_IN + output * PRICE_OUT) / 1_000_000;
}

export class SpendTracker {
  /**
   * @param {object} o
   * @param {number} o.capUsd
   * @param {string} [o.serviceAccountJson]
   * @param {(f: object) => void} [o.log]
   */
  constructor({ capUsd, serviceAccountJson, log = () => {} }) {
    this.capUsd = capUsd;
    this.log = log;
    this.month = monthKey();
    this.usd = 0;
    this.calls = 0;
    this.db = null;
    this.FieldValue = null;
    this.persisted = false;
    this.ready = serviceAccountJson ? this.#connect(serviceAccountJson) : Promise.resolve();
  }

  async #connect(json) {
    try {
      const { initializeApp, cert } = await import('firebase-admin/app');
      const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
      const app = initializeApp({ credential: cert(JSON.parse(json)) }, 'spend');
      this.db = getFirestore(app);
      this.FieldValue = FieldValue;
      await this.#load();
      this.persisted = true;
      this.log({ evt: 'spend_loaded', month: this.month, usd: round(this.usd), cap: this.capUsd });
    } catch (err) {
      // Fail CLOSED: if we cannot read how much was already spent this month, we
      // cannot honour the cap, so Claude stays off until the config is fixed.
      this.loadError = String(err?.message || err).slice(0, 200);
      this.log({ evt: 'error', reason: 'spend_store_unavailable', detail: this.loadError });
    }
  }

  async #load() {
    const snap = await this.db.collection('aiSpend').doc(this.month).get();
    const remote = snap.exists ? Number(snap.data().usd) || 0 : 0;
    this.usd = Math.max(this.usd, remote);
  }

  #rollMonth() {
    const m = monthKey();
    if (m !== this.month) {
      this.month = m;
      this.usd = 0;
      this.calls = 0;
    }
  }

  /** True while Claude calls are allowed. */
  allowed() {
    this.#rollMonth();
    if (this.loadError) return false;
    return this.usd < this.capUsd;
  }

  /** Record one response. */
  record(usage, model) {
    this.#rollMonth();
    const usd = costOf(usage);
    this.usd += usd;
    this.calls++;
    if (this.db) {
      this.db
        .collection('aiSpend')
        .doc(this.month)
        .set({ usd: this.FieldValue.increment(usd), calls: this.FieldValue.increment(1), model }, { merge: true })
        .catch((err) =>
          this.log({ evt: 'warn', reason: 'spend_write_failed', detail: String(err?.message || err).slice(0, 200) })
        );
    }
    if (this.usd >= this.capUsd && this.usd - usd < this.capUsd) {
      this.log({ evt: 'warn', reason: 'ai_budget_exhausted', month: this.month, usd: round(this.usd), cap: this.capUsd });
    }
    return usd;
  }

  status() {
    this.#rollMonth();
    return {
      month: this.month,
      usd: round(this.usd),
      cap_usd: this.capUsd,
      calls: this.calls,
      allowed: this.allowed(),
      persisted: this.persisted,
      ...(this.loadError ? { load_error: this.loadError } : {}),
    };
  }
}

function round(n) {
  return Math.round(n * 10000) / 10000;
}
