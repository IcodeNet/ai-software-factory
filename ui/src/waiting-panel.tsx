import type { ReactElement } from 'react';
import { ageText } from './jobs';
import { KIND_LABEL, routeText, tokenText, type InboxAction, type InboxResponse } from './inbox';

const GATE_HELP =
  'Gate actions are calls to the gateway\'s review routes; the console has no review page for them yet. Send each one to the gateway address with the header "Authorization: Bearer" and the gate approval token, and a POST also needs the header "x-gate-approver" with your handle. See the Human gates page on the Docs screen.';

function ActionLine({ action }: { action: InboxAction }): ReactElement {
  const route = routeText(action);
  if (route !== undefined)
    return (
      <li>
        {action.label}: <code>{route}</code>
        {action.token === undefined ? null : ` (${tokenText(action.token)})`}
      </li>
    );
  if (action.guide !== undefined)
    return (
      <li>
        {action.label}: open the <a href="#/docs">Docs screen</a> and read <code>{action.guide}</code>
      </li>
    );
  return (
    <li>
      {action.label}: <code>{action.command ?? ''}</code>
    </li>
  );
}

/** Read-only: it lists what waits on a person and how to act; the acting happens on each item's own route or command. */
export function WaitingPanel({ inbox, now, error }: { inbox: InboxResponse | undefined; now: number; error?: string | undefined }): ReactElement {
  const items = inbox?.items ?? [];
  return (
    <section aria-labelledby="waiting-heading" className="waiting">
      <h3 id="waiting-heading">{inbox === undefined ? 'Waiting on you' : `Waiting on you (${items.length})`}</h3>
      {error !== undefined && <p role="alert">Could not read the inbox: {error}</p>}
      {inbox?.notes.map((note) => (
        <p key={note} role="note">
          {note}
        </p>
      ))}
      {items.some((item) => item.kind === 'gate') && <p className="waiting-detail">{GATE_HELP}</p>}
      {inbox === undefined ? null : items.length === 0 ? (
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
              {items.map((item) => (
                <tr key={item.id}>
                  <th scope="row">
                    <div>{KIND_LABEL[item.kind]}</div>
                    <code>{item.ticket}</code> {item.title}
                  </th>
                  <td title={item.since}>{ageText(item.since, now)}</td>
                  <td>
                    <div>{item.asks}</div>
                    {item.gateId !== undefined && (
                      <div className="waiting-detail">
                        Gate <code>{item.gateId}</code>
                      </div>
                    )}
                    {item.reason !== undefined && <div className="waiting-detail">Why: {item.reason}</div>}
                    {item.branches?.map((branch) => (
                      <div key={branch} className="waiting-detail">
                        Work kept on branch <code>{branch}</code>
                      </div>
                    ))}
                  </td>
                  <td>
                    <ul className="waiting-actions">
                      {item.actions.map((action) => (
                        <ActionLine key={`${action.label}:${action.command ?? action.route ?? action.guide ?? ''}`} action={action} />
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
