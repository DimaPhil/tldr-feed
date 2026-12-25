import { sitePath } from '@/routing/mode';
import type { Card } from '../card';
import { wordsOf } from '../i18n';
import { type CardEnv, CardGrid, CardView } from './shared';
import { Tabs } from './tabs';

type Lesson = Card & { facets: Extract<Card['facets'], { archetype: 'academy' }> };

const isLesson = (card: Card, lane: 'learn' | 'research'): card is Lesson =>
  card.facets?.archetype === 'academy' && card.facets.lane === lane;

/** Lessons in their order: by the place the lesson states, then oldest first. */
const byOrder = (a: Lesson, b: Lesson): number =>
  (a.facets.order ?? Number.MAX_SAFE_INTEGER) - (b.facets.order ?? Number.MAX_SAFE_INTEGER) ||
  a.publishedAt.localeCompare(b.publishedAt);

/** The syllabus: each track, its modules in the order their first lesson appears, their lessons. */
function Syllabus({ cards, env }: { cards: Card[]; env: CardEnv }) {
  const words = wordsOf(env.locale);
  const lessons = cards.filter((card) => isLesson(card, 'learn'));
  const tracks = env.tracks
    .map((track) => ({ track, lessons: lessons.filter((card) => card.trackId === track.id) }))
    .filter((entry) => entry.lessons.length > 0);
  if (tracks.length === 0) return <p className="empty">{words.empty}</p>;
  return (
    <div className="syllabus">
      {tracks.map(({ track, lessons: ofTrack }) => {
        const modules = new Map<string, Lesson[]>();
        for (const lesson of ofTrack.toSorted(byOrder)) {
          const name = lesson.facets.module ?? '';
          modules.set(name, [...(modules.get(name) ?? []), lesson]);
        }
        // Lessons that name no module come last, under a plain heading.
        const ordered = [...modules].toSorted(([a], [b]) => Number(a === '') - Number(b === ''));
        return (
          <section key={track.id} className="syllabus-track">
            {env.tracks.length > 1 ? (
              <h3>
                <a href={sitePath(env.base, `/t/${track.slug}`)}>{track.title}</a>
                <span className="count">{words.lessons(ofTrack.length)}</span>
              </h3>
            ) : null}
            {ordered.map(([name, ofModule]) => (
              <div key={name} className="module">
                <h4>{name || (ordered.length > 1 ? words.otherLessons : words.learn)}</h4>
                <ol>
                  {ofModule.map((lesson, index) => (
                    <li key={lesson.key}>
                      <CardView card={lesson} env={env} number={index + 1} />
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

const RECENT = 30;

/** The three ways into an academy: the syllabus, dated research, and whatever is newest. */
export function LaneBrowser({ cards, env }: { cards: Card[]; env: CardEnv }) {
  const words = wordsOf(env.locale);
  const research = cards.filter((card) => isLesson(card, 'research'));
  return (
    <Tabs labels={[words.learn, words.research, words.recent]}>
      <Syllabus cards={cards} env={env} />
      {research.length > 0 ? (
        <CardGrid cards={research} env={env} />
      ) : (
        <p className="empty">{words.empty}</p>
      )}
      {cards.length > 0 ? (
        <CardGrid cards={cards.slice(0, RECENT)} env={env} />
      ) : (
        <p className="empty">{words.empty}</p>
      )}
    </Tabs>
  );
}
