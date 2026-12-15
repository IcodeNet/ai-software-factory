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
  /** Where the value comes from, by the same merge as `config show`; absent in older test rows. */
  source?: SettingSource;
  /** The console's shell exports this variable, even empty; then saving the settings file changes nothing. */
  shellSet?: boolean;
}

export type SettingSource = 'shell' | 'file' | 'definition' | 'shell+definition' | 'file+definition' | 'default';

const SOURCE_LABELS: Record<SettingSource, { label: string; title: string }> = {
  shell: { label: 'from the shell', title: 'Set in the shell that started the console; it wins over everything else.' },
  file: { label: 'from the settings file', title: 'Set in the settings file (.env unless FACTORY_ENV_FILE names another).' },
  definition: { label: 'from the factory definition', title: 'Filled from the factory definition file that FACTORY_DEFINITION names.' },
  'shell+definition': { label: 'shell + factory definition', title: 'The hooks from the shell and from the factory definition are added together.' },
  'file+definition': { label: 'settings file + factory definition', title: 'The hooks from the settings file and from the factory definition are added together.' },
  default: { label: 'default', title: 'Not set anywhere, so the built-in default applies.' },
};

export function sourceLabel(source: SettingSource): { label: string; title: string } {
  return SOURCE_LABELS[source];
}

/** The file name alone, for warnings; the API sends the full path of the settings file. */
export function settingsFileName(filePath: string | undefined): string {
  const name = filePath?.split(/[\\/]/).pop();
  return name === undefined || name === '' ? '.env' : name;
}

/**
 * Saving always writes the settings file, which a shell variable outranks and which outranks the definition, so the
 * person is told first. An empty shell variable still outranks the file, though its source reads definition or default.
 */
export function saveWarning(row: Pick<SettingRow, 'key' | 'value' | 'source' | 'shellSet'>, draft: string, settingsFile = '.env'): string | undefined {
  if (row.source === undefined || draft === (row.value ?? '')) return undefined;
  const shellHasValue = row.source.startsWith('shell');
  if (shellHasValue) return `The shell that started the console sets this value, and the shell always wins. Saving writes the settings file (${settingsFile}), but that has no effect while the shell still sets it.`;
  if (row.shellSet === true) return `The shell that started the console sets ${row.key} to an empty value, and even an empty shell value hides the settings file. Saving writes the settings file (${settingsFile}), but that has no effect until ${row.key} is removed from the shell (unset ${row.key}) and the console is started again. A gateway already started from that shell also keeps the empty value until it is restarted.`;
  if (!row.source.endsWith('definition') || draft === '') return undefined;
  if (row.key === 'HOOKS_ENABLED') return `Saving writes this whole list to the settings file (${settingsFile}), so the hooks the factory definition file turns on are pinned there and stay on even if the definition file later drops them. The definition file's hooks are still added to whatever you save.`;
  return `This value comes from the factory definition file. Saving writes it to the settings file (${settingsFile}), and that line then wins over the definition file until you remove it.`;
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
  /** The settings file's name, named in the save warnings; `.env` unless FACTORY_ENV_FILE names another. */
  settingsFile?: string;
}

export function SettingsTable({ title, rows, hints, onSave, onReveal, settingsFile }: SettingsTableProps): ReactElement {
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
            <SettingLine key={row.key} row={row} section={section} hint={hints[row.key]} onSave={onSave} onReveal={onReveal} settingsFile={settingsFile} />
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
  settingsFile?: string | undefined;
}

function SourceTag({ source }: { source: SettingSource | undefined }): ReactElement | null {
  if (source === undefined) return null;
  const { label, title } = sourceLabel(source);
  return (
    <div className="setting-source" title={title}>
      {label}
    </div>
  );
}

function SettingLine({ row, section, hint, onSave, onReveal, settingsFile }: SettingLineProps): ReactElement {
  const [draft, setDraft] = useState(row.value ?? '');
  useEffect(() => setDraft(row.value ?? ''), [row.value]);
  const id = `setting-${row.key}`;
  const warning = saveWarning(row, draft, settingsFile);
  if (row.secret) {
    return (
      <tr>
        <th scope="row">
          <code>{row.key}</code>
          {section === undefined ? null : <div className="match-section">{section}</div>}
          <SourceTag source={row.source} />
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
        <SourceTag source={row.source} />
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
        {warning === undefined ? null : (
          <p className="warn definition-warning" role="note">
            {warning}
          </p>
        )}
      </td>
      <td>{describe(row)}</td>
    </tr>
  );
}
