'use client';

import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Card } from '../card';
import { wordsOf } from '../i18n';
import { type CardEnv, CardGrid } from './shared';

/** What `/index.json` answers. */
export interface SiteIndex {
  total: number;
  /** True: the showcase has more entries than the index holds, and only `/search` sees them all. */
  truncated: boolean;
  items: Card[];
}

interface Filters {
  meal: string;
  maxMinutes: number;
  minProtein: number;
  ingredient: string;
  level: string;
}

const NO_FILTERS: Filters = { meal: '', maxMinutes: 0, minProtein: 0, ingredient: '', level: '' };
const MINUTE_STEPS = [15, 30, 45, 60, 90];
const PROTEIN_STEPS = [10, 20, 30, 40];

const fold = (text: string): string => text.toLowerCase().replaceAll('ё', 'е');

/** Whether every word of the query starts a word of the card's title, summary, tags or ingredients. */
function matchesText(card: Card, words: string[]): boolean {
  if (words.length === 0) return true;
  const ingredients = card.facets?.archetype === 'cookbook' ? card.facets.ingredients : [];
  const hay = fold([card.title, card.dek, ...card.tags, ...ingredients].join(' '));
  const tokens = hay.split(/[^\p{L}\p{N}]+/u);
  return words.every((word) => tokens.some((token) => token.startsWith(word)));
}

function matchesFilters(card: Card, filters: Filters): boolean {
  const facets = card.facets;
  if (filters.level) return facets?.archetype === 'academy' && facets.difficulty === filters.level;
  const wantsRecipe =
    filters.meal || filters.maxMinutes > 0 || filters.minProtein > 0 || filters.ingredient;
  if (!wantsRecipe) return true;
  // A filter on a fact only keeps entries that state the fact: an unknown time is not "quick".
  if (facets?.archetype !== 'cookbook') return false;
  if (filters.meal && facets.mealType !== filters.meal) return false;
  if (filters.maxMinutes > 0) {
    if (facets.prepMinutes === null && facets.cookMinutes === null) return false;
    if ((facets.prepMinutes ?? 0) + (facets.cookMinutes ?? 0) > filters.maxMinutes) return false;
  }
  if (filters.minProtein > 0 && (facets.proteinG === null || facets.proteinG < filters.minProtein))
    return false;
  const wanted = fold(filters.ingredient.trim());
  return !wanted || facets.ingredients.some((name) => fold(name).includes(wanted));
}

/**
 * Search and filters over a showcase's entries, in the browser. The first use loads `/index.json`
 * once; after that every keystroke and click is answered from memory. Full-text search (and any
 * search in a showcase too large for the index) asks `/search`, on submit only.
 */
export function Explorer({
  env,
  initial,
  total,
  trackId,
  pageSize,
  facets,
  resultsOnly = false,
}: {
  env: CardEnv;
  /** The cards the server already rendered; shown until a search or filter is active. */
  initial: Card[];
  /** How many entries there are to show; above `initial.length` the rest is loaded on demand. */
  total: number;
  /** Only entries of this track. */
  trackId?: string;
  pageSize: number;
  /** Show the archetype's filters. */
  facets: boolean;
  /** Show nothing but the search field until something is searched for. */
  resultsOnly?: boolean;
}) {
  const words = wordsOf(env.locale);
  const id = useId();
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [index, setIndex] = useState<SiteIndex | null>(null);
  const [remote, setRemote] = useState<{ query: string; items: Card[] } | null>(null);
  const [shown, setShown] = useState(pageSize);
  const loading = useRef<Promise<void> | null>(null);

  const loadIndex = () => {
    loading.current ??= fetch(`${env.base}/index.json`)
      .then((response) => (response.ok ? (response.json() as Promise<SiteIndex>) : null))
      .then((loaded) => {
        if (loaded) setIndex(loaded);
      })
      .catch(() => {
        // Without the index the server-rendered list stays; the next use tries again.
        loading.current = null;
      });
  };

  const searchFullText = async (text: string) => {
    const response = await fetch(`${env.base}/search?q=${encodeURIComponent(text)}`).catch(
      () => null,
    );
    if (!response?.ok) return;
    const body = (await response.json()) as { items: Card[] };
    setRemote({ query: text, items: body.items });
  };

  const terms = useMemo(() => fold(query).match(/[\p{L}\p{N}]+/gu) ?? [], [query]);
  const filtering = filters !== NO_FILTERS;
  const active = terms.length > 0 || filtering;

  // A showcase too large for the index is searched on the server, once typing pauses.
  const truncated = index?.truncated ?? false;
  useEffect(() => {
    const text = query.trim();
    if (!truncated || !text) return;
    const timer = setTimeout(() => void searchFullText(text), 350);
    return () => clearTimeout(timer);
  }, [query, truncated]);

  const results = useMemo(() => {
    const inScope = (card: Card) => trackId === undefined || card.trackId === trackId;
    const pool = (index?.items ?? initial).filter(inScope);
    if (!active) return resultsOnly ? [] : pool;
    const local = pool.filter((card) => matchesText(card, terms) && matchesFilters(card, filters));
    if (!remote || remote.query !== query.trim()) return local;
    // Full-text matches the index could not find, after the ones it did.
    const seen = new Set(local.map((card) => card.key));
    const extra = remote.items.filter(
      (card) => !seen.has(card.key) && inScope(card) && matchesFilters(card, filters),
    );
    return [...local, ...extra];
  }, [active, filters, index, initial, query, remote, resultsOnly, terms, trackId]);

  const update = (patch: Partial<Filters>) => {
    loadIndex();
    setShown(pageSize);
    setFilters((before) => {
      const after = { ...before, ...patch };
      const cleared = (Object.keys(NO_FILTERS) as (keyof Filters)[]).every(
        (key) => after[key] === NO_FILTERS[key],
      );
      return cleared ? NO_FILTERS : after;
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (query.trim()) void searchFullText(query.trim());
  };

  const visible = results.slice(0, shown);
  const more =
    results.length > shown || (!active && !resultsOnly && !index && total > initial.length);

  return (
    <div className="explorer">
      <form className="explorer-bar" role="search" onSubmit={submit}>
        <label className="sr-only" htmlFor={`${id}-q`}>
          {words.searchLabel}
        </label>
        <input
          id={`${id}-q`}
          type="search"
          name="q"
          value={query}
          placeholder={words.searchPlaceholder}
          autoComplete="off"
          enterKeyHint="search"
          onFocus={loadIndex}
          onChange={(event) => {
            loadIndex();
            setShown(pageSize);
            setQuery(event.target.value);
          }}
        />
        <button type="submit" data-tip={words.searchFull} aria-label={words.searchFull}>
          ↵
        </button>
      </form>

      {facets && env.archetype === 'cookbook' ? (
        <fieldset className="filters">
          <legend className="sr-only">{words.filters}</legend>
          <label>
            <span>{words.mealType}</span>
            <select value={filters.meal} onChange={(event) => update({ meal: event.target.value })}>
              <option value="">{words.all}</option>
              {Object.entries(words.meals).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{words.maxTime}</span>
            <select
              value={filters.maxMinutes}
              onChange={(event) => update({ maxMinutes: Number(event.target.value) })}
            >
              <option value={0}>{words.anyTime}</option>
              {MINUTE_STEPS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {words.upTo(minutes)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{words.minProtein}</span>
            <select
              value={filters.minProtein}
              onChange={(event) => update({ minProtein: Number(event.target.value) })}
            >
              <option value={0}>{words.anyProtein}</option>
              {PROTEIN_STEPS.map((grams) => (
                <option key={grams} value={grams}>
                  {words.grams(String(grams))}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{words.ingredient}</span>
            <input
              type="text"
              value={filters.ingredient}
              placeholder={words.ingredientPlaceholder}
              onFocus={loadIndex}
              onChange={(event) => update({ ingredient: event.target.value })}
            />
          </label>
        </fieldset>
      ) : null}

      {facets && env.archetype === 'academy' ? (
        <fieldset className="filters">
          <legend className="sr-only">{words.filters}</legend>
          <label>
            <span>{words.difficulty}</span>
            <select
              value={filters.level}
              onChange={(event) => update({ level: event.target.value })}
            >
              <option value="">{words.all}</option>
              {Object.entries(words.levels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </fieldset>
      ) : null}

      <div className="explorer-results" aria-live="polite">
        {active ? (
          <p className="explorer-count">
            {results.length > 0 ? words.entries(results.length) : words.noResults}
            {filtering ? (
              <button type="button" className="link" onClick={() => update(NO_FILTERS)}>
                {words.clear}
              </button>
            ) : null}
          </p>
        ) : null}
        {visible.length > 0 ? <CardGrid cards={visible} env={env} /> : null}
        {!active && !resultsOnly && visible.length === 0 ? (
          <p className="empty">{words.empty}</p>
        ) : null}
        {more ? (
          <button
            type="button"
            className="more"
            onClick={() => {
              loadIndex();
              setShown((before) => before + pageSize);
            }}
          >
            {words.showMore}
          </button>
        ) : null}
      </div>
    </div>
  );
}
