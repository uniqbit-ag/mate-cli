import { version } from "../../../package.json";
import {
  PROJECTION_ENV_NAMES,
  PROJECTION_FIELDS,
  type MateProjection,
} from "../../runtime/projection";
import { runtimeWrapperBinPath } from "../../runtime/runtime-directory";
import { getReactDoctorBinPath, getWrapperBinPath } from "../package-paths";
import type { LinkedRepository } from "./types";

export function buildProjection(
  companionPath: string,
  repository: LinkedRepository,
  wrapperBinPath: string = runtimeWrapperBinPath(),
): MateProjection {
  return {
    version,
    companionPath,
    repositoryPath: repository.path,
    repositoryId: repository.id,
    wrapperBinPath,
    reactDoctorBinPath: getReactDoctorBinPath(),
  };
}

export function projectionEnvironment(projection: MateProjection): NodeJS.ProcessEnv {
  return Object.fromEntries(
    PROJECTION_FIELDS.map((field) => [PROJECTION_ENV_NAMES[field], projection[field]]),
  );
}

export function companionEnvironment(companionPath: string): NodeJS.ProcessEnv {
  const values: Record<keyof MateProjection, string> = {
    version,
    companionPath,
    repositoryPath: "",
    repositoryId: "",
    wrapperBinPath: getWrapperBinPath(),
    reactDoctorBinPath: getReactDoctorBinPath(),
  };

  return Object.fromEntries(
    PROJECTION_FIELDS.map((field) => [PROJECTION_ENV_NAMES[field], values[field]]),
  );
}
