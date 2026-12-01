import type { ReactElement } from 'react';
import { latestReview, reviewLine, tryText, type JobTrail } from './jobs';

/** A ticket's latest run on its card: step chips, the try count, the review panel and scorecard, and the fault. */
export function TicketTrail({ trail }: { trail: JobTrail }): ReactElement {
  const latest = latestReview(trail);
  const reviews = trail.steps.flatMap((step) => step.reviews ?? []);
  return (
    <>
      {trail.steps.length > 0 && (
        <ol className="job-trail" aria-label="steps of the latest run">
          {trail.steps.map((step) => (
            <li key={step.step} className={`job-step job-step-${step.state}`}>
              {step.step}
              <span className="sr-only"> {step.state}</span>
            </li>
          ))}
        </ol>
      )}
      {tryText(trail) !== undefined && <p className="count job-try">{tryText(trail)}</p>}
      {latest?.verdicts !== undefined && (
        <ul className="review-panel" aria-label="review panel, latest try">
          {latest.verdicts.map((verdict) => (
            <li key={verdict.reviewer} className={verdict.approved ? 'review-tile review-tile-approved' : 'review-tile review-tile-rejected'}>
              <span className="review-tile-name">{verdict.reviewer}</span>
              <span>{verdict.approved ? 'approved' : `rejected, ${verdict.findings} ${verdict.findings === 1 ? 'finding' : 'findings'}`}</span>
            </li>
          ))}
        </ul>
      )}
      {reviews.length > 0 && (
        <ol className="review-scorecard" aria-label="review of each try">
          {reviews.map((review, index) => (
            <li key={`${review.attempt}-${index}`} className={review.approved ? 'ok' : 'fail'}>
              {reviewLine(review)}
            </li>
          ))}
        </ol>
      )}
      {trail.fault !== undefined && (
        <p className="job-fault">
          <code className="job-fault-code">{trail.fault.code}</code> {trail.fault.action}
        </p>
      )}
    </>
  );
}
