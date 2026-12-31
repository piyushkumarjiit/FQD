import type { ProviderType } from '../models/types';
import { Severity, severityOf } from '../services/capacity';

export { Severity, severityOf } from '../services/capacity';

export const SEVERITY_COLORS = {
  healthy: '#1f9d74',
  warning: '#d97706',
  critical: '#ea580c',
  exhausted: '#dc2626',
  unknown: '#a1a1aa',
} as const;

export const SeverityTokens = {
  healthy: { stroke: '#1f9d74', ink: '#15803d', soft: '#e7f6ec' },
  warning: { stroke: '#d97706', ink: '#b45309', soft: '#fdf3e1' },
  critical: { stroke: '#ea580c', ink: '#c2410c', soft: '#fff1e6' },
  exhausted: { stroke: '#dc2626', ink: '#dc2626', soft: '#fdecec' },
  unknown: { stroke: '#a1a1aa', ink: '#71717a', soft: '#eceae4' },
} as const;
const createProviderPalette = <
  Primary extends string,
  Accent extends string,
  Surface extends string,
  Border extends string,
  Glow extends string,
  Chart extends string,
  ChartAlt extends string,
>(
  primary: Primary,
  accent: Accent,
  surface: Surface,
  border: Border,
  glow: Glow,
  chart: Chart,
  chartAlt: ChartAlt,
) => ({ primary, accent, surface, border, glow, chart, chartAlt } as const);

const UI_SURFACE_COLORS = {
  background: '#f8fafc',
  backgroundWarm: '#f1f5f9',
  card: '#ffffff',
  cardElevated: '#ffffff',
  cardHighlight: '#f1f5f9',
  border: '#cbd5e1',
  borderActive: '#0f172a',
  borderSubtle: '#e2e8f0',
  track: '#e2e8f0',
  text: '#0f172a',
  textMuted: '#475569',
  textSubtle: '#64748b',
  textDisabled: '#94a3b8',
  ink: '#0f172a',
  inkText: '#ffffff',
  normal: '#16a34a',
  normalSoft: '#e7f6ec',
  warning: '#f59e0b',
  critical: '#f97316',
  exhausted: '#ef4444',
  exhaustedSoft: '#fdecec',
  unavailable: '#a1a1aa',
  ring: '#1f9d74',
  ringBlue: '#3b5bdb',
} as const;

const PROVIDER_PALETTES = {
  claude: createProviderPalette('#d97757', '#ea580c', 'rgba(217, 119, 87, 0.10)', 'rgba(217, 119, 87, 0.25)', 'rgba(217, 119, 87, 0.2)', '#d97757', '#e89073'),
  chatgpt: createProviderPalette('#10a37f', '#10a37f', 'rgba(16, 163, 127, 0.08)', 'rgba(16, 163, 127, 0.20)', 'rgba(16, 163, 127, 0.2)', '#10a37f', '#2ec59c'),
  gemini: createProviderPalette('#1a73e8', '#3b82f6', 'rgba(26, 115, 232, 0.08)', 'rgba(26, 115, 232, 0.2)', 'rgba(26, 115, 232, 0.2)', '#1a73e8', '#4285f4'),
  antigravity: createProviderPalette('#4285f4', '#8ab4f8', 'rgba(66, 133, 244, 0.08)', 'rgba(66, 133, 244, 0.2)', 'rgba(66, 133, 244, 0.2)', '#4285f4', '#8ab4f8'),
  deepseek: createProviderPalette('#0066ff', '#3385ff', 'rgba(0, 102, 255, 0.08)', 'rgba(0, 102, 255, 0.2)', 'rgba(0, 102, 255, 0.2)', '#0066ff', '#4d94ff'),
  qwen: createProviderPalette('#615ced', '#807cf2', 'rgba(97, 92, 237, 0.08)', 'rgba(97, 92, 237, 0.2)', 'rgba(97, 92, 237, 0.2)', '#615ced', '#8783f5'),
  mistral: createProviderPalette('#ff7000', '#ff8c33', 'rgba(255, 112, 0, 0.09)', 'rgba(255, 112, 0, 0.22)', 'rgba(255, 112, 0, 0.2)', '#ff7000', '#ff944d'),
  groq: createProviderPalette('#f55036', '#f7735e', 'rgba(245, 80, 54, 0.09)', 'rgba(245, 80, 54, 0.22)', 'rgba(245, 80, 54, 0.2)', '#f55036', '#fa806e'),
  cursor: createProviderPalette('#000000', '#3f3f46', 'rgba(0, 0, 0, 0.06)', 'rgba(0, 0, 0, 0.15)', 'rgba(0, 0, 0, 0.15)', '#27272a', '#52525b'),
  copilot: createProviderPalette('#1f6feb', '#388bfd', 'rgba(31, 111, 235, 0.08)', 'rgba(31, 111, 235, 0.2)', 'rgba(31, 111, 235, 0.2)', '#1f6feb', '#79b8ff'),
  perplexity: createProviderPalette('#20808d', '#22b8cf', 'rgba(32, 128, 141, 0.09)', 'rgba(32, 128, 141, 0.22)', 'rgba(34, 184, 207, 0.2)', '#20808d', '#5bc0ce'),
  grok: createProviderPalette('#18181b', '#52525b', 'rgba(24, 24, 27, 0.06)', 'rgba(24, 24, 27, 0.15)', 'rgba(24, 24, 27, 0.15)', '#27272a', '#6b7280'),
  poe: createProviderPalette('#5d3fd3', '#7c5cf0', 'rgba(93, 63, 211, 0.09)', 'rgba(93, 63, 211, 0.22)', 'rgba(93, 63, 211, 0.2)', '#5d3fd3', '#a98bf5'),
  custom: createProviderPalette('#8b5cf6', '#a78bfa', 'rgba(139, 92, 246, 0.08)', 'rgba(139, 92, 246, 0.2)', 'rgba(139, 92, 246, 0.2)', '#8b5cf6', '#c4b5fd'),
} as const;

export const Colors = {
  ...UI_SURFACE_COLORS,
  ...PROVIDER_PALETTES,
} as const;

type ProviderIdentity = {
  displayName: string;
  vendor: string;
};

const PROVIDER_IDENTITIES: Record<ProviderType, ProviderIdentity> = {
  claude: { displayName: 'Claude', vendor: 'Anthropic' },
  chatgpt: { displayName: 'ChatGPT', vendor: 'OpenAI' },
  gemini: { displayName: 'Gemini', vendor: 'Google' },
  antigravity: { displayName: 'Antigravity', vendor: 'Google AI' },
  deepseek: { displayName: 'DeepSeek', vendor: 'DeepSeek' },
  qwen: { displayName: 'Qwen', vendor: 'Alibaba Qwen' },
  mistral: { displayName: 'Mistral', vendor: 'Mistral AI' },
  groq: { displayName: 'Groq', vendor: 'Groq' },
  cursor: { displayName: 'Cursor', vendor: 'Anysphere' },
  copilot: { displayName: 'GitHub Copilot', vendor: 'GitHub' },
  perplexity: { displayName: 'Perplexity', vendor: 'Perplexity' },
  grok: { displayName: 'Grok', vendor: 'xAI' },
  poe: { displayName: 'Poe', vendor: 'Quora' },
  custom: { displayName: 'Other service', vendor: 'Custom endpoint' },
};

function mapProviderIdentity(field: keyof ProviderIdentity): Record<ProviderType, string> {
  const result = {} as Record<ProviderType, string>;
  for (const key of Object.keys(PROVIDER_IDENTITIES) as ProviderType[]) {
    result[key] = PROVIDER_IDENTITIES[key][field];
  }
  return result;
}

export const PROVIDER_NAMES: Record<ProviderType, string> = mapProviderIdentity('displayName');

export const PROVIDER_COMPANY: Record<ProviderType, string> = mapProviderIdentity('vendor');
export const LAB_BRAND_PALETTES: Record<ProviderType, { primary: string; name: string }> = {
  claude: { primary: '#d97757', name: 'Anthropic' },     // Official Terracotta/Coral
  chatgpt: { primary: '#10a37f', name: 'OpenAI' },       // Official Emerald/Teal
  gemini: { primary: '#1a73e8', name: 'Google' },        // Official Google Blue
  antigravity: { primary: '#4285f4', name: 'Google AI' },// Google AI
  deepseek: { primary: '#0066ff', name: 'DeepSeek' },    // DeepSeek Blue
  qwen: { primary: '#615ced', name: 'Alibaba Qwen' },    // Qwen Violet
  mistral: { primary: '#ff7000', name: 'Mistral' },      // Mistral Flame Orange
  groq: { primary: '#f55036', name: 'Groq' },            // Groq Bright Orange
  cursor: { primary: '#000000', name: 'Cursor' },
  copilot: { primary: '#1f6feb', name: 'GitHub Copilot' },
  perplexity: { primary: '#20808d', name: 'Perplexity' },
  grok: { primary: '#18181b', name: 'Grok' },
  poe: { primary: '#5d3fd3', name: 'Poe' },
  custom: { primary: '#8b5cf6', name: 'Custom' },
};

/** Converts a hex color (#rrggbb) to HSL values [h (0-360), s (0-1), l (0-1)]. */
export function hexToHsl(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.substring(0, 2), 16) / 255;
  const g = parseInt(clean.substring(2, 4), 16) / 255;
  const b = parseInt(clean.substring(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h = h * 60;
  }
  return [Math.round(h * 10) / 10, Math.round(s * 1000) / 1000, Math.round(l * 1000) / 1000];
}

/** Converts HSL values [h (0-360), s (0-1), l (0-1)] to a hex color (#rrggbb). */
export function hslToHex(h: number, s: number, l: number): string {
  // Normalize h to [0, 360)
  h = ((h % 360) + 360) % 360;
  s = Math.max(0, Math.min(1, s));
  l = Math.max(0, Math.min(1, l));

  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;

  if (0 <= h && h < 60) {
    r = c; g = x; b = 0;
  } else if (60 <= h && h < 120) {
    r = x; g = c; b = 0;
  } else if (120 <= h && h < 180) {
    r = 0; g = c; b = x;
  } else if (180 <= h && h < 240) {
    r = 0; g = x; b = c;
  } else if (240 <= h && h < 300) {
    r = x; g = 0; b = c;
  } else if (300 <= h && h < 360) {
    r = c; g = 0; b = x;
  }

  const toHex = (n: number) => {
    const int = Math.round((n + m) * 255);
    const hex = Math.max(0, Math.min(255, int)).toString(16);
    return hex.length === 1 ? '0' + hex : hex;
  };

  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Deterministic string hash (FNV-1a) to HSL hue [0, 360). */
export function hashStringToHue(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

/**
 * Calculates WCAG relative luminance for an sRGB hex color.
 */
export function getRelativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.substring(0, 2), 16) / 255;
  const g = parseInt(clean.substring(2, 4), 16) / 255;
  const b = parseInt(clean.substring(4, 6), 16) / 255;

  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Computes readable text color (white vs slate-900) for a background color to meet WCAG AA.
 */
export function getAccessibleSegmentTextColor(hexColor: string): '#ffffff' | '#0f172a' {
  const lum = getRelativeLuminance(hexColor);
  // Contrast against white (L=1): (1 + 0.05) / (lum + 0.05)
  // Contrast against slate-900 (#0f172a, lum ~ 0.01): (lum + 0.05) / (0.01 + 0.05)
  const contrastWhite = 1.05 / (lum + 0.05);
  const contrastDark = (lum + 0.05) / 0.06;
  return contrastDark >= contrastWhite ? '#0f172a' : '#ffffff';
}

/**
 * Generates N monochromatic shades for a provider account fleet.
 * Preserves exact hue (+/- 0 deg) and avoids mid-tone contrast dead zones (L=46-54%).
 */
export function getProviderAccountShades(provider: ProviderType | string, accountCount: number): string[] {
  if (accountCount <= 0) return [];
  const palette = LAB_BRAND_PALETTES[provider as ProviderType];
  const primaryHex = palette ? palette.primary : hslToHex(hashStringToHue(provider), 0.7, 0.5);

  if (accountCount === 1) return [primaryHex];

  const [baseH, baseS, baseL] = hexToHsl(primaryHex);

  // If primary is near black/dark monochrome (e.g. Cursor #000000)
  if (baseS < 0.05 && baseL < 0.15) {
    const shades: string[] = [];
    const minL = 0.15;
    const maxL = 0.65;
    for (let i = 0; i < accountCount; i++) {
      let l = minL + (i / (accountCount - 1)) * (maxL - minL);
      if (l >= 0.44 && l <= 0.56) {
        l = l < 0.5 ? 0.43 : 0.57;
      }
      shades.push(hslToHex(0, 0, l));
    }
    return shades;
  }

  const shades: string[] = [];
  // For brand colors, vary lightness across a calibrated band
  const lMin = Math.max(0.22, baseL - 0.20);
  const lMax = Math.min(0.78, baseL + 0.20);

  for (let i = 0; i < accountCount; i++) {
    const t = i / (accountCount - 1);
    let l = lMin + t * (lMax - lMin);
    // Mandatory safeguard: skip / clamp away from [46%, 54%] dead zone for text legibility
    if (l >= 0.44 && l <= 0.56) {
      l = l < 0.5 ? 0.43 : 0.57;
    }
    // Also modulate saturation slightly (higher saturation for lighter tones, preserving purity)
    const s = Math.max(0.35, Math.min(0.95, baseS + (t - 0.5) * 0.1));
    shades.push(hslToHex(baseH, s, l));
  }

  return shades;
}

/** Ring color by remaining percent, using severity thresholds and colors. */
export function severityColor(remaining: number | null, providerType?: ProviderType): string {
  const sev = severityOf(remaining);
  if (sev === 'healthy' && providerType === 'gemini') {
    return Colors.ringBlue;
  }
  return SEVERITY_COLORS[sev];
}
