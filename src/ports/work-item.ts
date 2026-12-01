/** A ticket as the ticket-to-pr workflow reads it. */
export interface WorkItem {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
}
