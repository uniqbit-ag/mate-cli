import { createRequire } from "node:module";

import { endWindowsProcessTree, signalProcessGroup } from "./host-process";
import { processAlive } from "./opencode-server-record";

/** The processes one started program leads, still reachable after the program itself has exited. */
export interface ProcessGroup {
  /** Takes in the program just started as `pid`; what it starts from then on belongs too. */
  lead(pid: number): void;
  alive(): boolean;
  /** Windows has no signals: there every signal ends the processes at once. */
  signal(signal: NodeJS.Signals): void;
  /** Lets go of the group without ending it. */
  release(): void;
}

type Handle = number | null;

export interface Kernel32 {
  CreateJobObjectW(attributes: null, name: null): Handle;
  OpenProcess(access: number, inherit: number, pid: number): Handle;
  AssignProcessToJobObject(job: Handle, process: Handle): number;
  QueryInformationJobObject(
    job: Handle,
    infoClass: number,
    info: Uint8Array,
    length: number,
    returned: null,
  ): number;
  TerminateJobObject(job: Handle, exitCode: number): number;
  CloseHandle(handle: Handle): number;
}

const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;
const BASIC_ACCOUNTING_INFORMATION = 1;
const BASIC_ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;

let kernel32: Kernel32 | null | undefined;

/** Null outside Bun, the only runtime here that calls into a system library. */
function loadKernel32(): Kernel32 | null {
  if (kernel32 !== undefined) return kernel32;
  try {
    const { dlopen } = createRequire(import.meta.url)("bun:ffi") as {
      dlopen(
        library: string,
        symbols: Record<string, { args: string[]; returns: string }>,
      ): { symbols: unknown };
    };
    kernel32 = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
      QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
      TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    }).symbols as Kernel32;
  } catch {
    kernel32 = null;
  }
  return kernel32;
}

function signalledGroup(): ProcessGroup {
  let leader: number | undefined;
  return {
    lead: (pid) => {
      leader = pid;
    },
    alive: () => {
      if (leader === undefined) return false;
      try {
        process.kill(process.platform === "win32" ? leader : -leader, 0);
        return true;
      } catch {
        return false;
      }
    },
    signal: (signal) => {
      if (leader !== undefined) signalProcessGroup(leader, signal);
    },
    release: () => {},
  };
}

/**
 * A job object holds every descendant, even one whose parent has exited. A program Windows does
 * not let into the job is watched and ended by its process id instead.
 */
export function jobGroup(
  api: Kernel32,
  created: Handle,
  outside: { runs: (pid: number) => boolean; end: (pid: number) => void } = {
    runs: processAlive,
    end: endWindowsProcessTree,
  },
): ProcessGroup {
  let job = created;
  let outsider: number | undefined;
  return {
    lead: (pid) => {
      const handle = api.OpenProcess(PROCESS_TERMINATE_AND_SET_QUOTA, 0, pid);
      const joined = handle && api.AssignProcessToJobObject(job, handle) !== 0;
      if (handle) api.CloseHandle(handle);
      if (!joined) outsider = pid;
    },
    alive: () => {
      if (!job) return false;
      if (outsider !== undefined && outside.runs(outsider)) return true;
      const info = new Uint8Array(BASIC_ACCOUNTING_SIZE);
      const read = api.QueryInformationJobObject(
        job,
        BASIC_ACCOUNTING_INFORMATION,
        info,
        info.length,
        null,
      );
      return read !== 0 && new DataView(info.buffer).getUint32(ACTIVE_PROCESSES_OFFSET, true) > 0;
    },
    signal: () => {
      if (!job) return;
      if (outsider !== undefined && outside.runs(outsider)) outside.end(outsider);
      api.TerminateJobObject(job, 1);
    },
    release: () => {
      if (job) api.CloseHandle(job);
      job = null;
    },
  };
}

/** Create the group before starting its program, which must be started `detached`. */
export function createProcessGroup(): ProcessGroup {
  const api = process.platform === "win32" ? loadKernel32() : null;
  const job = api?.CreateJobObjectW(null, null);
  return api && job ? jobGroup(api, job) : signalledGroup();
}
