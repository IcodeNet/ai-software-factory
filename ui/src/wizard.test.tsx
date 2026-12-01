import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Icon, ICON_NAMES } from './icons';
import type { SettingRow } from './setting-rows';
import { Wizard } from './wizard';

const row = (key: string, overrides: Partial<SettingRow> = {}): SettingRow => ({ key, description: `${key} text`, secret: false, value: null, isSet: false, default: null, type: 'string', ...overrides });
const ROWS: SettingRow[] = [row('WEBHOOK_SECRET', { secret: true }), row('PORT'), row('REPO_PATH'), row('REPO_URL'), row('BASE_BRANCH'), row('VERIFY_COMMANDS'), row('LOG_LEVEL'), row('NODE_ENV')];

const render = (rows: SettingRow[] = ROWS): string =>
  renderToStaticMarkup(<Wizard rows={rows} hints={{}} status="" check={undefined} onSave={vi.fn()} onReveal={vi.fn()} onCheck={vi.fn()} onAllSettings={vi.fn()} />);

describe('Wizard', () => {
  it('should show only the first question and its two settings when it opens', () => {
    const html = render();

    expect(html).toContain('How will tickets reach the factory?');
    expect(html).toContain('WEBHOOK_SECRET');
    expect(html).toContain('PORT');
  });

  it('should not show settings that belong to other steps when it opens', () => {
    const html = render();

    expect(html).not.toContain('REPO_PATH');
    expect(html).not.toContain('LOG_LEVEL');
  });

  it('should list all eight steps in the progress list', () => {
    expect(render().match(/class="step-link/g)).toHaveLength(8);
  });

  it('should mark the tickets step to do and the repository step done when only the repository is set', () => {
    const html = render([row('WEBHOOK_SECRET', { secret: true }), row('REPO_PATH', { isSet: true, value: '/r' })]);

    expect(html).toContain('to do');
    expect(html).toContain('✓ done');
  });

  it('should offer Back disabled, Next, and a way to the full table on the first step', () => {
    const html = render();

    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Back<\/button>/);
    expect(html).toContain('>Next<');
    expect(html).toContain('All settings');
  });
});

describe('Icon', () => {
  it.each(ICON_NAMES)('should draw %s as a decorative svg on the shared grid', (name) => {
    expect(renderToStaticMarkup(<Icon name={name} />)).toContain('viewBox="0 0 24 24"');
  });

  it('should hide every icon from screen readers because a text label sits beside it', () => {
    expect(renderToStaticMarkup(<Icon name="help" />)).toContain('aria-hidden="true"');
  });
});
