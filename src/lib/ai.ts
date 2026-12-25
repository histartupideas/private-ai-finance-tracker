import { z } from 'zod';
import type { BudgetRow, PersonaRow } from './planDb';
import type { Env } from '../types';

export const CHAT_MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const WHISPER_FALLBACK_MODEL = '@cf/openai/whisper';

export const intentSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add_transaction'),
    type: z.enum(['income', 'expense']).default('expense'),
    amountMinor: z.number().int().positive(),
    category: z.string().max(60).nullable().optional(),
    merchant: z.string().max(80).default(''),
    note: z.string().max(200).default(''),
    txnDate: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).optional()
  }),
  z.object({
    action: z.literal('check_affordability'),
    amountMinor: z.number().int().positive(),
    category: z.string().max(60).nullable().optional(),
    item: z.string().max(80).default('this purchase')
  }),
  z.object({
    action: z.literal('update_transaction'),
    searchQuery: z.string().max(80).default(''),
    txnDate: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).optional(),
    newAmountMinor: z.number().int().positive().optional(),
    newCategory: z.string().max(60).nullable().optional(),
    newNote: z.string().max(200).optional()
  }),
  z.object({
    action: z.literal('delete_transaction'),
    searchQuery: z.string().max(80).default(''),
    txnDate: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).optional()
  }),
  z.object({
    action: z.literal('search_transactions'),
    query: z.string().max(80).default('')
  }),
  z.object({
    action: z.literal('get_summary')
  }),
  z.object({
    action: z.literal('unknown'),
    message: z.string().max(240).optional()
  })
]);

export type ParsedIntent = z.infer<typeof intentSchema>;

export function findMatchingBudget(budgets: BudgetRow[], hint: string | null | undefined, fallbackText = ''): BudgetRow | null {
  const cleanHint = (hint ?? '').trim().toLowerCase();
  if (cleanHint) {
    const exact = budgets.find((b) => b.name.toLowerCase() === cleanHint);
    if (exact) return exact;
    const partial = budgets.find((b) => b.name.toLowerCase().includes(cleanHint) || cleanHint.includes(b.name.toLowerCase()));
    if (partial) return partial;
  }

  const lower = fallbackText.toLowerCase();
  for (const budget of budgets) {
    if (lower.includes(budget.name.toLowerCase())) {
      return budget;
    }
  }

  const coffeeKeywords = ['coffee', 'cafe', 'tea', 'movie', 'shoe', 'shoes', 'clothes', 'shopping', 'snack', 'personal'];
  const foodKeywords = ['lunch', 'dinner', 'breakfast', 'groceries', 'grocery', 'food', 'restaurant', 'pizza', 'burger'];

  if (foodKeywords.some((word) => lower.includes(word))) {
    return budgets.find((b) => b.name.toLowerCase().includes('food')) ?? null;
  }
  if (coffeeKeywords.some((word) => lower.includes(word))) {
    return budgets.find((b) => b.name.toLowerCase().includes('personal')) ?? null;
  }

  return budgets.find((b) => b.name.toLowerCase().includes('personal')) ?? budgets.find((b) => b.kind === 'variable') ?? null;
}

export function quickParse(text: string, todayDate: string, budgets: BudgetRow[]): ParsedIntent | null {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (/(^|\s)(summary|summarise|summarize|overview|report|how am i doing)(\s|$|[?!.])/i.test(lower)) {
    return { action: 'get_summary' };
  }

  const affordabilityMatch = lower.match(
    /(?:can i (?:afford|buy|spend)|will my budget support|want to buy|planning to (?:buy|spend)|balance left.*(?:for|if i buy)).*?\$?\s*(\d+(?:\.\d{1,2})?)/i
  );
  if (affordabilityMatch) {
    const amountMinor = Math.round(Number(affordabilityMatch[1]) * 100);
    if (amountMinor > 0) {
      const matched = findMatchingBudget(budgets, null, lower);
      return {
        action: 'check_affordability',
        amountMinor,
        category: matched?.name ?? null,
        item: trimmed.slice(0, 60)
      };
    }
  }

  const simpleMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9 '&-]{1,40})\s+\$?(\d+(?:\.\d{1,2})?)$/);
  if (simpleMatch) {
    const label = simpleMatch[1].trim();
    const amountMinor = Math.round(Number(simpleMatch[2]) * 100);
    if (amountMinor > 0) {
      const matched = findMatchingBudget(budgets, null, label);
      return {
        action: 'add_transaction',
        type: 'expense',
        amountMinor,
        category: matched?.name ?? null,
        merchant: label,
        note: '',
        txnDate: todayDate
      };
    }
  }

  return null;
}

function extractJsonObject(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function parseIntentWithAI(
  env: Env,
  text: string,
  context: { today: string; yesterday: string; currency: string; budgetNames: string[] }
): Promise<ParsedIntent> {
  const systemPrompt = [
    'You are an intent parser for a personal finance tracker.',
    'Return ONLY a single valid JSON object matching one of these shapes:',
    '1) {"action":"add_transaction","type":"expense"|"income","amountMinor":1234,"category":"Personal","merchant":"TodCoffee","note":"","txnDate":"YYYY-MM-DD"}',
    '2) {"action":"check_affordability","amountMinor":16000,"category":"Personal","item":"shoes"}',
    '3) {"action":"update_transaction","searchQuery":"lunch","txnDate":"YYYY-MM-DD","newAmountMinor":30000}',
    '4) {"action":"delete_transaction","searchQuery":"coffee","txnDate":"YYYY-MM-DD"}',
    '5) {"action":"search_transactions","query":"coffee"}',
    '6) {"action":"get_summary"}',
    '7) {"action":"unknown","message":"short clarifying question"}',
    'All amounts in amountMinor / newAmountMinor MUST be whole cents/paise integers (multiply dollars/rupees by 100).',
    `Today is ${context.today}. Yesterday is ${context.yesterday}. Currency is ${context.currency}.`,
    `Available categories: ${context.budgetNames.join(', ') || 'Personal, Food, Rent'}.`,
    'Never output SQL or prose outside the JSON object.'
  ].join('\n');

  try {
    const result = (await env.AI.run(CHAT_MODEL as keyof AiModels, {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text }
      ],
      max_tokens: 240
    } as Record<string, unknown>)) as { response?: string };

    const parsedJson = extractJsonObject(typeof result?.response === 'string' ? result.response : '');
    const validated = intentSchema.safeParse(parsedJson);
    if (validated.success) {
      return validated.data;
    }
  } catch (err) {
    console.error('parseIntentWithAI failed', err instanceof Error ? err.message : 'unknown');
    return { action: 'unknown', message: 'Could not reach AI right now. Try quick format like "coffee 20" or the + Add form.' };
  }

  return { action: 'unknown', message: 'I did not quite catch that. Try "coffee 20" or "can I afford shoes for 160?".' };
}

export async function formatCoachReply(
  env: Env,
  persona: PersonaRow,
  facts: string,
  fallbackReply: string
): Promise<string> {
  try {
    const result = (await env.AI.run(CHAT_MODEL as keyof AiModels, {
      messages: [
        {
          role: 'system',
          content: `You are a private money coach. Tone: ${persona.tone}. Style: ${persona.style_notes}. Goals: ${persona.goals || 'stay on budget'}. Reply in 1-3 short, friendly sentences using ONLY the exact numbers provided in the facts. Do not invent or recalculate numbers.`
        },
        { role: 'user', content: facts }
      ],
      max_tokens: 160
    } as Record<string, unknown>)) as { response?: string };

    const text = typeof result?.response === 'string' ? result.response.trim() : '';
    return text || fallbackReply;
  } catch {
    return fallbackReply;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function transcribeAudio(env: Env, audioBytes: Uint8Array): Promise<string> {
  const base64Audio = bytesToBase64(audioBytes);
  try {
    const result = (await env.AI.run(WHISPER_MODEL as keyof AiModels, {
      audio: base64Audio,
      task: 'transcribe'
    } as Record<string, unknown>)) as { text?: string };
    return typeof result?.text === 'string' ? result.text.trim() : '';
  } catch (err) {
    console.error('whisper-large-v3-turbo failed, trying fallback', err instanceof Error ? err.message : 'unknown');
    const fallback = (await env.AI.run(WHISPER_FALLBACK_MODEL as keyof AiModels, {
      audio: Array.from(audioBytes)
    } as Record<string, unknown>)) as { text?: string };
    return typeof fallback?.text === 'string' ? fallback.text.trim() : '';
  }
}
