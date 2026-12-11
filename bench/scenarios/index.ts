import type { DogfoodScenario } from "../types.ts";
import { breakingRefactorScenario } from "./breaking-refactor.ts";
import { upstreamTrapScenario } from "./upstream-trap.ts";
import { waveFanoutScenario } from "./wave-fanout.ts";

export { breakingRefactorScenario, upstreamTrapScenario, waveFanoutScenario };

export const DOGFOOD_SCENARIOS: readonly DogfoodScenario[] = Object.freeze([
  waveFanoutScenario,
  breakingRefactorScenario,
  upstreamTrapScenario,
]);

export function getScenarioById(id: string): DogfoodScenario | undefined {
  return DOGFOOD_SCENARIOS.find((scenario) => scenario.id === id);
}
