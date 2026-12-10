/**
 * The runtime-specific modules of each managed Agent Runtime, keyed by its registry id. A runtime
 * added to `runtime/agent-runtimes.ts` as managed fails to compile until it is bound here.
 * Launch dispatch and Runtime Surfaces read these bindings. Setup offers the providers a
 * distribution registers (`plugins.ts`), and a guard hook has its own entry point, as
 * `agy-hooks/guard.mjs` is for `agyGuardTranslator`; neither is bound here.
 *
 * Built on first use, so no caller depends on import order; never read the bindings at module top
 * level. The modules it binds never import it back (`agent-runtime-bindings.cycle.test.ts`).
 */
import { managedRuntimes, type ManagedRuntimeId } from "../../runtime/agent-runtimes";
import { errorMessage } from "../../runtime/error-message";
import type { RenderedRuntimeDocuments } from "../../runtime/runtime-document-manifest";
import type { CapabilityContributionInput, SetupContext } from "../../tools/setup/plugin";
import {
  reconcileAgyContributions,
  renderAgyWorkingDocuments,
  updateCompanionAgyMcpServer,
} from "../../tools/setup/providers/agy-format";
import {
  getCompanionClaudeMcpConfigPath,
  reconcileClaudeContributions,
  renderClaudeWorkingDocuments,
} from "../../tools/setup/providers/claude";
import { updateClaudeMcpServer } from "../../tools/setup/providers/claude-format";
import {
  getCompanionOpenCodeConfigPath,
  reconcileOpenCodeContributions,
  renderOpenCodeWorkingDocuments,
} from "../../tools/setup/providers/opencode";
import { updateOpenCodeMcpServer } from "../../tools/setup/providers/opencode-format";
import { emitWarning } from "../live-progress";
import { AgyAdapter } from "./adapters/agy";
import type { LaunchAdapter } from "./adapters/base";
import { ClaudeAdapter } from "./adapters/claude";
import { OpenCodeAdapter } from "./adapters/opencode";
import { PiAdapter } from "./adapters/pi";

/** Takes back what a withdrawn Capability left in the companion's Runtime Surface. */
export interface RuntimeSurfaceWithdrawer {
  /** Owns its failure policy: throws to fail the setup pass, or warns and returns false. */
  removeMcpServer(root: string, name: string): Promise<boolean>;
  guidanceFile: string;
  /** Its MCP config is gitignored: removals there are not reported as changes to commit. */
  uncommittedMcpConfig?: true;
}

/** A Runtime Surface: renders Capability contributions, MCP servers included, for its runtime. */
export interface RuntimeSurfaceBinding {
  reconcile(ctx: SetupContext, inputs: CapabilityContributionInput[]): Promise<void>;
  renderWorking(
    ctx: SetupContext,
    inputs: CapabilityContributionInput[],
  ): Promise<RenderedRuntimeDocuments>;
  withdraw?: RuntimeSurfaceWithdrawer;
}

export interface AgentRuntimeBinding {
  adapter(): LaunchAdapter;
  /** `null`: the runtime has no Runtime Surface (pi reads only the shared `AGENTS.md`). */
  surface: RuntimeSurfaceBinding | null;
}

const REQUIRED_MEMBERS = ["adapter", "surface"] as const;

/** Throws naming the first managed runtime that is unbound or misses a binding member. */
export function assertCompleteBindings(
  bindings: Partial<Record<string, Partial<AgentRuntimeBinding>>>,
  runtimes: readonly string[] = managedRuntimes(),
): void {
  for (const runtime of runtimes) {
    const binding = bindings[runtime];
    if (!binding) throw new Error(`managed Agent Runtime "${runtime}" has no bindings`);
    for (const member of REQUIRED_MEMBERS) {
      if (binding[member] === undefined) {
        throw new Error(`managed Agent Runtime "${runtime}" misses its ${member} binding`);
      }
    }
  }
}

function build(): Record<ManagedRuntimeId, AgentRuntimeBinding> {
  const bindings: Record<ManagedRuntimeId, AgentRuntimeBinding> = {
    claude: {
      adapter: () => new ClaudeAdapter(),
      surface: {
        reconcile: reconcileClaudeContributions,
        renderWorking: renderClaudeWorkingDocuments,
        withdraw: {
          removeMcpServer: (root, name) =>
            updateClaudeMcpServer(getCompanionClaudeMcpConfigPath(root), name, null),
          guidanceFile: "CLAUDE.md",
        },
      },
    },
    opencode: {
      adapter: () => new OpenCodeAdapter(),
      surface: {
        reconcile: reconcileOpenCodeContributions,
        renderWorking: renderOpenCodeWorkingDocuments,
        withdraw: {
          removeMcpServer: (root, name) =>
            updateOpenCodeMcpServer(getCompanionOpenCodeConfigPath(root), name, null),
          guidanceFile: "AGENTS.md",
        },
      },
    },
    pi: {
      adapter: () => new PiAdapter(),
      surface: null,
    },
    agy: {
      adapter: () => new AgyAdapter(),
      surface: {
        reconcile: reconcileAgyContributions,
        renderWorking: renderAgyWorkingDocuments,
        withdraw: {
          removeMcpServer: removeAgyMcpServer,
          uncommittedMcpConfig: true,
          // agy reads the companion's AGENTS.md, as OpenCode does.
          guidanceFile: "AGENTS.md",
        },
      },
    },
  };
  assertCompleteBindings(bindings);
  return bindings;
}

/** A broken agy MCP config is the user's local file: warn instead of failing the whole pass. */
async function removeAgyMcpServer(root: string, name: string): Promise<boolean> {
  try {
    return await updateCompanionAgyMcpServer(root, name, null);
  } catch (error) {
    emitWarning(`could not remove withdrawn MCP server "${name}": ${errorMessage(error)}`);
    return false;
  }
}

let built: Record<ManagedRuntimeId, AgentRuntimeBinding> | undefined;

export function agentRuntimeBindings(): Readonly<Record<ManagedRuntimeId, AgentRuntimeBinding>> {
  built ??= build();
  return built;
}

/** Managed runtimes with a Runtime Surface, in registry order, which is their render order. */
export function runtimeSurfaces(): readonly (readonly [ManagedRuntimeId, RuntimeSurfaceBinding])[] {
  const bindings = agentRuntimeBindings();
  return managedRuntimes().flatMap((runtime) => {
    const surface = bindings[runtime].surface;
    return surface ? [[runtime, surface] as const] : [];
  });
}
