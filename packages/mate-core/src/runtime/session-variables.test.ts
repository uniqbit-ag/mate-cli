import { describe, expect, test } from "bun:test";

import { mateSessionEnvironment } from "../lib/orchestrator/adapters/base";
import { projectionEnvironment, buildProjection } from "../lib/orchestrator/projection-record";
import { MATE_ENV } from "./env-names";
import { SESSION_VARIABLES } from "./session-variables";

describe("the variables a companion session sets", () => {
  const companionPath = "/work/companion";
  const repository = { id: "app", path: "/work/app" };

  const launchVariables = (withRepository: boolean) => [
    ...Object.keys(
      mateSessionEnvironment({
        repository: withRepository ? repository : undefined,
        companionPath,
        capabilities: [{ name: "graphify" }, { name: "openspec" }, { name: "react-doctor" }],
        allowedAgents: ["pi"],
        git: "auto",
      }),
    ),
    ...Object.keys(projectionEnvironment(buildProjection(companionPath, repository))),
  ];

  test("the withdrawal list names every variable a pi launch sets, but the payload", () => {
    for (const withRepository of [true, false]) {
      const missing = launchVariables(withRepository).filter(
        (name) => name !== MATE_ENV.guidanceJson && !SESSION_VARIABLES.includes(name),
      );

      expect(missing).toEqual([]);
    }
  });

  test("it never lists the payload, which is masked and never restored", () => {
    expect(SESSION_VARIABLES).not.toContain(MATE_ENV.guidanceJson);
  });

  test("it names MATE_OPENSPEC_ENABLED and GRAPHIFY_OUT", () => {
    expect(SESSION_VARIABLES).toContain("MATE_OPENSPEC_ENABLED");
    expect(SESSION_VARIABLES).toContain("GRAPHIFY_OUT");
  });
});
