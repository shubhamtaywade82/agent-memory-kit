import type {
  ObservationCompressor,
  ObservationDraft,
  Observation,
  ObservationType,
  SessionSummary,
  ToolEventInput,
} from '../core/types.js';
import { estimateTokens } from '../core/token-estimator.js';
import { parseProviderUrl, postJson, providerFailure, type ProviderDestination } from './secure-http.js';

const ALLOWED_TYPES = new Set<ObservationType>([
  'decision', 'bugfix', 'feature', 'refactor', 'discovery', 'change', 'security_alert', 'test', 'other',
]);

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export class RuleBasedCompressor implements ObservationCompressor {
  compress(event: ToolEventInput): ObservationDraft {
    const input = event.input.trim();
    const output = event.output.trim();
    const text = `${event.toolName}: ${output || input}`.replace(/\s+/g, ' ').trim();
    const action = event.toolName.toLowerCase();
    const type: ObservationType = /test|spec/.test(action) ? 'test'
      : /edit|write|patch/.test(action) ? 'change'
        : /search|grep|glob|read/.test(action) ? 'discovery' : 'other';
    const title = (text || `${event.toolName} executed`).slice(0, 110);
    const files = unique([...(event.filesRead ?? []), ...(event.filesChanged ?? [])]).slice(0, 30);
    const facts = unique([
      input ? `Input: ${input.slice(0, 420)}` : '',
      output ? `Result: ${output.slice(0, 700)}` : '',
      ...(event.filesChanged ?? []).map((file) => `Changed file: ${file}`),
    ]).slice(0, 8);
    const narrative = [
      `${event.toolName} was used.`,
      output ? `Result: ${output.slice(0, 700)}` : 'No tool output was provided.',
    ].join(' ');
    return { type, title, narrative, facts, files };
  }

  summarize(input: { prompt: string; observations: Observation[] }): SessionSummary {
    const observations = input.observations;
    return {
      request: input.prompt,
      investigated: unique(observations.filter((item) => item.type === 'discovery').map((item) => item.title)).slice(0, 12),
      learned: unique(observations.flatMap((item) => item.facts)).slice(0, 16),
      completed: unique(observations.filter((item) => ['change', 'bugfix', 'feature', 'refactor', 'test'].includes(item.type)).map((item) => item.title)).slice(0, 12),
      nextSteps: nextStepsFrom(observations),
    };
  }
}

const NEXT_STEP_MARKER = /\b(?:TODO|FIXME|NEXT|follow[- ]up)\s*:\s*(.+)/i;

/** Next steps come only from explicit markers in recorded evidence. They are never inferred from prose. */
function nextStepsFrom(observations: Observation[]): string[] {
  const steps: string[] = [];
  for (const observation of observations) {
    for (const text of [...observation.facts, observation.narrative]) {
      const step = NEXT_STEP_MARKER.exec(text)?.[1]?.trim().slice(0, 200);
      if (step) steps.push(step);
    }
  }
  return unique(steps).slice(0, 8);
}

export interface OpenAICompatibleOptions {
  /** https, or http for a loopback host only. No credentials, query or fragment. */
  baseUrl: string;
  model: string;
  /** Sent as a bearer token to the origin of baseUrl and nowhere else. Redirects are refused. */
  apiKey?: string;
  timeoutMs?: number;
  /** Accept loopback, RFC 1918, ULA and CGNAT addresses for a remote name (a trusted local deployment). */
  allowPrivateNetwork?: boolean;
}

/** Calls an OpenAI-compatible chat-completions endpoint (including Ollama's /v1 endpoint). */
export class OpenAICompatibleCompressor implements ObservationCompressor {
  private readonly destination: ProviderDestination;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.destination = parseProviderUrl(options.baseUrl, { allowPrivateNetwork: options.allowPrivateNetwork === true });
  }

  private async complete(system: string, user: string): Promise<string> {
    let payload: unknown;
    try {
      payload = await postJson(this.destination, '/chat/completions', {
        model: this.options.model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }, {
        ...(this.options.apiKey ? { credential: this.options.apiKey } : {}),
        timeoutMs: this.options.timeoutMs ?? 30_000,
      });
    } catch (error) {
      throw providerFailure('Compressor request failed', error);
    }
    if (!payload || typeof payload !== 'object') throw new Error('Compressor returned an invalid response');
    const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
    const content = choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('Compressor response did not contain message content');
    return content;
  }

  async compress(event: ToolEventInput): Promise<ObservationDraft> {
    const prompt = [
      'Convert this single coding-agent tool event into one concise memory observation.',
      'Only state facts present in the event. Never infer a decision, success, cause, or result that is not explicit.',
      'Return JSON with keys: type, title, narrative, facts (string array), files (string array).',
      `Allowed type values: ${[...ALLOWED_TYPES].join(', ')}.`,
      'Keep title under 110 characters, narrative under 700 characters, facts at most 8, files at most 30.',
      'Do not reproduce secrets or private content.',
      `Event: ${JSON.stringify(event)}`,
    ].join('\n');
    const raw = await this.complete('You are a factual engineering note-taker. Emit valid JSON only.', prompt);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('Compressor JSON was not an object');
    const value = parsed as Record<string, unknown>;
    const type = typeof value.type === 'string' && ALLOWED_TYPES.has(value.type as ObservationType)
      ? value.type as ObservationType : 'other';
    const strings = (items: unknown, max: number): string[] => Array.isArray(items)
      ? items.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean).slice(0, max)
      : [];
    const title = typeof value.title === 'string' ? value.title.trim().slice(0, 110) : '';
    const narrative = typeof value.narrative === 'string' ? value.narrative.trim().slice(0, 700) : '';
    if (!title || !narrative) throw new Error('Compressor omitted required title or narrative');
    return { type, title, narrative, facts: strings(value.facts, 8), files: strings(value.files, 30) };
  }

  async summarize(input: { prompt: string; observations: Observation[] }): Promise<SessionSummary> {
    const raw = await this.complete(
      'You summarize engineering sessions. Use only supplied evidence. Return JSON only.',
      `Create a compact session summary with request, investigated, learned, completed, nextSteps. Arrays must contain concise strings.\n${JSON.stringify(input)}`,
    );
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('Summary JSON was not an object');
    const value = parsed as Record<string, unknown>;
    const arr = (key: string): string[] => Array.isArray(value[key])
      ? (value[key] as unknown[]).filter((item): item is string => typeof item === 'string').slice(0, 20)
      : [];
    return {
      request: typeof value.request === 'string' ? value.request : input.prompt,
      investigated: arr('investigated'), learned: arr('learned'), completed: arr('completed'), nextSteps: arr('nextSteps'),
    };
  }
}

export function compressionSavings(rawText: string, compressed: ObservationDraft): { rawTokens: number; tokens: number; savedTokens: number } {
  const rawTokens = estimateTokens(rawText);
  const tokens = estimateTokens([compressed.title, compressed.narrative, ...compressed.facts, ...compressed.files].join('\n'));
  return { rawTokens, tokens, savedTokens: Math.max(0, rawTokens - tokens) };
}
