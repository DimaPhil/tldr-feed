import { z } from 'zod';
import { type ArchetypeId, ARCHETYPE_VERSION } from './config.js';
import { milliseconds, plainText } from './primitives.js';

/**
 * What an archetype shows beyond the article itself. Every field the source does not state is
 * null or empty: a model fills these from evidence and must never invent a quantity.
 */

const amount = z.number().min(0).max(1_000_000);
const moment = {
  /** Where in the video this is shown. */
  atMs: milliseconds.optional(),
  /** Which video of a post with several; absent for the only one. */
  videoNumber: z.number().int().min(1).max(100).optional(),
};

export const editorialExtraction = z.object({
  /** A short label above the title, e.g. "Interview". */
  kicker: plainText(60).nullable(),
  pullQuote: plainText(400).nullable(),
  readingMinutes: z.number().int().min(1).max(600).nullable(),
});
export type EditorialExtraction = z.infer<typeof editorialExtraction>;

export const MEAL_TYPES = [
  'breakfast',
  'lunch',
  'dinner',
  'snack',
  'dessert',
  'drink',
  'side',
  'other',
] as const;
export const MACRO_BASES = ['per_serving', 'per_100g', 'whole_recipe'] as const;

const macros = z.object({
  /** What the numbers refer to. */
  basis: z.enum(MACRO_BASES),
  calories: amount.nullable(),
  proteinG: amount.nullable(),
  carbsG: amount.nullable(),
  fatG: amount.nullable(),
});
export type Macros = z.infer<typeof macros>;

export const cookbookExtraction = z.object({
  mealType: z.enum(MEAL_TYPES).nullable(),
  servings: z.number().min(0.25).max(1000).nullable(),
  prepMinutes: z.number().int().min(0).max(10_000).nullable(),
  cookMinutes: z.number().int().min(0).max(10_000).nullable(),
  ingredients: z
    .array(
      z.object({
        /** A part of the dish, e.g. "Sauce"; absent for a flat list. */
        group: plainText(80).optional(),
        name: plainText(160, 1),
        /** Null when the source gives no amount ("salt to taste"). */
        quantity: amount.nullable(),
        unit: plainText(24).nullable(),
        note: plainText(200).optional(),
      }),
    )
    .max(120),
  steps: z.array(z.object({ text: plainText(2000, 1), ...moment })).max(80),
  /** Nutrition the source states itself. */
  sourceMacros: macros.nullable(),
  /** Nutrition estimated from the ingredients; shown as an estimate. */
  estimatedMacros: macros.nullable(),
  tips: z.array(plainText(600, 1)).max(20),
  notes: z.array(plainText(600, 1)).max(20),
});
export type CookbookExtraction = z.infer<typeof cookbookExtraction>;

export const ACADEMY_LANES = ['learn', 'research'] as const;
export const DIFFICULTIES = ['beginner', 'intermediate', 'advanced'] as const;

export const academyExtraction = z.object({
  /** `learn`: a lesson in a track's syllabus; `research`: analysis of a moment, dated. */
  lane: z.enum(ACADEMY_LANES),
  /** The module of its track the lesson belongs to. */
  module: plainText(120).nullable(),
  /** Place among the lessons of its module; null: by date. */
  order: z.number().int().min(0).max(100_000).nullable(),
  difficulty: z.enum(DIFFICULTIES).nullable(),
  prerequisites: z.array(plainText(200, 1)).max(12),
  objectives: z.array(plainText(300, 1)).max(12),
  keyTerms: z.array(z.object({ term: plainText(80, 1), definition: plainText(500, 1) })).max(30),
  chapters: z.array(z.object({ title: plainText(200, 1), ...moment })).max(60),
});
export type AcademyExtraction = z.infer<typeof academyExtraction>;

export const EXTRACTION_SCHEMAS = {
  editorial: editorialExtraction,
  cookbook: cookbookExtraction,
  academy: academyExtraction,
} as const satisfies Record<ArchetypeId, z.ZodType>;

/** Archetype data as an entry carries it; `data` is checked against its archetype's schema. */
export const itemExtraction = z
  .discriminatedUnion('archetype', [
    z.object({
      archetype: z.literal('editorial'),
      version: z.literal(ARCHETYPE_VERSION),
      data: editorialExtraction,
    }),
    z.object({
      archetype: z.literal('cookbook'),
      version: z.literal(ARCHETYPE_VERSION),
      data: cookbookExtraction,
    }),
    z.object({
      archetype: z.literal('academy'),
      version: z.literal(ARCHETYPE_VERSION),
      data: academyExtraction,
    }),
  ])
  .nullable();
export type ItemExtraction = z.infer<typeof itemExtraction>;
