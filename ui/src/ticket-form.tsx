import type { FormEvent, ReactElement } from 'react';
import { useState } from 'react';
import { apiRequest, type ApiError } from './api';
import { Issue } from './fix-popup';
import { refusalMessage, sentMessage, type SentTicket } from './ticket-messages';

const KINDS: Array<{ value: string; label: string; help: string }> = [
  { value: 'ticket', label: 'Ticket', help: 'A piece of work. The factory edits code and opens a branch or pull request.' },
  { value: 'defect', label: 'Defect', help: 'A bug report. It can be routed to the defect responder.' },
  { value: 'alert', label: 'Alert', help: 'A monitor firing. Logged unless a routing rule picks it up.' },
  { value: 'change', label: 'Change', help: 'A deploy or config change. Logged unless a rule picks it up.' },
  { value: 'signal', label: 'Signal', help: 'Raw text that may hold a risk. Logged unless a rule picks it up.' },
];

export function TicketForm(): ReactElement {
  const [kind, setKind] = useState('ticket');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | undefined>();
  const [problem, setProblem] = useState<ApiError | undefined>();

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setDone(undefined);
    setProblem(undefined);
    const result = await apiRequest<SentTicket>('POST', '/api/tickets', { kind, title, body });
    if (result.ok) {
      setDone(sentMessage(result.data));
      setTitle('');
      setBody('');
    } else setProblem({ ...result.error, error: refusalMessage(result.error) });
    setBusy(false);
  };

  const help = KINDS.find((entry) => entry.value === kind)?.help ?? '';
  return (
    <section aria-labelledby="ticket-heading" className="ticket-form">
      <h3 id="ticket-heading">Send a ticket</h3>
      <p className="count">Sends one ticket to the gateway, signed for you. The same as the curl example in the docs.</p>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="ticket-kind">Kind</label>
        <select id="ticket-kind" value={kind} onChange={(event) => setKind(event.target.value)}>
          {KINDS.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.label}
            </option>
          ))}
        </select>
        <p className="count">{help}</p>
        <label htmlFor="ticket-title">Title</label>
        <input id="ticket-title" value={title} maxLength={1000} onChange={(event) => setTitle(event.target.value)} />
        <label htmlFor="ticket-body">Description</label>
        <textarea id="ticket-body" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
        <button type="submit" className="primary" disabled={busy || title.trim() === ''}>
          {busy ? 'Sending…' : 'Send ticket'}
        </button>
      </form>
      {done !== undefined && <p role="status">{done}</p>}
      {problem !== undefined && (
        <div role="alert" className="banner">
          <Issue message={problem.error} fix={problem.fix} />
        </div>
      )}
    </section>
  );
}
