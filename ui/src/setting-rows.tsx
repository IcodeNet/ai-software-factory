import { Issue } from './fix-popup';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';

export interface SettingRow {
  key: string;
  description: string;
  secret: boolean;
  value: string | null;
  isSet: boolean;
  default: string | null;
  allowed?: string[];
  range?: string;
  type: string;
}

/** The description, plus the allowed numbers when the description does not already say them. */
export function describe(row: { description: string; range?: string }): string {
  const saysRange = /\d\s*(to|-)\s*\d/.test(row.description);
  return row.range === undefined || saysRange ? row.description : `${row.description} (allowed: ${row.range})`;
}

export interface SettingsTableProps {
  title: string;
  rows: Array<{ row: SettingRow; section?: string }>;
  hints: Record<string, string>;
  onSave: (key: string, value: string) => Promise<void>;
  onReveal: (key: string) => Promise<void>;
}

export function SettingsTable({ title, rows, hints, onSave, onReveal }: SettingsTableProps): ReactElement {
  return (
    <fieldset>
      <legend>{title}</legend>
      <table>
        <thead>
          <tr>
            <th scope="col">Setting</th>
            <th scope="col">Value</th>
            <th scope="col">Description</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ row, section }) => (
            <SettingLine key={row.key} row={row} section={section} hint={hints[row.key]} onSave={onSave} onReveal={onReveal} />
          ))}
        </tbody>
      </table>
    </fieldset>
  );
}

interface SettingLineProps {
  section?: string | undefined;
  row: SettingRow;
  hint: string | undefined;
  onSave: (key: string, value: string) => Promise<void>;
  onReveal: (key: string) => Promise<void>;
}

function SettingLine({ row, section, hint, onSave, onReveal }: SettingLineProps): ReactElement {
  const [draft, setDraft] = useState(row.value ?? '');
  useEffect(() => setDraft(row.value ?? ''), [row.value]);
  const id = `setting-${row.key}`;
  if (row.secret) {
    return (
      <tr>
        <th scope="row">
          <code>{row.key}</code>
          {section === undefined ? null : <div className="match-section">{section}</div>}
        </th>
        <td>
          <span className={row.isSet ? 'ok' : 'warn'}>{row.isSet ? '✓ set' : '○ not set'}</span>{' '}
          <button type="button" onClick={() => void onReveal(row.key)}>
            How to set
          </button>
          {hint !== undefined && <Issue message={`${row.key} is a secret, so it is never typed into this page.`} fix={hint} />}
        </td>
        <td>{describe(row)}</td>
      </tr>
    );
  }
  return (
    <tr>
      <th scope="row">
        <label htmlFor={id}>
          <code>{row.key}</code>
          {section === undefined ? null : <div className="match-section">{section}</div>}
        </label>
      </th>
      <td>
        <form
          className="inline"
          onSubmit={(event) => {
            event.preventDefault();
            void onSave(row.key, draft);
          }}
        >
          {row.allowed === undefined ? (
            <input id={id} value={draft} placeholder={row.default ?? ''} onChange={(event) => setDraft(event.target.value)} />
          ) : row.type === 'list' ? (
            <fieldset className="checklist" aria-labelledby={id}>
              {row.allowed.map((option) => {
                const chosen = draft.split(',').map((item) => item.trim()).filter((item) => item !== '');
                const checked = chosen.includes(option);
                return (
                  <label key={option}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => {
                        const next = event.target.checked ? [...chosen, option] : chosen.filter((item) => item !== option);
                        setDraft(next.join(','));
                      }}
                    />
                    {option}
                  </label>
                );
              })}
            </fieldset>
          ) : (
            <select id={id} value={draft} onChange={(event) => setDraft(event.target.value)}>
              <option value="">(default{row.default === null ? '' : `: ${row.default}`})</option>
              {row.allowed.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          )}
          <button type="submit">Save</button>
        </form>
      </td>
      <td>{describe(row)}</td>
    </tr>
  );
}
