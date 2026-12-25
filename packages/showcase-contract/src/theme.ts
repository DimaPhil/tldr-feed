import { z } from 'zod';
import { type Hex, type Issue, hexColor } from './primitives.js';

export const THEME_COLOR_KEYS = [
  'bg',
  'surface',
  'text',
  'muted',
  'accent',
  'accentText',
  'border',
] as const;
export type ThemeColorKey = (typeof THEME_COLOR_KEYS)[number];
export type ThemeColors = Record<ThemeColorKey, Hex>;

export const themeColors = z.strictObject({
  bg: hexColor,
  surface: hexColor,
  text: hexColor,
  muted: hexColor,
  accent: hexColor,
  accentText: hexColor,
  border: hexColor,
});

export const THEME_PRESET_IDS = [
  'paper',
  'slate',
  'warm',
  'midnight',
  'forest',
  'terracotta',
] as const;
export type ThemePresetId = (typeof THEME_PRESET_IDS)[number];

/**
 * The faces the public app bundles. Every one has Latin and Cyrillic glyphs; the `system-*` ones
 * load nothing.
 */
export const FONT_IDS = [
  'system-sans',
  'system-serif',
  'inter',
  'manrope',
  'rubik',
  'source-serif',
  'lora',
  'playfair',
  'pt-serif',
  'jetbrains-mono',
] as const;
export type FontId = (typeof FONT_IDS)[number];

export const THEME_RADII = ['none', 'sm', 'md', 'lg'] as const;
export const THEME_DENSITIES = ['compact', 'comfortable'] as const;

export const theme = z.strictObject({
  preset: z.enum(THEME_PRESET_IDS),
  color: themeColors,
  /** Colors under a dark color scheme; without them the site has one look. */
  dark: themeColors.optional(),
  font: z.strictObject({ heading: z.enum(FONT_IDS), body: z.enum(FONT_IDS) }),
  radius: z.enum(THEME_RADII),
  density: z.enum(THEME_DENSITIES),
});
export type Theme = z.infer<typeof theme>;

/** Starting colors of each preset; a showcase stores its own copy and may change any of them. */
export const THEME_PRESETS: Record<ThemePresetId, { color: ThemeColors; dark?: ThemeColors }> = {
  paper: {
    color: {
      bg: '#fbfaf7',
      surface: '#ffffff',
      text: '#1c1b19',
      muted: '#5f5b53',
      accent: '#1d4ed8',
      accentText: '#ffffff',
      border: '#e4e0d8',
    },
    dark: {
      bg: '#151412',
      surface: '#1e1d1a',
      text: '#ece9e2',
      muted: '#a8a399',
      accent: '#8ab4ff',
      accentText: '#10131a',
      border: '#34322d',
    },
  },
  slate: {
    color: {
      bg: '#f5f7fa',
      surface: '#ffffff',
      text: '#111827',
      muted: '#4b5563',
      accent: '#0f766e',
      accentText: '#ffffff',
      border: '#dbe1e8',
    },
    dark: {
      bg: '#0f141a',
      surface: '#171e27',
      text: '#e5eaf0',
      muted: '#9aa7b6',
      accent: '#5eead4',
      accentText: '#06201d',
      border: '#2a3542',
    },
  },
  warm: {
    color: {
      bg: '#fdf6ec',
      surface: '#fffdf8',
      text: '#2a1f14',
      muted: '#6b5a47',
      accent: '#b45309',
      accentText: '#ffffff',
      border: '#ecdcc4',
    },
    dark: {
      bg: '#1a1410',
      surface: '#241c16',
      text: '#f3e9dc',
      muted: '#b9a892',
      accent: '#f5a524',
      accentText: '#231603',
      border: '#3b2f25',
    },
  },
  midnight: {
    color: {
      bg: '#0b1020',
      surface: '#131a2e',
      text: '#e6eaf5',
      muted: '#9aa4bf',
      accent: '#7c9cff',
      accentText: '#0b1020',
      border: '#263050',
    },
  },
  forest: {
    color: {
      bg: '#f4f7f2',
      surface: '#ffffff',
      text: '#17241b',
      muted: '#4d5f52',
      accent: '#2f6b3f',
      accentText: '#ffffff',
      border: '#d7e1d6',
    },
    dark: {
      bg: '#101712',
      surface: '#18221b',
      text: '#e3ece4',
      muted: '#9db0a1',
      accent: '#7fd093',
      accentText: '#0c1a10',
      border: '#2b3a2f',
    },
  },
  terracotta: {
    color: {
      bg: '#fbf3ee',
      surface: '#fffaf6',
      text: '#2b1a14',
      muted: '#6e554b',
      accent: '#b5482a',
      accentText: '#ffffff',
      border: '#edd9cd',
    },
    dark: {
      bg: '#1b1210',
      surface: '#261a17',
      text: '#f4e6df',
      muted: '#bfa69b',
      accent: '#f08a6c',
      accentText: '#2a0f07',
      border: '#41302a',
    },
  },
};

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2 relative luminance of a `#rrggbb` color. */
export function luminance(hex: string): number {
  const rgb = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return 0.2126 * channel(rgb[0]!) + 0.7152 * channel(rgb[1]!) + 0.0722 * channel(rgb[2]!);
}

/** WCAG 2 contrast ratio of two `#rrggbb` colors: 1 (the same) to 21 (black on white). */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** WCAG AA: 4.5 for body text, 3 for large text and the parts of controls. */
const AA_TEXT = 4.5;
const AA_LARGE = 3;

const CONTRAST_PAIRS: readonly [ThemeColorKey, ThemeColorKey, number][] = [
  ['text', 'bg', AA_TEXT],
  ['text', 'surface', AA_TEXT],
  ['muted', 'bg', AA_TEXT],
  ['muted', 'surface', AA_TEXT],
  ['accentText', 'accent', AA_TEXT],
  ['accent', 'bg', AA_LARGE],
  ['accent', 'surface', AA_LARGE],
];

/** The color pairs of a palette that are too close to read (WCAG AA). */
export function contrastIssues(colors: ThemeColors, path: string): Issue[] {
  return CONTRAST_PAIRS.flatMap(([fg, bg, min]) => {
    const ratio = contrastRatio(colors[fg], colors[bg]);
    return ratio >= min
      ? []
      : [
          {
            path: `${path}.${fg}`,
            message: `${fg} ${colors[fg]} on ${bg} ${colors[bg]} has contrast ${ratio.toFixed(2)}; WCAG AA needs ${min}`,
          },
        ];
  });
}

export function themeIssues(value: Theme, path: string): Issue[] {
  return [
    ...contrastIssues(value.color, `${path}.color`),
    ...(value.dark ? contrastIssues(value.dark, `${path}.dark`) : []),
  ];
}
