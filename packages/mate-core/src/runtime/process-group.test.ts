import { expect, test } from "bun:test";

import { jobGroup, type Kernel32 } from "./process-group";

const JOB = 1;
const PROCESS = 2;

function kernel(over: Partial<Kernel32>): Kernel32 {
  return {
    CreateJobObjectW: () => JOB,
    OpenProcess: () => PROCESS,
    AssignProcessToJobObject: () => 1,
    QueryInformationJobObject: () => 1,
    TerminateJobObject: () => 1,
    CloseHandle: () => 1,
    ...over,
  };
}

test.each([
  ["cannot be opened", { OpenProcess: () => null }],
  ["cannot join the job", { AssignProcessToJobObject: () => 0 }],
])("a program that %s is still seen and ended", (_name, over) => {
  const running = new Set([42]);
  const group = jobGroup(kernel(over), JOB, {
    runs: (pid) => running.has(pid),
    end: (pid) => running.delete(pid),
  });

  group.lead(42);
  expect(group.alive()).toBe(true);
  group.signal("SIGTERM");
  expect(running.size).toBe(0);
  expect(group.alive()).toBe(false);
});

test("a program in the job is ended through the job alone", () => {
  const ended: number[] = [];
  const group = jobGroup(kernel({}), JOB, { runs: () => true, end: (pid) => ended.push(pid) });

  group.lead(42);
  group.signal("SIGTERM");
  expect(ended).toEqual([]);
});
