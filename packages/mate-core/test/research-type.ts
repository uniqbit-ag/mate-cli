import type { ArtifactType } from "../src/lib/delivery/staging/artifact-type";
import {
  declaredArtifactType,
  type DeclaredTypeOptions,
} from "../src/lib/delivery/staging/declared-type";
import { ARTIFACT_PATHS_VERSION, parseWorkflow } from "../src/lib/workflow/declaration";

export const RESEARCH_FRAMEWORK = `engines:
  mate: ">=${ARTIFACT_PATHS_VERSION}"
capabilities:
  - name: openspec
`;

export const RESEARCH_TYPES = `version: 1
artifacts:
  research:
    change: research/{name}/
    archive: notes/research/{id}/
    delivery: none
    publish:
      apply: { builtin: archive-only }
`;

export const RESEARCH_PATH = `version: 1
stages:
  - id: submit
    artifact: research
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

export function researchType(options: DeclaredTypeOptions = {}): ArtifactType {
  const verdict = parseWorkflow(RESEARCH_TYPES);
  if (!verdict.ok) throw new Error(JSON.stringify(verdict.problems));
  return declaredArtifactType(verdict.workflow!.artifacts[0]!, options);
}
