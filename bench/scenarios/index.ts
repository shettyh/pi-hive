import type { DogfoodScenario } from "../types.ts";
import { breakingRefactorScenario } from "./breaking-refactor.ts";
import { contractAmendmentScenario } from "./contract-amendment.ts";
import { detachedReloadScenario } from "./detached-reload.ts";
import { proposalSpliceScenario } from "./proposal-splice.ts";
import { upstreamTrapScenario } from "./upstream-trap.ts";
import { waveFanoutScenario } from "./wave-fanout.ts";

export {
  breakingRefactorScenario,
  contractAmendmentScenario,
  detachedReloadScenario,
  proposalSpliceScenario,
  upstreamTrapScenario,
  waveFanoutScenario,
};

export const DOGFOOD_SCENARIOS: readonly DogfoodScenario[] = Object.freeze([
  waveFanoutScenario,
  breakingRefactorScenario,
  upstreamTrapScenario,
  proposalSpliceScenario,
  contractAmendmentScenario,
  detachedReloadScenario,
]);

export function getScenarioById(id: string): DogfoodScenario | undefined {
  return DOGFOOD_SCENARIOS.find((scenario) => scenario.id === id);
}
