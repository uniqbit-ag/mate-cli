import { spawnSync } from "node:child_process";
import net from "node:net";

import { windowsProgram } from "./windows-programs";

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/** Ends the Windows process `pid` and its descendants, through taskkill by its full path. */
export function endWindowsProcessTree(pid: number, run: typeof spawnSync = spawnSync): void {
  run(windowsProgram("System32\\taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

/** Windows has no process groups or signals: there the process and its descendants are ended. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    endWindowsProcessTree(pid);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {}
}

export async function within(done: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
