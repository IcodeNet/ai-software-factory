import type { ReactElement } from 'react';
import { Issue } from './fix-popup';

export interface Problem {
  key?: string;
  message: string;
  fix: string;
}

/** Problems always show the message and its Fix line as plain text, never as markup. */
export function ProblemList({ problems }: { problems: Problem[] }): ReactElement {
  return (
    <ul className="problems" aria-label="problems">
      {problems.map((problem, index) => (
        <li key={`${problem.key ?? ''}-${index}`}>
          <Issue message={problem.message} fix={problem.fix} />
        </li>
      ))}
    </ul>
  );
}
