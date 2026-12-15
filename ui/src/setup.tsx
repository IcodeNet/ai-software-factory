import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from './api';
import { searchSettings, sectionCounts } from './config-view';
import { DefinitionPanel, type DefinitionInfo } from './definition-panel';
import { ProblemList, type Problem } from './problems';
import { PrTemplatePicker } from './pr-template-picker';
import { describe, SettingsTable, settingsFileName, type SettingRow } from './setting-rows';
import { Wizard } from './wizard';

export { describe };

interface SettingsData {
  envFile?: string;
  groups: { name: string; settings: SettingRow[] }[];
  definition?: DefinitionInfo | null;
}

interface CheckData {
  problems: Problem[];
  data?: { envFile?: { path: string } };
}

interface SecretHint {
  key: string;
  fix: string;
}

export function SetupPage(): ReactElement {
  const [settings, setSettings] = useState<SettingsData | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [check, setCheck] = useState<CheckData | undefined>();
  const [hints, setHints] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string>('');
  const [section, setSection] = useState<string | undefined>();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'wizard' | 'all'>('wizard');

  const load = useCallback(async () => {
    const result = await apiRequest<SettingsData>('GET', '/api/settings');
    if (result.ok) {
      setSettings(result.data);
      setLoadError(undefined);
    } else setLoadError(result.error.error);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (key: string, value: string): Promise<void> => {
    const result = value === '' ? await apiRequest<unknown>('DELETE', `/api/settings/${encodeURIComponent(key)}`) : await apiRequest<unknown>('POST', '/api/settings', { key, value });
    if (result.ok) {
      setStatus(`${key} saved`);
      await load();
    } else setStatus(`${result.error.error.startsWith(key) ? '' : `${key}: `}${result.error.error}${result.error.fix === undefined ? '' : ` — ${result.error.fix}`}`);
  };

  const revealHint = async (key: string): Promise<void> => {
    const result = await apiRequest<unknown>('POST', '/api/settings', { key, value: 'x' });
    const hint: SecretHint = { key, fix: result.ok ? '' : (result.error.fix ?? result.error.error) };
    setHints((previous) => ({ ...previous, [hint.key]: hint.fix }));
  };

  const runCheck = async (): Promise<void> => {
    const result = await apiRequest<CheckData>('GET', '/api/check');
    setCheck(result.ok ? result.data : { problems: [{ message: result.error.error, fix: result.error.fix ?? '' }] });
  };

  if (loadError !== undefined) return <p role="alert">Could not load settings: {loadError}</p>;
  if (settings === undefined) return <p>Loading settings…</p>;

  const counts = sectionCounts(settings.groups);
  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const activeName = section ?? settings.groups[0]?.name;
  const active = settings.groups.find((group) => group.name === activeName);
  const searching = query.trim() !== '';
  const hits = searchSettings(settings.groups, query);
  const settingsFile = settingsFileName(settings.envFile);

  if (mode === 'wizard') {
    const rows = settings.groups.flatMap((group) => group.settings);
    return <Wizard rows={rows} hints={hints} status={status} check={check} onSave={save} onReveal={revealHint} onCheck={runCheck} onAllSettings={() => setMode('all')} settingsFile={settingsFile} />;
  }

  return (
    <section aria-labelledby="setup-heading">
      <h2 id="setup-heading">All settings</h2>
      <p>
        <button type="button" className="link" onClick={() => setMode('wizard')}>
          ← Back to the guided setup
        </button>
      </p>
      <p>Edit a value and press Enter or Save. Clear a value to unset it. Under each name you see where its value comes from: the shell, the settings file, the factory definition, or the built-in default. Secrets are never shown or saved here; use the shell line instead.</p>
      <div className="toolbar">
        <button type="button" onClick={() => void runCheck()}>
          Check
        </button>
        <span role="status" aria-live="polite">
          {status}
        </span>
      </div>
      {check !== undefined && (check.problems.length === 0 ? <p className="ok">✓ Check passed: no problems.</p> : <ProblemList problems={check.problems} />)}
      {settings.definition === undefined || settings.definition === null ? null : <DefinitionPanel definition={settings.definition} />}
      <PrTemplatePicker current={settings.groups.flatMap((group) => group.settings).find((row) => row.key === 'PR_TEMPLATE')?.value ?? null} templatesDir={settings.groups.flatMap((group) => group.settings).find((row) => row.key === 'PR_TEMPLATES_DIR')?.value ?? null} onSave={save} />
      <div className="config">
        <nav className="sections" aria-label="sections">
          {counts.map((entry) => (
            <button key={entry.name} type="button" aria-current={entry.name === activeName && !searching ? 'true' : undefined} onClick={() => { setSection(entry.name); setQuery(''); }}>
              <span>{entry.name}</span>
              <span className="count">{entry.count}</span>
            </button>
          ))}
        </nav>
        <div>
          <input className="search" type="search" aria-label="search settings" placeholder={`Search all ${total} settings by name or description`} value={query} onChange={(event) => setQuery(event.target.value)} />
          {searching ? (
            <SettingsTable title={`${hits.length} match${hits.length === 1 ? '' : 'es'}`} rows={hits.map((hit) => ({ row: hit.row, section: hit.section }))} hints={hints} onSave={save} onReveal={revealHint} settingsFile={settingsFile} />
          ) : (
            <SettingsTable title={`${activeName} · ${active?.settings.length ?? 0} settings`} rows={(active?.settings ?? []).map((row) => ({ row }))} hints={hints} onSave={save} onReveal={revealHint} settingsFile={settingsFile} />
          )}
        </div>
      </div>
    </section>
  );
}

