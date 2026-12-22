import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config';

/**
 * Provider-agnostic AI contract. Features describe *what* they need (system prompt, user
 * prompt, allowed tools, optional JSON schema); providers decide *how* to fulfil it.
 * Tool execution is always delegated back to the gateway, which enforces permissions.
 */
export interface AiToolDef {
  name: string;
  description: string;
  input_schema: Record<string, any>;
}

export interface AiRequest {
  model: string;
  system: string;
  prompt: string;
  tools?: AiToolDef[];
  /** When set, the final answer must be JSON matching this schema. */
  jsonSchema?: Record<string, any>;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  maxTokens: number;
  timeoutMs: number;
  maxToolRounds?: number;
  /** Deterministic output used by the offline mock provider. */
  mock: (exec: ToolExecutor) => Promise<{ text?: string; json?: any }>;
}

export interface AiToolCall {
  name: string;
  input: any;
  ok: boolean;
  result?: any;
  error?: string;
}

export interface AiResult {
  text: string;
  json?: any;
  toolCalls: AiToolCall[];
  model: string;
  tokensIn: number;
  tokensOut: number;
  stopReason: string;
}

export type ToolExecutor = (name: string, input: any) => Promise<any>;

export interface AiProvider {
  readonly name: string;
  readonly external: boolean;
  run(req: AiRequest, exec: ToolExecutor): Promise<AiResult>;
}

export class AiRefusalError extends Error {
  constructor(public category: string | null, explanation?: string | null) {
    super(`The AI provider declined this request${category ? ` (${category})` : ''}${explanation ? `: ${explanation}` : ''}`);
  }
}

/** Offline provider: no network, deterministic output computed from CRM data. */
export class MockProvider implements AiProvider {
  readonly name = 'mock';
  readonly external = false;
  async run(req: AiRequest, exec: ToolExecutor): Promise<AiResult> {
    const calls: AiToolCall[] = [];
    const tracked: ToolExecutor = async (name, input) => {
      try {
        const result = await exec(name, input);
        calls.push({ name, input, ok: true, result });
        return result;
      } catch (e: any) {
        calls.push({ name, input, ok: false, error: e?.message ?? String(e) });
        throw e;
      }
    };
    const out = await req.mock(tracked);
    return {
      text: out.text ?? (out.json ? JSON.stringify(out.json, null, 2) : ''),
      json: out.json,
      toolCalls: calls,
      model: 'mock',
      tokensIn: 0,
      tokensOut: 0,
      stopReason: 'end_turn',
    };
  }
}

/** Models that accept the server-side refusal fallback parameter. */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5']);

/**
 * Anthropic Messages API adapter (official SDK). Runs a manual tool loop so that every
 * tool call passes through the CRM's permission-checked executor; nothing is executed by
 * the provider itself.
 */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly external = true;
  private client: Anthropic | null = null;

  private getClient(timeoutMs: number) {
    // Zero-arg resolution also picks up ANTHROPIC_AUTH_TOKEN / `ant auth login` profiles.
    if (!this.client) this.client = config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey }) : new Anthropic();
    return this.client.withOptions({ timeout: timeoutMs, maxRetries: 2 });
  }

  async run(req: AiRequest, exec: ToolExecutor): Promise<AiResult> {
    const client = this.getClient(req.timeoutMs);
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: req.prompt }];
    const tools: Anthropic.Beta.BetaTool[] | undefined = req.tools?.length
      ? req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as any }))
      : undefined;
    const calls: AiToolCall[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let model = req.model;
    const maxRounds = req.maxToolRounds ?? 8;

    for (let round = 0; round <= maxRounds; round++) {
      const useFallback = FALLBACK_MODELS.has(req.model);
      const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        thinking: { type: 'adaptive' },
        output_config: {
          effort: req.effort,
          ...(req.jsonSchema ? { format: { type: 'json_schema', schema: req.jsonSchema } } : {}),
        } as any,
        ...(tools ? { tools } : {}),
        ...(useFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      };
      const resp = await client.beta.messages.create(params);
      model = resp.model;
      tokensIn += (resp.usage?.input_tokens ?? 0) + (resp.usage?.cache_read_input_tokens ?? 0) + (resp.usage?.cache_creation_input_tokens ?? 0);
      tokensOut += resp.usage?.output_tokens ?? 0;

      if (resp.stop_reason === 'refusal') {
        const d: any = (resp as any).stop_details;
        throw new AiRefusalError(d?.category ?? null, d?.explanation ?? null);
      }
      // Keep the full content (thinking blocks included) so the conversation stays valid.
      messages.push({ role: 'assistant', content: resp.content as any });

      if (resp.stop_reason === 'max_tokens') {
        throw new Error('The AI response hit the output token limit; raise ai.max_output_tokens or narrow the request');
      }
      if (resp.stop_reason !== 'tool_use') {
        const text = resp.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
        let json: any;
        if (req.jsonSchema) {
          try {
            json = JSON.parse(text);
          } catch {
            throw new Error('The AI provider returned malformed JSON');
          }
        }
        return { text, json, toolCalls: calls, model, tokensIn, tokensOut, stopReason: resp.stop_reason ?? 'end_turn' };
      }
      if (round === maxRounds) break;

      // Execute every requested tool and return all results in a single user turn.
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of resp.content) {
        if (block.type !== 'tool_use') continue;
        const input = (block as any).input ?? {};
        try {
          const result = await exec(block.name, input);
          calls.push({ name: block.name, input, ok: true, result });
          results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result ?? null) });
        } catch (e: any) {
          const message = e?.response?.message ?? e?.message ?? String(e);
          calls.push({ name: block.name, input, ok: false, error: message });
          results.push({ type: 'tool_result', tool_use_id: block.id, content: `Error: ${message}`, is_error: true });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    throw new Error(`The AI agent did not finish within ${maxRounds} tool rounds`);
  }
}
