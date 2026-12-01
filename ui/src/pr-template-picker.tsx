import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { apiRequest } from './api';
import { Icon } from './icons';

interface Props {
  /** PR_TEMPLATE's current value, so the picker shows what is actually active. */
  current: string | null;
  onSave: (key: string, value: string) => Promise<void>;
}

/** Lists the real files in PR_TEMPLATES_DIR and lets a developer pick one, so a company's own PR body can be used. */
export function PrTemplatePicker({ current, onSave }: Props): ReactElement | null {
  const [templates, setTemplates] = useState<string[] | undefined>();

  useEffect(() => {
    void apiRequest<{ templates: string[] }>('GET', '/api/pr-templates').then((result) => {
      if (result.ok) setTemplates(result.data.templates);
    });
  }, []);

  if (templates === undefined || templates.length === 0) return null;

  return (
    <section aria-labelledby="pr-template-heading" className="pr-templates">
      <h3 id="pr-template-heading">
        <Icon name="docs" /> PR template
      </h3>
      <p>Pick which template in PR_TEMPLATES_DIR the pull request body uses. Clear it to use the built-in body.</p>
      <select aria-label="PR template" value={current ?? ''} onChange={(event) => void onSave('PR_TEMPLATE', event.target.value)}>
        <option value="">(built-in body)</option>
        {templates.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </section>
  );
}
