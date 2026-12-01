import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio, hexToRgb, mix, type Rgb } from './contrast';

const CSS = fs.readFileSync(path.join(__dirname, '..', '..', 'ui', 'static', 'tokens.css'), 'utf8');

function theme(selector: string): Record<string, Rgb> {
  const block = CSS.slice(CSS.indexOf(selector));
  const body = block.slice(block.indexOf('{') + 1, block.indexOf('}'));
  const colours: Record<string, Rgb> = {};
  for (const match of body.matchAll(/--fx-([a-z]+):\s*(#[0-9a-fA-F]{6});/g)) colours[match[1] as string] = hexToRgb(match[2] as string);
  return colours;
}

const THEMES = [
  ['dark', theme(":root[data-theme='dark']")],
  ['light', theme(":root[data-theme='light']")],
] as const;

describe.each(THEMES)('the %s theme', (_name, colours) => {
  const background = colours['background'] as Rgb;
  const foreground = colours['foreground'] as Rgb;

  it('should have all seven colours defined', () => {
    expect(Object.keys(colours).sort()).toEqual(['accent', 'background', 'danger', 'foreground', 'info', 'success', 'warning']);
  });

  it.each(['foreground', 'accent', 'danger', 'warning', 'success', 'info'])('should read %s on the page background at 4.5 to 1 or better', (name) => {
    expect(contrastRatio(colours[name] as Rgb, background)).toBeGreaterThanOrEqual(4.5);
  });

  it('should read muted text on the sidebar surface at 4.5 to 1 or better', () => {
    const surface = mix(foreground, background, 6);
    const muted = mix(foreground, background, 70);

    expect(contrastRatio(muted, surface)).toBeGreaterThanOrEqual(4.5);
  });

  it('should read the accent on the selected-row tint at 4.5 to 1 or better', () => {
    const tint = mix(colours['accent'] as Rgb, background, 18);

    expect(contrastRatio(colours['accent'] as Rgb, tint)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['danger', 'warning', 'success', 'info'])('should read %s on its own soft tint (state tiles and step chips) at 4.5 to 1 or better', (name) => {
    const tint = mix(colours[name] as Rgb, background, 18);

    expect(contrastRatio(colours[name] as Rgb, tint)).toBeGreaterThanOrEqual(4.5);
  });

  it('should read the background on the primary button accent at 4.5 to 1 or better', () => {
    expect(contrastRatio(background, colours['accent'] as Rgb)).toBeGreaterThanOrEqual(4.5);
  });
});
