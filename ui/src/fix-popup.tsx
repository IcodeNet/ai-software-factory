import type { ReactElement } from 'react';
import { useId, useRef, useState } from 'react';
import { parseFix, stepsFor, subtitleFor } from './fix-help';

/** Copies with the clipboard API, and with a hidden text box when the page is not allowed to use it. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    const copied = document.execCommand('copy');
    box.remove();
    return copied;
  }
}

function CopyButton({ text, label }: { text: string; label: string }): ReactElement {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <>
      <button
        type="button"
        className="copy"
        aria-label={label}
        onClick={() => {
          void copyText(text).then((ok) => {
            setState(ok ? 'copied' : 'failed');
            setTimeout(() => setState('idle'), 2000);
          });
        }}
      >
        {state === 'copied' ? '✓ Copied' : state === 'failed' ? 'Select and copy by hand' : 'Copy'}
      </button>
      <span role="status" className="sr-only">
        {state === 'copied' ? 'Copied to the clipboard' : ''}
      </span>
    </>
  );
}

/** An (i) button that opens a popup with the steps and the command, and a Copy button. */
export function FixHelp({ fix, problem }: { fix: string; problem: string }): ReactElement | null {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const parsed = parseFix(fix);
  if (parsed.command === '') return null;
  return (
    <>
      <button type="button" className="info" aria-label="How to fix this" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
        i
      </button>
      <dialog ref={dialog} className="overlay fix-dialog" aria-labelledby={titleId} onClick={(event) => event.target === dialog.current && dialog.current?.close()}>
        <h3 id={titleId}>How to fix this</h3>
        <p className="what-went-wrong">
          <strong>What went wrong:</strong> {problem}
        </p>
        <ol>
          {stepsFor(fix).map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <div className="fix-command">
          <pre className="fix">{parsed.command}</pre>
          <CopyButton text={parsed.command} label="Copy the command" />
        </div>
        {parsed.alternative !== undefined && (
          <>
            <p>Or {parsed.alternative.label}:</p>
            <div className="fix-command">
              <pre className="fix">{parsed.alternative.command}</pre>
              <CopyButton text={parsed.alternative.command} label="Copy the other command" />
            </div>
          </>
        )}
        <form method="dialog">
          <button type="submit">Close</button>
        </form>
      </dialog>
    </>
  );
}

/** A problem line: the message, one plain sentence under it, and the (i) popup. `quiet` is for a table that already shows the message in the column beside it. */
export function Issue({ message, fix, className, quiet = false }: { message: string; fix: string | undefined; className?: string; quiet?: boolean }): ReactElement {
  const hasFix = fix !== undefined && fix.trim() !== '';
  return (
    <div className={`issue ${className ?? ''}`.trim()}>
      <p className="issue-title">
        {quiet ? <span className="fail">✕ Needs a fix</span> : <span className="fail">✕ {message}</span>}
        {hasFix && <FixHelp fix={fix} problem={message} />}
      </p>
      {hasFix && <p className="issue-sub">{subtitleFor(fix)}</p>}
    </div>
  );
}
