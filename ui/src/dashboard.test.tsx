import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DashboardPage } from './dashboard';

describe('DashboardPage', () => {
  it('should show a heading, a refresh button and a loading line before any answer arrives', () => {
    const html = renderToStaticMarkup(<DashboardPage />);

    expect(html).toContain('Dashboard');
    expect(html).toContain('Refresh');
    expect(html).toContain('Loading');
  });

  it('should not show the count tiles before the gateway has answered', () => {
    expect(renderToStaticMarkup(<DashboardPage />)).not.toContain('jobs by state');
  });
});
