import { dlopen } from "bun:ffi";

const PROCESS_QUERY_INFORMATION = 0x0400;
const TOKEN_ADJUST_PRIVILEGES_AND_QUERY = 0x0028;
const SE_PRIVILEGE_REMOVED = 0x0004;

/**
 * Takes the rights to back up and restore files from this process and all it starts. Git Bash turns
 * them on for an administrator, and folder permissions then no longer stop a write or a deletion.
 */
export function dropBackupRights(): void {
  const { symbols: kernel32 } = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  });
  const { symbols: advapi32 } = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    LookupPrivilegeValueW: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    AdjustTokenPrivileges: {
      args: ["u64", "i32", "ptr", "u32", "ptr", "ptr"],
      returns: "i32",
    },
  });
  const self = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION, 0, process.pid);
  const token = new BigUint64Array(1);
  if (!self || !advapi32.OpenProcessToken(self, TOKEN_ADJUST_PRIVILEGES_AND_QUERY, token)) {
    throw new Error("cannot open this process's access token");
  }
  for (const name of ["SeBackupPrivilege", "SeRestorePrivilege"]) {
    const privilege = new Uint32Array([1, 0, 0, SE_PRIVILEGE_REMOVED]);
    const luid = privilege.subarray(1, 3);
    const known = advapi32.LookupPrivilegeValueW(null, Buffer.from(`${name}\0`, "utf16le"), luid);
    if (!known || !advapi32.AdjustTokenPrivileges(token[0]!, 0, privilege, 0, null, null)) {
      throw new Error(`cannot drop ${name}`);
    }
  }
  kernel32.CloseHandle(token[0]!);
  kernel32.CloseHandle(self);
}
