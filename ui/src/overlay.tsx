import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { COMMANDS, filterCommands, HELP, keyAction, moveHighlight, SHORTCUTS } from './help';
import { Icon } from './icons';
import type { Route } from './token';

export type OverlayKind = 'none' | 'palette' | 'help';

interface Props {
  route: Route;
  kind: OverlayKind;
  onKind: (kind: OverlayKind) => void;
  onRun: (commandId: string) => void;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

/** Native <dialog> makes the page behind inert and returns focus to the opener on close. */
function useModal(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    dialog.addEventListener('close', onClose);
    return () => dialog.removeEventListener('close', onClose);
  }, [onClose]);
  return ref;
}

export function Overlays({ route, kind, onKind, onRun }: Props): ReactElement {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const action = keyAction({ key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, typing: isTyping(event.target) });
      if (action === 'open-palette') {
        event.preventDefault();
        onKind('palette');
      } else if (action === 'open-help') {
        event.preventDefault();
        onKind('help');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onKind]);

  return (
    <>
      <Palette open={kind === 'palette'} onClose={() => onKind('none')} onRun={onRun} />
      <HelpDialog open={kind === 'help'} route={route} onClose={() => onKind('none')} />
    </>
  );
}

function Palette({ open, onClose, onRun }: { open: boolean; onClose: () => void; onRun: (id: string) => void }): ReactElement {
  const ref = useModal(open, onClose);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const results = filterCommands(COMMANDS, query);
  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
    }
  }, [open]);
  const run = (id: string): void => {
    onClose();
    onRun(id);
  };
  return (
    <dialog ref={ref} className="overlay" aria-label="Command palette">
      <div className="palette-search">
        <Icon name="search" />
        <input
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-activedescendant={results[index] === undefined ? undefined : `cmd-${results[index].id}`}
          aria-label="Command"
          placeholder="Type a command"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setIndex(moveHighlight(index, 1, results.length));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setIndex(moveHighlight(index, -1, results.length));
            } else if (event.key === 'Enter' && results[index] !== undefined) {
              event.preventDefault();
              run(results[index].id);
            }
          }}
        />
      </div>
      <ul id="palette-list" role="listbox" aria-label="Commands" className="palette-list">
        {results.map((command, position) => (
          <li key={command.id} id={`cmd-${command.id}`} role="option" aria-selected={position === index} className={position === index ? 'on' : undefined} onMouseEnter={() => setIndex(position)} onClick={() => run(command.id)}>
            <span>{command.label}</span>
            <span className="count">{command.hint}</span>
          </li>
        ))}
      </ul>
      <p role="status" className="count">
        {results.length === 0 ? 'No commands match' : `${results.length} command${results.length === 1 ? '' : 's'}`}
      </p>
    </dialog>
  );
}

function HelpDialog({ open, route, onClose }: { open: boolean; route: Route; onClose: () => void }): ReactElement {
  const ref = useModal(open, onClose);
  const topic = HELP[route];
  return (
    <dialog ref={ref} className="overlay" aria-label={`Help: ${topic.title}`}>
      <h2>
        <Icon name="help" /> Help: {topic.title}
      </h2>
      <ul>
        {topic.lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <h3>Keyboard shortcuts</h3>
      <table>
        <tbody>
          {SHORTCUTS.map((shortcut) => (
            <tr key={shortcut.keys}>
              <td>
                <kbd>{shortcut.keys}</kbd>
              </td>
              <td>{shortcut.action}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </dialog>
  );
}
