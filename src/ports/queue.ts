/**
 * A durable queue that keeps one copy of a message until it is explicitly deleted. The gateway puts a ticket's
 * key on this queue the moment it is accepted; it deletes the message only after the ticket has actually run.
 * That is what lets the container scale to zero between tickets: a message sitting on the queue is the signal
 * an autoscaler (Container Apps' KEDA azure-queue rule) uses to keep a replica alive, so a scale-down can never
 * happen while there is still work to do.
 */
export interface QueuePort {
  /** Puts one message on the queue. Returns the queue's id for it, used to delete it later. */
  send(body: string): Promise<string>;
  /**
   * Takes up to `max` messages that are not currently held by another receive, each hidden from other
   * receivers for `visibilityTimeoutMs` so a crash before delete() lets the message come back and be retried.
   */
  receive(max: number, visibilityTimeoutMs: number): Promise<QueueMessage[]>;
  /** Removes a message for good. Call this only once the work it represents is actually finished. */
  delete(messageId: string): Promise<void>;
  /** How many messages are waiting right now. Used only for tests and the doctor check, never for scaling logic. */
  approximateLength(): Promise<number>;
}

export interface QueueMessage {
  id: string;
  body: string;
}
