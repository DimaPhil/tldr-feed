import { z } from 'zod';

const FRAME_ID = /^[0-9a-f]{64}$/;

/** Frame ids are SHA-256 hex digests; anything else never reaches a file path. */
export function isFrameId(value: string): boolean {
  return FRAME_ID.test(value);
}

/** Position in the video; fits the `integer` columns that store it. */
const atMs = z.number().min(0).max(2_000_000_000).transform(Math.round);
const frameId = z.string().regex(FRAME_ID);

/** The `article` object of a Media Ingest `article` job, as stored in `posts.article`. */
export const articleSchema = z.object({
  title: z.string().trim().min(1),
  dek: z.string(),
  takeaways: z.array(z.object({ label: z.string(), text: z.string(), atMs })),
  sections: z
    .array(
      z.object({
        heading: z.string(),
        atMs,
        paragraphs: z.array(z.string()),
        figure: z.object({ frameId, atMs, caption: z.string(), alt: z.string() }).optional(),
      }),
    )
    .min(1),
  audience: z.string(),
  categories: z.array(z.string()),
  language: z.string(),
});

export type Article = z.infer<typeof articleSchema>;
export type ArticleSection = Article['sections'][number];

const frameSchema = z.object({
  id: frameId,
  atMs,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const segmentSchema = z.object({
  startMs: atMs,
  endMs: atMs,
  text: z.string(),
  speaker: z.string().optional(),
});

/**
 * What is used of a completed `article` job's result. The article and its frames must be well
 * formed; the transcript and the provenance are kept when they are, and never fail the result.
 */
const articleResultSchema = z.object({
  kind: z.literal('article'),
  article: articleSchema,
  frames: z.array(frameSchema),
  segments: z.array(segmentSchema).catch([]),
  detectedLanguage: z.string().nullable().catch(null),
  provider: z.string().catch(''),
  model: z.string().catch(''),
  provenance: z
    .object({
      transcription: z
        .object({
          provider: z.string(),
          engine: z.string().optional(),
          model: z.string().nullish(),
        })
        .optional(),
    })
    .catch({}),
});

export type ArticleResult = z.infer<typeof articleResultSchema>;

/** A frame kept for a post: its file is `<frameId>.webp` in the frame store. */
export interface PostFrame {
  frameId: string;
  atMs: number;
  width: number;
  height: number;
}

/** Validates a job result; a malformed one is an error naming the first offending field. */
export function parseArticleResult(result: unknown): ArticleResult {
  const parsed = articleResultSchema.safeParse(result);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const where = issue?.path.join('.') || 'result';
  throw new Error(`malformed article (${where}: ${issue?.message ?? 'invalid'})`);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** `m:ss`, or `h:mm:ss` from one hour on. */
export function formatTimestamp(ms: number): string {
  const total = Math.floor(ms / 1000);
  const [hours, minutes, seconds] = [
    Math.floor(total / 3600),
    Math.floor(total / 60) % 60,
    total % 60,
  ];
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** The article without figures whose frame is not among `kept`, and those frames in article order. */
export function withFrames(
  article: Article,
  kept: ReadonlyMap<string, PostFrame>,
): { article: Article; frames: PostFrame[] } {
  const frames = new Map<string, PostFrame>();
  const sections = article.sections.map(({ figure, ...section }) => {
    const frame = figure && kept.get(figure.frameId);
    if (!frame) return section;
    frames.set(frame.frameId, frame);
    return { ...section, figure };
  });
  return { article: { ...article, sections }, frames: [...frames.values()] };
}
