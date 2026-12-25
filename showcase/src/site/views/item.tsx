import { sitePath } from '@/routing/mode';
import type {
  AcademyExtraction,
  CookbookExtraction,
  Macros,
  ShowcaseItemV1,
} from '@tldr-feed/showcase-contract';
import type { SiteContext } from '../context';
import { allowedLink, formatAmount, formatDate } from '../format';
import { type Words, wordsOf } from '../i18n';
import { ZoomImage } from './lightbox';
import { RecipeInteractive } from './recipe-interactive';
import { Inline, Picture, Timestamp, imageUrl } from './shared';

/**
 * How an entry is laid out: as its site's archetype when it carries that archetype's data, and as
 * a plain article otherwise — no data, or data made for another archetype.
 */
export function layoutOf(
  item: Pick<ShowcaseItemV1, 'extraction'>,
  archetype: string,
): 'plain' | 'editorial' | 'cookbook' | 'academy' {
  return item.extraction?.archetype === archetype ? item.extraction.archetype : 'plain';
}

interface Shared {
  ctx: SiteContext;
  item: ShowcaseItemV1;
  words: Words;
}

function ArticleBody({ ctx, item, words, zoom }: Shared & { zoom: boolean }) {
  const settings = ctx.site.item;
  return (
    <div className="prose">
      {item.body.sections.map((section, index) => (
        <section key={index}>
          {section.heading ? (
            <h2>
              {section.heading}
              <Timestamp
                item={item}
                settings={settings}
                words={words}
                atMs={section.atMs}
                videoNumber={section.videoNumber}
              />
            </h2>
          ) : null}
          {section.paragraphs.map((paragraph, at) => (
            <p key={at}>
              <Inline text={paragraph} />
            </p>
          ))}
          {section.figure ? (
            <figure>
              {zoom ? (
                <ZoomImage
                  src={imageUrl(ctx, section.figure)}
                  width={section.figure.width}
                  height={section.figure.height}
                  alt={section.figure.alt ?? ''}
                  openLabel={words.enlarge}
                  closeLabel={words.close}
                />
              ) : (
                <Picture env={ctx} asset={section.figure} />
              )}
              {section.figure.caption || section.figure.atMs !== undefined ? (
                <figcaption>
                  {section.figure.caption}
                  <Timestamp
                    item={item}
                    settings={settings}
                    words={words}
                    atMs={section.figure.atMs}
                    videoNumber={section.videoNumber}
                  />
                </figcaption>
              ) : null}
            </figure>
          ) : null}
        </section>
      ))}
    </div>
  );
}

function Takeaways({ ctx, item, words }: Shared) {
  if (item.body.takeaways.length === 0) return null;
  return (
    <aside className="takeaways" aria-labelledby="takeaways-title">
      <h2 id="takeaways-title">{words.takeaways}</h2>
      <ul>
        {item.body.takeaways.map((takeaway, index) => (
          <li key={index}>
            {takeaway.label ? <strong>{takeaway.label}</strong> : null}
            <span>
              <Inline text={takeaway.text} />
            </span>
            <Timestamp
              item={item}
              settings={ctx.site.item}
              words={words}
              atMs={takeaway.atMs}
              videoNumber={takeaway.videoNumber}
            />
          </li>
        ))}
      </ul>
    </aside>
  );
}

const MACRO_ROWS = [
  ['calories', 'calories'],
  ['proteinG', 'protein'],
  ['carbsG', 'carbs'],
  ['fatG', 'fat'],
] as const;

/** One set of nutrition numbers. A number the entry does not have reads "not stated", never 0. */
function MacroPanel({
  macros,
  estimated,
  words,
  locale,
}: {
  macros: Macros;
  estimated: boolean;
  words: Words;
  locale: string;
}) {
  return (
    <div className="macros" data-estimated={estimated || undefined}>
      <p className="macros-title">
        <span className="macros-kind">{estimated ? words.estimated : words.stated}</span>
        <span className="macros-basis">{words.basis[macros.basis] ?? macros.basis}</span>
      </p>
      <dl>
        {MACRO_ROWS.map(([field, label]) => {
          const value = macros[field];
          const text =
            value === null
              ? null
              : field === 'calories'
                ? words.kcal(formatAmount(value, locale))
                : words.grams(formatAmount(value, locale));
          return (
            <div key={field}>
              <dt>{words[label]}</dt>
              <dd data-unknown={text === null || undefined}>
                {text === null ? words.unknown : `${estimated ? '≈ ' : ''}${text}`}
              </dd>
            </div>
          );
        })}
      </dl>
      {estimated ? <p className="macros-note">{words.estimatedNote}</p> : null}
    </div>
  );
}

function Recipe({ ctx, item, words, data }: Shared & { data: CookbookExtraction }) {
  const locale = ctx.site.locale;
  const total =
    data.prepMinutes === null && data.cookMinutes === null
      ? null
      : (data.prepMinutes ?? 0) + (data.cookMinutes ?? 0);
  const facts: [string, string][] = [];
  if (data.mealType) facts.push([words.mealType, words.meals[data.mealType] ?? data.mealType]);
  if (data.prepMinutes !== null) facts.push([words.prep, words.minutes(data.prepMinutes)]);
  if (data.cookMinutes !== null) facts.push([words.cook, words.minutes(data.cookMinutes)]);
  if (total !== null && data.prepMinutes !== null && data.cookMinutes !== null)
    facts.push([words.total, words.minutes(total)]);
  return (
    <>
      {facts.length > 0 ? (
        <dl className="recipe-facts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="recipe-columns">
        {data.ingredients.length > 0 ? (
          <RecipeInteractive
            locale={locale}
            servings={data.servings}
            ingredients={data.ingredients}
          />
        ) : null}
        {data.steps.length > 0 ? (
          <section className="steps" aria-labelledby="steps-title">
            <h2 id="steps-title">{words.steps}</h2>
            <ol>
              {data.steps.map((step, index) => (
                <li key={index}>
                  <p>
                    <Inline text={step.text} />
                  </p>
                  <Timestamp
                    item={item}
                    settings={ctx.site.item}
                    words={words}
                    atMs={step.atMs}
                    videoNumber={step.videoNumber}
                  />
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </div>
      {data.sourceMacros || data.estimatedMacros ? (
        <section className="nutrition" aria-labelledby="nutrition-title">
          <h2 id="nutrition-title">{words.nutrition}</h2>
          <div className="nutrition-panels">
            {data.sourceMacros ? (
              <MacroPanel
                macros={data.sourceMacros}
                estimated={false}
                words={words}
                locale={locale}
              />
            ) : null}
            {data.estimatedMacros ? (
              <MacroPanel macros={data.estimatedMacros} estimated words={words} locale={locale} />
            ) : null}
          </div>
        </section>
      ) : null}
      {(
        [
          [words.tips, data.tips],
          [words.notes, data.notes],
        ] as const
      ).map(([title, lines]) =>
        lines.length > 0 ? (
          <section key={title} className="tips">
            <h2>{title}</h2>
            <ul>
              {lines.map((line, index) => (
                <li key={index}>
                  <Inline text={line} />
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
    </>
  );
}

function Lesson({ ctx, item, words, data }: Shared & { data: AcademyExtraction }) {
  const facts: [string, string][] = [
    [words.learn, data.lane === 'learn' ? words.learn : words.research],
  ];
  if (data.module) facts.push([words.module, data.module]);
  if (data.difficulty)
    facts.push([words.difficulty, words.levels[data.difficulty] ?? data.difficulty]);
  const lists = [
    [words.objectives, data.objectives, 'objectives'],
    [words.prerequisites, data.prerequisites, 'prerequisites'],
  ] as const;
  return (
    <div className="lesson-intro">
      <ul className="facts lesson-facts">
        {facts.map(([label, value]) => (
          <li key={label} data-tip={label === value ? undefined : label}>
            {value}
          </li>
        ))}
      </ul>
      {lists.map(([title, lines, name]) =>
        lines.length > 0 ? (
          <section key={name} className={`lesson-list lesson-${name}`}>
            <h2>{title}</h2>
            <ul>
              {lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
      {data.chapters.length > 0 ? (
        <nav className="chapters" aria-labelledby="chapters-title">
          <h2 id="chapters-title">{words.chapters}</h2>
          <ol>
            {data.chapters.map((chapter, index) => (
              <li key={index}>
                <span>{chapter.title}</span>
                <Timestamp
                  item={item}
                  settings={ctx.site.item}
                  words={words}
                  atMs={chapter.atMs}
                  videoNumber={chapter.videoNumber}
                />
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      {data.keyTerms.length > 0 ? (
        <section className="key-terms">
          <h2>{words.keyTerms}</h2>
          <dl>
            {data.keyTerms.map((entry, index) => (
              <div key={index}>
                <dt>{entry.term}</dt>
                <dd>{entry.definition}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
    </div>
  );
}

/** An entry's own page. */
export function ItemView({ ctx, item }: { ctx: SiteContext; item: ShowcaseItemV1 }) {
  const { site } = ctx;
  const words = wordsOf(site.locale);
  const shared = { ctx, item, words };
  const layout = layoutOf(item, site.archetype.id);
  const extraction = item.extraction;
  const track = site.tracks.find((entry) => entry.id === item.trackId);
  const editorial =
    layout === 'editorial' && extraction?.archetype === 'editorial' ? extraction.data : null;
  const sourceUrl = allowedLink(item.source.url, site.item.sourceLinks);
  const videoUrl = allowedLink(item.source.videoUrl, site.item.sourceLinks);
  const channel = site.item.attribution ? item.source.channelTitle : '';
  return (
    <article className="entry" data-layout={layout} lang={item.language || undefined}>
      <header className="entry-head">
        <p className="kicker">
          {track ? <a href={sitePath(ctx.base, `/t/${track.slug}`)}>{track.title}</a> : null}
          {editorial?.kicker ? <span>{editorial.kicker}</span> : null}
        </p>
        <h1>{item.title}</h1>
        {item.dek ? <p className="entry-dek">{item.dek}</p> : null}
        <p className="entry-meta">
          <time dateTime={item.publishedAt}>{formatDate(item.publishedAt, site.locale)}</time>
          {editorial?.readingMinutes ? (
            <span>{words.readingMinutes(editorial.readingMinutes)}</span>
          ) : null}
          {channel ? (
            <span>
              {words.from} {channel}
            </span>
          ) : null}
        </p>
        {item.cover ? (
          <figure className="entry-cover">
            <Picture env={ctx} asset={item.cover} eager />
            {item.cover.caption ? <figcaption>{item.cover.caption}</figcaption> : null}
          </figure>
        ) : null}
      </header>

      {editorial?.pullQuote ? (
        <blockquote className="pull-quote">
          <p>{editorial.pullQuote}</p>
        </blockquote>
      ) : null}
      {layout === 'cookbook' && extraction?.archetype === 'cookbook' ? (
        <Recipe {...shared} data={extraction.data} />
      ) : null}
      {layout === 'academy' && extraction?.archetype === 'academy' ? (
        <Lesson {...shared} data={extraction.data} />
      ) : null}

      {layout === 'cookbook' && item.body.sections.length > 0 ? (
        <h2 className="section-rule">{words.article}</h2>
      ) : null}
      <ArticleBody {...shared} zoom={layout === 'academy'} />
      <Takeaways {...shared} />

      <footer className="entry-foot">
        {item.tags.length > 0 ? (
          <ul className="tags">
            {item.tags.map((tag) => (
              <li key={tag}>{tag}</li>
            ))}
          </ul>
        ) : null}
        {sourceUrl || videoUrl ? (
          <p className="entry-source">
            {sourceUrl ? (
              <a href={sourceUrl} target="_blank" rel="noopener noreferrer">
                {words.source}
                {channel ? `: ${channel}` : ''}
              </a>
            ) : null}
            {videoUrl && videoUrl !== sourceUrl ? (
              <a href={videoUrl} target="_blank" rel="noopener noreferrer">
                {words.watch}
              </a>
            ) : null}
          </p>
        ) : null}
      </footer>
    </article>
  );
}
