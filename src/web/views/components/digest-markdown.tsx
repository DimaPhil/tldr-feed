import type { Child } from 'hono/jsx';
import { type MarkedToken, type Token, lexer } from 'marked';
import { type Citation, imageRef, splitCitations } from '../../../digest/citations.js';
import type { DigestImage, DigestSource } from '../../../domain/digest.js';
import { formatTimestamp } from '../../../article/article.js';
import { isWatchUrl } from '../../../sources/youtube/timestamps.js';
import { articleUrl } from './article.js';
import { Icon, sourceIcon } from './icon.js';
import { postUrl } from './post-card.js';

interface Links {
  sources: ReadonlyMap<number, DigestSource>;
  /** Labels of the digests that exist, by id. */
  digests: ReadonlyMap<number, string>;
  images: ReadonlyMap<number, DigestImage>;
}

/**
 * A digest's Markdown as JSX. The model's output never becomes markup: tokens without a place
 * here show as the text they are, and the only links and images are those of known sources.
 * `lead`: only its first part, without the heading.
 */
export function DigestMarkdown({
  content,
  lead,
  ...links
}: Links & { content: string; lead?: boolean }) {
  const tokens = lexer(content);
  return <Tokens tokens={lead ? firstPart(tokens) : tokens} links={links} />;
}

/** What comes before the second heading, in words: a preview has its own place for an image. */
function firstPart(tokens: Token[]): Token[] {
  const start = tokens.findIndex((token) => token.type !== 'space');
  const body = tokens.slice(tokens[start]?.type === 'heading' ? start + 1 : start);
  const end = body.findIndex((token) => token.type === 'heading');
  return (end === -1 ? body : body.slice(0, end)).filter((token) => !holdsImage(token));
}

const holdsImage = (token: Token): boolean =>
  token.type === 'paragraph' && Boolean(token.tokens?.some((child) => child.type === 'image'));

function Tokens({ tokens = [], links }: { tokens?: Token[] | undefined; links: Links }) {
  return <>{tokens.map((token) => block(token as MarkedToken, links))}</>;
}

function block(token: MarkedToken, links: Links): Child {
  const inner = (tokens: Token[] | undefined) => <Tokens tokens={tokens} links={links} />;
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'heading': {
      const Heading = `h${Math.min(Math.max(token.depth, 2), 4)}` as 'h2';
      return <Heading>{inner(token.tokens)}</Heading>;
    }
    case 'paragraph':
      // A figure cannot stand in a `<p>`.
      return holdsImage(token) ? <div>{inner(token.tokens)}</div> : <p>{inner(token.tokens)}</p>;
    case 'image': {
      const image = links.images.get(imageRef(token.href) ?? 0);
      return image ? <Figure image={image} caption={token.text} links={links} /> : null;
    }
    case 'list': {
      const items = token.items.map((item) => <li>{inner(item.tokens)}</li>);
      return token.ordered ? <ol start={Number(token.start) || 1}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'blockquote':
      return <blockquote>{inner(token.tokens)}</blockquote>;
    case 'code':
      return (
        <pre>
          <code>{token.text}</code>
        </pre>
      );
    case 'table':
      return (
        <div class="table-scroll">
          <table>
            <tr>
              {token.header.map((cell) => (
                <th>{inner(cell.tokens)}</th>
              ))}
            </tr>
            {token.rows.map((row) => (
              <tr>
                {row.map((cell) => (
                  <td>{inner(cell.tokens)}</td>
                ))}
              </tr>
            ))}
          </table>
        </div>
      );
    case 'hr':
      return <hr />;
    case 'strong':
      return <strong>{inner(token.tokens)}</strong>;
    case 'em':
      return <em>{inner(token.tokens)}</em>;
    case 'del':
      return <del>{inner(token.tokens)}</del>;
    case 'codespan':
      return <code>{token.text}</code>;
    case 'br':
      return <br />;
    case 'link':
      return inner(token.tokens);
    case 'text':
      return token.tokens ? inner(token.tokens) : <Cited text={token.text} links={links} />;
    case 'escape':
      return token.text;
    default:
      return token.raw;
  }
}

/** An image with the model's caption and the post, or the moment of the video, it is from. */
function Figure({ image, caption, links }: { image: DigestImage; caption: string; links: Links }) {
  const seconds = image.atMs === null ? null : Math.floor(image.atMs / 1000);
  return (
    <figure>
      <a href={image.path} target="_blank" rel="noopener" aria-label="Open the image">
        <img
          src={image.path}
          alt={caption}
          width={image.width}
          height={image.height}
          loading="lazy"
          decoding="async"
        />
      </a>
      <figcaption>
        {caption}
        <CitationLink citation={{ kind: 'post', id: image.postId, seconds }} links={links} />
      </figcaption>
    </figure>
  );
}

function Cited({ text, links }: { text: string; links: Links }) {
  return (
    <>
      {splitCitations(text).map((part) =>
        typeof part === 'string'
          ? part
          : part.map((citation) => <CitationLink citation={citation} links={links} />),
      )}
    </>
  );
}

/** A citation of something that is not (or no longer) there shows nothing. */
function CitationLink({ citation, links }: { citation: Citation; links: Links }) {
  if (citation.kind === 'digest') {
    const label = links.digests.get(citation.id);
    return label ? (
      <a class="cite" href={`/digests/${citation.id}`} data-tip={`Digest of ${label}`}>
        {label}
      </a>
    ) : null;
  }
  const source = links.sources.get(citation.id);
  if (!source) return null;
  const name = `${source.channel}: ${source.title}`;
  const { seconds } = citation;
  if (seconds === null)
    return (
      <a class="cite" href={postUrl(source)} data-tip={name} aria-label={name}>
        <Icon name={sourceIcon(source.provider)} size={12} />
      </a>
    );
  const stamp = formatTimestamp(seconds * 1000);
  return isWatchUrl(source.url) ? (
    <a
      class="cite"
      href={`${source.url}&t=${seconds}s`}
      target="_blank"
      rel="noopener"
      data-tip={name}
      aria-label={`${name}, play at ${stamp}`}
    >
      {stamp}
    </a>
  ) : (
    <a
      class="cite"
      href={source.hasArticle ? articleUrl(source) : postUrl(source)}
      data-tip={name}
      aria-label={`${name}, at ${stamp}`}
    >
      {stamp}
    </a>
  );
}
