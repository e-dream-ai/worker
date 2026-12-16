import { z } from 'zod';

export type SettingsSchema = z.ZodObject;

export type ParsedSettings<Settings> =
  | { readonly success: true; readonly settings: Settings; readonly ignored: readonly string[] }
  | { readonly success: false; readonly invalid: readonly string[] };

const MAX_LISTED_KEYS = 40;
const MAX_LISTED_KEY_LENGTH = 60;

const numeric = (schema: z.ZodNumber) =>
  z.preprocess((value) => (typeof value === 'string' && value.trim() !== '' ? Number(value) : value), schema);

export const numberBetween = (min: number, max: number) => numeric(z.number().min(min).max(max));

export const integerBetween = (min: number, max: number) => numeric(z.int().min(min).max(max));

export const positiveNumber = numeric(z.number().positive());

export const text = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .regex(/^[^\0]*$/);

export const forKeys = <Schema extends z.ZodType>(keys: readonly string[], schema: Schema): Record<string, Schema> =>
  Object.fromEntries(keys.map((key) => [key, schema]));

export function parseSettings<Schema extends SettingsSchema>(
  input: Readonly<Record<string, unknown>>,
  schema: Schema
): ParsedSettings<z.output<Schema>> {
  const known = new Set(Object.keys(schema.shape));
  const present = Object.entries(input).filter(([, value]) => value !== null && value !== undefined);
  const result = schema.safeParse(Object.fromEntries(present.filter(([key]) => known.has(key))));

  if (!result.success) {
    return { success: false, invalid: [...new Set(result.error.issues.map((issue) => String(issue.path[0])))] };
  }

  return {
    success: true,
    settings: result.data,
    ignored: present.map(([key]) => key).filter((key) => !known.has(key)),
  };
}

export function listKeys(keys: readonly string[]): string {
  const listed = keys.slice(0, MAX_LISTED_KEYS).map((key) => key.slice(0, MAX_LISTED_KEY_LENGTH));
  const rest = keys.length - listed.length;
  return rest > 0 ? `${listed.join(', ')} and ${rest} more` : listed.join(', ');
}
