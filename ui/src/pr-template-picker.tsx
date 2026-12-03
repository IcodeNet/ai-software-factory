import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { apiRequest } from './api';
import { Issue } from './fix-popup';
import { Icon } from './icons';

interface Props {
  /** PR_TEMPLATE's current value, so the picker shows what is actually active. */
  current: string | null;
  /** PR_TEMPLATES_DIR's value: a failed listing is only worth a banner when a template folder is set. */
  templatesDir: string | null;
  onSave: (key: string, value: string) => Promise<void>;
}

/** Lists the real files in PR_TEMPLATES_DIR and lets a developer pick one, so a company's own PR body can be used. */
export function PrTemplatePicker({ current, templatesDir, onSave }: Props): ReactElement | null {
  const [templates, setTemplates] = useState<string[] | undefined>();
  const [problem, setProblem] = useState<{ text: string; fix?: string | undefined } | undefined>();

  useEffect(() => {
    void apiRequest<{ templates: string[] }>('GET', '/api/pr-templates').then((result) => {
      if (result.ok) setTemplates(result.data.templates);
      else setProblem({ text: result.error.error, fix: result.error.fix });
    });
  }, []);

  if (problem !== undefined && templatesDir !== null && templatesDir !== '')
    return (
      <div role="alert" className="banner pr-templates-error">
        <Issue message={`Could not list the PR templates: ${problem.text}`} fix={problem.fix} />
      </div>
    );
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
