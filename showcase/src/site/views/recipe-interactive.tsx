'use client';

import { useId, useState } from 'react';
import { formatAmount } from '../format';
import { wordsOf } from '../i18n';

export interface RecipeIngredient {
  group?: string;
  name: string;
  /** Null: the source gives no amount, and none is shown or scaled. */
  quantity: number | null;
  unit: string | null;
  note?: string;
}

const STEPS = [0.5, 1, 1.5, 2, 3, 4, 6, 8, 10, 12];

/**
 * The ingredient list with a serving scaler and a checklist. Amounts scale in the browser; an
 * ingredient without an amount stays as the source wrote it.
 */
export function RecipeInteractive({
  locale,
  servings,
  ingredients,
}: {
  locale: string;
  servings: number | null;
  ingredients: RecipeIngredient[];
}) {
  const words = wordsOf(locale);
  const id = useId();
  // Without a stated yield the scaler multiplies the recipe as written: ×1, ×2, …
  const base = servings ?? 1;
  const [current, setCurrent] = useState(base);
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const factor = current / base;
  const scalable = ingredients.some((entry) => entry.quantity !== null);

  const step = (direction: 1 | -1) => {
    const options = [...new Set([...STEPS, base])].toSorted((a, b) => a - b);
    const next =
      direction === 1
        ? options.find((value) => value > current)
        : options.findLast((value) => value < current);
    if (next !== undefined) setCurrent(next);
  };
  const toggle = (index: number) =>
    setChecked((before) => {
      const after = new Set(before);
      if (!after.delete(index)) after.add(index);
      return after;
    });

  const groups: { name: string; entries: { entry: RecipeIngredient; index: number }[] }[] = [];
  ingredients.forEach((entry, index) => {
    const name = entry.group ?? '';
    const last = groups.at(-1);
    if (last && last.name === name) last.entries.push({ entry, index });
    else groups.push({ name, entries: [{ entry, index }] });
  });

  return (
    <section className="ingredients" aria-labelledby={`${id}-title`}>
      <div className="ingredients-head">
        <h2 id={`${id}-title`}>{words.ingredients}</h2>
        {scalable ? (
          <div className="scaler" role="group" aria-label={words.servings}>
            <button type="button" aria-label={words.fewer} onClick={() => step(-1)}>
              −
            </button>
            <output aria-live="polite">
              {servings === null
                ? `× ${formatAmount(factor, locale)}`
                : `${words.servings}: ${formatAmount(current, locale)}`}
            </output>
            <button type="button" aria-label={words.more} onClick={() => step(1)}>
              +
            </button>
            {current !== base ? (
              <button type="button" className="scaler-reset" onClick={() => setCurrent(base)}>
                {words.reset}
              </button>
            ) : null}
          </div>
        ) : servings !== null ? (
          <p className="scaler-static">
            {words.servings}: {formatAmount(servings, locale)}
          </p>
        ) : null}
      </div>
      {groups.map((group, groupIndex) => (
        <div key={groupIndex} className="ingredient-group">
          {group.name ? <h3>{group.name}</h3> : null}
          <ul>
            {group.entries.map(({ entry, index }) => (
              <li key={index} data-checked={checked.has(index) || undefined}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked.has(index)}
                    onChange={() => toggle(index)}
                  />
                  <span className="ingredient-name">{entry.name}</span>
                  {entry.quantity !== null ? (
                    <span className="ingredient-amount">
                      {formatAmount(entry.quantity * factor, locale)}
                      {entry.unit ? ` ${entry.unit}` : ''}
                    </span>
                  ) : entry.unit ? (
                    <span className="ingredient-amount">{entry.unit}</span>
                  ) : null}
                  {entry.note ? <span className="ingredient-note">{entry.note}</span> : null}
                </label>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
