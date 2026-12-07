// Claude backend: a drop-in for ollama.js#chatJson, used when AI_BACKEND=claude.
//
// Takes the same Ollama-style message list the routes already build
// ({role, content, images?: base64[]}) and returns the same
// {raw, parsed, evalCount} shape, throwing the same OllamaError kinds, so the
// routes, prompts and normalizers are shared verbatim between both backends.
//
// Every successful call reports its estimated cost to the spend tracker
// (lib/spend.js), which is what enforces the monthly cap.
import { OllamaError } from './ollama.js';

let clientPromise = null;

/** Lazy import: the PC (Ollama) install never needs the SDK loaded. */
function getClient() {
  if (!clientPromise) {
    clientPromise = import('@anthropic-ai/sdk').then(({ default: Anthropic }) => ({
      Anthropic,
      // Retries are off: the route timeouts are tight, and a retry would blow them.
      client: new Anthropic({ maxRetries: 0 }),
    }));
  }
  return clientPromise;
}

export function claudeConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

/** Ollama-style messages -> {system, messages} for the Messages API. */
function toClaudeMessages(messages, mime) {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.images?.length) {
      out.push({
        role: m.role,
        content: [
          ...m.images.map((data) => ({
            type: 'image',
            source: { type: 'base64', media_type: mime || 'image/jpeg', data },
          })),
          { type: 'text', text: m.content },
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return { system, messages: out };
}

function parseJsonLoose(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw new OllamaError('parse', 'model did not return JSON');
  }
}

/**
 * @param {object} o
 * @param {string} o.model
 * @param {Array<{role:string, content:string, images?:string[]}>} o.messages
 * @param {number} o.timeoutMs
 * @param {number} [o.numPredict]  visible-output budget; thinking gets headroom on top
 * @param {string} [o.mime]        media type of any attached image
 * @param {'low'|'medium'|'high'} [o.effort]
 * @param {AbortSignal} [o.signal]
 * @param {(usage: object, model: string) => void} [o.onUsage]
 */
export async function claudeChatJson({
  model,
  messages,
  timeoutMs,
  numPredict = 700,
  mime,
  effort = 'low',
  signal,
  onUsage,
}) {
  if (signal?.aborted) throw new OllamaError('aborted', 'client disconnected');
  const { Anthropic, client } = await getClient();
  const { system, messages: msgs } = toClaudeMessages(messages, mime);

  let response;
  try {
    response = await client.beta.messages.create(
      {
        model,
        // Adaptive thinking is on by default for this model; the extra room keeps
        // a long think from truncating the JSON answer.
        max_tokens: numPredict + 4000,
        system,
        messages: msgs,
        output_config: { effort },
        // If a safety classifier declines, retry on a fallback model in the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      },
      { timeout: timeoutMs, signal }
    );
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError) {
      throw new OllamaError('aborted', 'client disconnected mid-generation');
    }
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      throw new OllamaError('timeout', 'claude request timed out');
    }
    if (err instanceof Anthropic.APIConnectionError) {
      throw new OllamaError('unreachable', `claude unreachable: ${err.message}`);
    }
    if (err instanceof Anthropic.APIError) {
      throw new OllamaError('http', `claude HTTP ${err.status}: ${String(err.message).slice(0, 300)}`);
    }
    throw new OllamaError('unreachable', `claude call failed: ${err?.message || err}`);
  }

  // Bill before anything else can throw: the tokens were spent either way.
  try {
    onUsage?.(response.usage, response.model);
  } catch {
    /* accounting must never break a reply */
  }

  if (response.stop_reason === 'refusal') {
    throw new OllamaError('http', 'claude declined the request');
  }
  const raw = response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  return {
    raw,
    parsed: parseJsonLoose(raw),
    evalCount: response.usage?.output_tokens ?? 0,
  };
}
