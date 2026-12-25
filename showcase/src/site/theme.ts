import {
  type FontId,
  THEME_COLOR_KEYS,
  type Theme,
  type ThemeColors,
} from '@tldr-feed/showcase-contract';

const CSS_NAME: Record<(typeof THEME_COLOR_KEYS)[number], string> = {
  bg: '--bg',
  surface: '--surface',
  text: '--text',
  muted: '--muted',
  accent: '--accent',
  accentText: '--accent-text',
  border: '--border',
};

const HEX = /^#[0-9a-f]{6}$/;

/** `--name:#rrggbb;` for each color; a value that is not a color is left out, never written. */
function declarations(colors: ThemeColors): string {
  return THEME_COLOR_KEYS.flatMap((key) => {
    const value = colors[key];
    return typeof value === 'string' && HEX.test(value) ? [`${CSS_NAME[key]}:${value};`] : [];
  }).join('');
}

/**
 * The stylesheet of a theme: custom properties and nothing else. Its only variable parts are
 * colors that match `#rrggbb`, so no stored text can become CSS.
 */
export function themeCss(theme: Theme): string {
  const light = `:root{color-scheme:${theme.dark ? 'light dark' : 'light'};${declarations(theme.color)}}`;
  const dark = theme.dark
    ? `@media (prefers-color-scheme:dark){:root{${declarations(theme.dark)}}}`
    : '';
  return light + dark;
}

/** The font stack of each face the app bundles (see `app/fonts.css`). */
export const FONT_STACKS: Record<FontId, string> = {
  'system-sans': 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif',
  'system-serif': 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  inter: '"Inter Variable", system-ui, sans-serif',
  manrope: '"Manrope Variable", system-ui, sans-serif',
  rubik: '"Rubik Variable", system-ui, sans-serif',
  'source-serif': '"Source Serif 4 Variable", ui-serif, Georgia, serif',
  lora: '"Lora Variable", ui-serif, Georgia, serif',
  playfair: '"Playfair Display Variable", ui-serif, Georgia, serif',
  'pt-serif': '"PT Serif", ui-serif, Georgia, serif',
  'jetbrains-mono': '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace',
};
