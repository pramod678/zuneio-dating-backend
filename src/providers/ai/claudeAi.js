import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { env } from '../../config/env.js';

/** US dollars per million tokens: [input, output] (list prices; the usage table holds estimates from these). */
export const AI_PRICES = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  // Models a declined request may be re-run on (see `fallbacks` below).
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-sonnet-5': [2, 10],
};
const DEAREST = [5, 25];

/** Millionths of a US dollar. A model without a listed price counts as the dearest, so a budget is never overrun. */
export function costMicros(model, inputTokens, outputTokens) {
  const [input, output] = AI_PRICES[model] ?? DEAREST;
  return Math.ceil(inputTokens * input + outputTokens * output);
}

export class AiRefused extends Error {}

/**
 * AI_PROVIDER=anthropic: one short, structured request to Claude. `schema` (Zod) shapes the answer, so there
 * is nothing to parse out of prose. Returns { output, model, inputTokens, outputTokens, costMicros }; throws
 * AiRefused (with .usage) when the model declines, or the SDK's own error.
 */
export function createClaudeAi({ apiKey, model, client = new Anthropic({ apiKey, timeout: 25_000, maxRetries: 1 }) }) {
  return {
    name: 'claude',
    model,
    async generate({ system, input, schema }) {
      const res = await client.beta.messages.parse({
        model,
        // Thinking counts towards this; the answers themselves are a few hundred tokens.
        max_tokens: 4000,
        system,
        messages: [{ role: 'user', content: input }],
        output_config: { effort: 'low', format: betaZodOutputFormat(schema) },
        // A request the safety checks decline by mistake is re-run on another model instead of failing.
        // Haiku has no server-side fallback.
        ...(model.includes('haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
      });
      const usage = {
        model: res.model,
        inputTokens: res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0) + (res.usage.cache_read_input_tokens ?? 0),
        outputTokens: res.usage.output_tokens,
      };
      usage.costMicros = costMicros(res.model, usage.inputTokens, usage.outputTokens);
      if (res.stop_reason === 'refusal') throw Object.assign(new AiRefused('declined'), { usage });
      if (!res.parsed_output) throw Object.assign(new Error(`no usable answer (${res.stop_reason})`), { usage });
      return { output: res.parsed_output, ...usage };
    },
  };
}

export const claudeAi = env.AI_PROVIDER === 'anthropic' ? createClaudeAi({ apiKey: env.ANTHROPIC_API_KEY, model: env.AI_MODEL }) : null;
