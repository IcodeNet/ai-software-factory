import type { ReactElement } from 'react';
import { ageText } from './jobs';
import { actionText, KIND_LABEL, type InboxResponse } from './inbox';

/** Read-only: it lists what waits on a person and how to act; the acting happens on each item's own route or command. */
export function WaitingPanel({ inbox, now }: { inbox: InboxResponse; now: number }): ReactElement {
  return (
    <section aria-labelledby="waiting-heading" className="waiting">
      <h3 id="waiting-heading">{`Waiting on you (${inbox.items.length})`}</h3>
      {inbox.notes.map((note) => (
        <p key={note} role="note">
          {note}
        </p>
      ))}
      {inbox.items.length === 0 ? (
        <p>Nothing is waiting on you: no gate needs a decision and no run is held for a person.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">What</th>
                <th scope="col">Waiting</th>
                <th scope="col">What you are asked</th>
                <th scope="col">How to act</th>
              </tr>
            </thead>
            <tbody>
              {inbox.items.map((item) => (
                <tr key={`${item.kind}:${item.ticket}:${item.since}`}>
                  <th scope="row">
                    <div>{KIND_LABEL[item.kind]}</div>
                    <code>{item.ticket}</code> {item.title}
                  </th>
                  <td title={item.since}>{ageText(item.since, now)}</td>
                  <td>
                    <div>{item.asks}</div>
                    {item.reason !== undefined && <div className="match-section">Why: {item.reason}</div>}
                    {item.branch !== undefined && <div className="match-section">Work kept on branch <code>{item.branch}</code></div>}
                  </td>
                  <td>
                    <ul className="waiting-actions">
                      {item.actions.map((action) => (
                        <li key={action.label}>
                          {action.label}: <code>{actionText(action)}</code>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
