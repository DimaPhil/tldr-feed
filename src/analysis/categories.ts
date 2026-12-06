import type { Category } from '../domain/models.js';

const CATEGORY_LINE = /^[\s*_]*categories[\s*_]*:(.*)$/i;

/** Instruction appended to every analysis prompt so results can be categorized uniformly. */
export function categoryInstruction(categories: Category[]): string {
  return instruction(
    categories,
    'End your answer with one final line exactly like "Categories: <comma-separated names>" or "Categories: none".',
  );
}

/** The same request for an article job, which answers in its `categories` field instead. */
export function articleCategoryInstruction(categories: Category[]): string {
  return instruction(
    categories,
    'List the chosen names in the `article.categories` array (empty when none fit); do not add a "Categories:" line.',
  );
}

function instruction(categories: Category[], answer: string): string {
  if (categories.length === 0) return '';
  const list = categories
    .map(({ name, description }) => `- ${name}${description ? `: ${description}` : ''}`)
    .join('\n');
  return ['Assign the content to zero or more of these categories:', list, answer].join('\n');
}

/** The known category names among `names`, in their stored spelling, without duplicates. */
export function knownCategories(names: string[], categories: Category[]): string[] {
  const known = new Map(categories.map((category) => [category.name.toLowerCase(), category.name]));
  // Exact names first ("Node.js"), then without markdown or quotes around them ("**AI**.").
  const lookup = (raw: string) =>
    known.get(raw.trim().toLowerCase()) ??
    known.get(
      raw
        .trim()
        .replace(/^[*_`"']+|[*_`"'.]+$/g, '')
        .trim()
        .toLowerCase(),
    );
  return [...new Set(names.map(lookup).filter((name): name is string => Boolean(name)))];
}

/** Removes the trailing "Categories:" line and returns the known category names it lists. */
export function splitCategories(
  output: string,
  categories: Category[],
): { text: string; categories: string[] } {
  const lines = output.trimEnd().split('\n');
  const index = lines.findLastIndex((line) => CATEGORY_LINE.test(line));
  if (index === -1) return { text: output.trim(), categories: [] };
  const names = CATEGORY_LINE.exec(lines[index]!)![1]!.split(',');
  lines.splice(index, 1);
  return { text: lines.join('\n').trim(), categories: knownCategories(names, categories) };
}
