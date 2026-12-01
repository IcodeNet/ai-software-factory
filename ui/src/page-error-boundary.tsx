import { Component, type ErrorInfo, type ReactElement, type ReactNode } from 'react';

interface State {
  message: string | undefined;
}

/** Catches a crash in one page so the menu stays and the person is told, instead of a blank screen. */
export class PageErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { message: undefined };

  static getDerivedStateFromError(error: unknown): State {
    return { message: error instanceof Error ? error.message : 'unknown error' };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('page crashed', error, info.componentStack);
  }

  override render(): ReactElement {
    if (this.state.message === undefined) return <>{this.props.children}</>;
    return (
      <section role="alert" aria-label="page error">
        <h2>This page hit an error</h2>
        <p>{this.state.message}</p>
        <p>Open another tab and come back, or reload the page. If it keeps happening, report it with the text above.</p>
      </section>
    );
  }
}
