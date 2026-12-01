import type { Workflow, WorkEventKind } from '../../ports/index';
import { WorkflowCatalog, type WorkflowFactory } from '../../workflows/engine';

/** A one-step workflow whose only step finishes at once; enough to exercise routing and hand-offs. */
export function makeMockOneStepWorkflow(id: string, kinds: WorkEventKind[]): Workflow {
  return { id, trigger: { kinds }, steps: [{ id: 'work', hookPoints: [] }] };
}

function factoryFor(definition: Workflow): WorkflowFactory {
  return () => ({
    definition,
    steps: { work: { id: 'work', run: async () => ({ status: 'done', output: `${definition.id}-done` }) } },
    quarantine: async () => 'kept',
  });
}

/** A real WorkflowCatalog over one-step workflows, so the dispatcher runs through the real engine. */
export function makeMockChainCatalog(definitions: Workflow[]): WorkflowCatalog {
  return new WorkflowCatalog(Object.fromEntries(definitions.map((definition) => [definition.id, factoryFor(definition)])));
}
