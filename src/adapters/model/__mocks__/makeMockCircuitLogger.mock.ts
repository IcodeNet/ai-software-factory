import { vi, type Mock } from 'vitest';
import type { CircuitLogger } from '../circuit-breaker';

export type MockCircuitLogger = CircuitLogger & { info: Mock<CircuitLogger['info']>; warn: Mock<CircuitLogger['warn']> };

export function makeMockCircuitLogger(): MockCircuitLogger {
  return { info: vi.fn<CircuitLogger['info']>(), warn: vi.fn<CircuitLogger['warn']>() };
}
