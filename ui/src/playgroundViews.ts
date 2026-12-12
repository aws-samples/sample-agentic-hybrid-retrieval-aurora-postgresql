import { coreMosaicLabs, mosaicLabManifest, type MosaicLabStage } from "./labMissions";
import { RETRIEVAL_SURFACE } from "./navigation";

/** The Playground request that carries a lab's own request, read from the lab manifest. */
export function playgroundSceneFor(stage: MosaicLabStage): string | undefined {
  return mosaicLabManifest.playground.requests.find((request) => (
    "mission_id" in request
    && coreMosaicLabs.find((mission) => mission.id === request.mission_id)?.stage === stage
  ))?.id;
}

/** The Playground address of a lab's saved example, or undefined when the manifest has none. */
export function playgroundSceneHref(stage: MosaicLabStage): string | undefined {
  const scene = playgroundSceneFor(stage);
  return scene ? `${RETRIEVAL_SURFACE.path}?scene=${scene}` : undefined;
}

/** Lab 3's changed requirement: the follow-up question and the need it names. */
export function labFollowUp(): { query: string; requirement: string } | null {
  const changed = coreMosaicLabs.find((mission) => mission.stage === "reason")?.changed_requirement;
  if (!changed?.query || !changed.requirement) return null;
  return { query: changed.query, requirement: changed.requirement };
}
