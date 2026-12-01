import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageErrorBoundary } from './page-error-boundary';

describe('PageErrorBoundary', () => {
  it('should show its children when nothing has crashed', () => {
    expect(renderToStaticMarkup(<PageErrorBoundary>fine</PageErrorBoundary>)).toBe('fine');
  });

  it('should turn a crash into a message with the reason when a child throws', () => {
    expect(PageErrorBoundary.getDerivedStateFromError(new TypeError('e.map is not a function'))).toEqual({ message: 'e.map is not a function' });
  });

  it('should say unknown error when what was thrown is not an Error', () => {
    expect(PageErrorBoundary.getDerivedStateFromError('boom')).toEqual({ message: 'unknown error' });
  });
});
