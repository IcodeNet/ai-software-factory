/** A ticket as the ticket-to-pr workflow reads it. */
export interface WorkItem {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  /** The ticket's address on the tracker it came from, kept so the result can be posted back there. */
  origin?: string;
}
