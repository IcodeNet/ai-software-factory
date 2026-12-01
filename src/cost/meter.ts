import type { AgentRunnerPort } from '../ports/agent-runner';
import type { Completion, ModelPort, TieredModels } from '../ports/model';
import type { CostRecorder } from './recorder';

/** Records every successful completion against the current run; failures cost nothing to record and are left out. */
export function meterModel<T extends ModelPort | TieredModels>(port: T, recorder: Pick<CostRecorder, 'record'>): T {
  return {
    ...port,
    complete: async (prompt, options): Promise<Completion> => {
      const completion = await port.complete(prompt, options);
      recorder.record(prompt, completion);
      return completion;
    },
  };
}

/** Records the usage of every agent run that reports one. A failed run reports none, so it adds nothing. */
export function meterAgent(runner: AgentRunnerPort, recorder: Pick<CostRecorder, 'recordAgent'>): AgentRunnerPort {
  return async (request) => {
    const result = await runner(request);
    if (result.status === 'ok' && result.usage !== undefined) recorder.recordAgent(result.usage);
    return result;
  };
}
