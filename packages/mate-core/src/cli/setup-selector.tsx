/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { Box, render as inkRender } from "ink";
import { useEffect } from "react";

import { Text } from "../lib/components/text";
import { SelectMenu, type SelectMenuItem } from "../lib/components/select-menu";
import { WizardFooter } from "../lib/components/wizard-footer";
import { WizardHeader } from "../lib/components/wizard-header";
import { getActiveDistribution } from "../distribution";
import { getRequiredPluginIds, withRequiredSelections } from "../tools/setup/policy";

import {
  type GitModeSelection,
  type SetupSelections,
  DEFAULT_GIT_MODE_SELECTION,
  listSetupCapabilityCompatibilities,
  listSetupGitModeCompatibilities,
  listSetupPackageManagerCompatibilities,
  listSetupProviderCompatibilities,
  listSetupTicketCompatibilities,
} from "../lib/orchestrator/setup-compatibilities";
import type { TicketFormat } from "../lib/orchestrator/types";

interface SetupSelectorOptions {
  initialSelections: SetupSelections;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

export type WizardStep = "providers" | "capabilities" | "gitMode" | "tickets";

interface SetupSelectorProps {
  activeIndex: number;
  currentStep: number;
  selectedProviders: Set<string>;
  selectedPackageManagers: Set<string>;
  selectedCapabilities: Set<string>;
  selectedGitMode: GitModeSelection;
  selectedTicket: TicketFormat;
  onMounted?: () => void;
}

export const setupSelectorDeps = {
  render: inkRender,
};

export interface SetupSelectorItem {
  kind: "provider" | "packageManager" | "capability" | "gitMode" | "ticket";
  id: string;
  label: string;
  description: string;
  language?: string;
  locked?: boolean;
  disabled?: boolean;
  /** Registered with policy "required": pre-selected, locked, and explained. */
  required?: boolean;
}

export interface SetupSelectorState {
  selectedProviders: Set<string>;
  selectedPackageManagers: Set<string>;
  selectedCapabilities: Set<string>;
  selectedGitMode: GitModeSelection;
  selectedTicket?: TicketFormat;
}

export const WIZARD_STEPS: readonly WizardStep[] = [
  "providers",
  "capabilities",
  "gitMode",
  "tickets",
];

/** The Tickets step configures openspec, so it is shown only while openspec is selected. */
export function wizardStepsFor(selectedCapabilities: ReadonlySet<string>): WizardStep[] {
  return WIZARD_STEPS.filter((step) => step !== "tickets" || selectedCapabilities.has("openspec"));
}

const STEP_DISPLAY_NAMES: Record<WizardStep, string> = {
  providers: "Agents",
  capabilities: "Capabilities",
  gitMode: "Git Auto Mode",
  tickets: "Tickets",
};

const RADIO_STEPS: ReadonlySet<WizardStep> = new Set(["gitMode", "tickets"]);

export function parseSelectorInput(
  input: string,
): "up" | "down" | "toggle" | "submit" | "cancel" | "back" | null {
  if (input === "[A") return "up";
  if (input === "[B") return "down";
  if (input === "[D") return "back";
  if (input === " ") return "toggle";
  if (input === "\r" || input === "\n") return "submit";
  if (input === "" || input.toLowerCase() === "q" || input === "") return "cancel";
  return null;
}

const SELECTABLE_PLUGIN_KINDS = new Set(["provider", "packageManager", "capability"]);

// Wizard items for distribution-registered plugins that have no builtin
// compatibility entry (e.g. an enterprise capability added via createMate).
function getDistributionSelectorItems(knownIds: Set<string>): SetupSelectorItem[] {
  return getActiveDistribution()
    .registry.baseEntries()
    .filter(
      (entry) =>
        SELECTABLE_PLUGIN_KINDS.has(entry.plugin.kind) &&
        entry.plugin.selectable !== false &&
        !knownIds.has(entry.plugin.id),
    )
    .map((entry) => ({
      kind: entry.plugin.kind as "provider" | "packageManager" | "capability",
      id: entry.plugin.id,
      label: entry.plugin.label,
      description: entry.plugin.description,
    }));
}

function markRequiredItems(items: SetupSelectorItem[]): SetupSelectorItem[] {
  const requiredIds = getRequiredPluginIds();
  return items.map((item) =>
    SELECTABLE_PLUGIN_KINDS.has(item.kind) && requiredIds.has(item.id)
      ? {
          ...item,
          required: true,
          description: `${item.description} Required by this distribution and cannot be disabled.`,
        }
      : item,
  );
}

export function getSelectableItems(): SetupSelectorItem[] {
  const baseItems: SetupSelectorItem[] = [
    ...listSetupProviderCompatibilities().map((entry) => ({
      kind: "provider" as const,
      id: entry.agent,
      label: entry.label,
      description: entry.description,
    })),
    ...listSetupPackageManagerCompatibilities().map((entry) => ({
      kind: "packageManager" as const,
      id: entry.packageManager,
      label: entry.label,
      description: entry.description,
      language: entry.language,
      locked: entry.locked,
    })),
    ...listSetupCapabilityCompatibilities().map((entry) => ({
      kind: "capability" as const,
      id: entry.capability.name,
      label: entry.label,
      description: entry.description,
    })),
  ];
  const knownIds = new Set(baseItems.map((item) => item.id));

  return markRequiredItems([
    ...baseItems,
    ...getDistributionSelectorItems(knownIds),
    ...listSetupGitModeCompatibilities().map((entry) => ({
      kind: "gitMode" as const,
      id: entry.id,
      label: entry.label,
      description: entry.description,
    })),
    ...listSetupTicketCompatibilities().map((entry) => ({
      kind: "ticket" as const,
      id: entry.id,
      label: entry.label,
      description: entry.description,
    })),
  ]);
}

export function getItemsForStep(step: WizardStep): SetupSelectorItem[] {
  const kindMap: Record<WizardStep, SetupSelectorItem["kind"]> = {
    providers: "provider",
    capabilities: "capability",
    gitMode: "gitMode",
    tickets: "ticket",
  };
  return getSelectableItems().filter((item) => item.kind === kindMap[step]);
}

export function getDisabledCapabilityIds(selectedPackageManagers: Set<string>): Set<string> {
  return new Set(
    listSetupCapabilityCompatibilities()
      .filter((entry) =>
        entry.requires?.packageManagers.some((name) => !selectedPackageManagers.has(name)),
      )
      .map((entry) => entry.capability.name),
  );
}

function renderIndicator(
  selected: boolean,
  options?: { locked?: boolean; disabled?: boolean; mode?: "multi" | "radio" },
): string {
  if (options?.locked) return "   ";
  if (options?.disabled) return "○";
  return selected ? (options?.mode === "radio" ? "●" : "◉") : "○";
}

export function toggleSelectableItem(
  state: SetupSelectorState,
  current: SetupSelectorItem,
): SetupSelectorState {
  let selectedProviders = new Set(state.selectedProviders);
  let selectedPackageManagers = new Set(state.selectedPackageManagers);
  let selectedCapabilities = new Set(state.selectedCapabilities);

  if (current.required) return state;

  if (current.kind === "provider") {
    if (selectedProviders.has(current.id)) selectedProviders.delete(current.id);
    else selectedProviders.add(current.id);
  } else if (current.kind === "packageManager") {
    if (current.locked) return state;
    if (selectedPackageManagers.has(current.id)) selectedPackageManagers.delete(current.id);
    else selectedPackageManagers.add(current.id);

    const disabledCapabilityIds = getDisabledCapabilityIds(selectedPackageManagers);
    if (disabledCapabilityIds.size > 0) {
      selectedCapabilities = new Set(
        [...selectedCapabilities].filter(
          (capabilityName) => !disabledCapabilityIds.has(capabilityName),
        ),
      );
    }
  } else if (current.kind === "capability") {
    if (getDisabledCapabilityIds(selectedPackageManagers).has(current.id)) return state;
    if (selectedCapabilities.has(current.id)) selectedCapabilities.delete(current.id);
    else selectedCapabilities.add(current.id);
  }

  return {
    selectedProviders,
    selectedPackageManagers,
    selectedCapabilities,
    selectedGitMode: state.selectedGitMode,
    ...(state.selectedTicket ? { selectedTicket: state.selectedTicket } : {}),
  };
}

export function selectRadioItem(
  state: SetupSelectorState,
  current: SetupSelectorItem,
): SetupSelectorState {
  if (current.kind !== "gitMode" && current.kind !== "ticket") return state;
  const next: SetupSelectorState = {
    selectedProviders: new Set(state.selectedProviders),
    selectedPackageManagers: new Set(state.selectedPackageManagers),
    selectedCapabilities: new Set(state.selectedCapabilities),
    selectedGitMode: state.selectedGitMode,
    ...(state.selectedTicket ? { selectedTicket: state.selectedTicket } : {}),
  };
  if (current.kind === "gitMode") next.selectedGitMode = current.id as GitModeSelection;
  else next.selectedTicket = current.id as TicketFormat;
  return next;
}

function getInitialActiveIndexForStep(
  step: WizardStep,
  selectedGitMode: GitModeSelection = DEFAULT_GIT_MODE_SELECTION,
  selectedTicket: TicketFormat = "none",
): number {
  let selected: string;
  if (step === "gitMode") selected = selectedGitMode;
  else if (step === "tickets") selected = selectedTicket;
  else return 0;
  const index = getItemsForStep(step).findIndex((item) => item.id === selected);
  return index >= 0 ? index : 0;
}

function SetupSelectorApp({
  activeIndex,
  currentStep,
  selectedProviders,
  selectedPackageManagers,
  selectedCapabilities,
  selectedGitMode,
  selectedTicket,
  onMounted,
}: SetupSelectorProps) {
  useEffect(() => {
    onMounted?.();
  }, [onMounted]);

  const steps = wizardStepsFor(selectedCapabilities);
  const totalSteps = steps.length;
  const stepKey = steps[currentStep];
  const stepName = STEP_DISPLAY_NAMES[stepKey];
  const disabledCapabilityIds = getDisabledCapabilityIds(selectedPackageManagers);
  const navigableItems = getItemsForStep(stepKey);
  const isRadioStep = RADIO_STEPS.has(stepKey);
  const isLastStep = currentStep === totalSteps - 1;
  const enterHint = isLastStep ? "enter confirm" : "enter next";
  const backHint = currentStep > 0 ? " · ← back" : "";
  const footerHint = isRadioStep
    ? `↑↓ navigate · enter select · ${enterHint}${backHint} · q cancel`
    : `↑↓ navigate · space toggle · ${enterHint}${backHint} · q cancel`;

  const menuItems: SelectMenuItem[] = navigableItems.flatMap((item): SelectMenuItem[] => {
    if (item.kind === "provider") {
      return [
        {
          key: `provider:${item.id}`,
          label: item.required ? `${item.label} (required)` : item.label,
          description: item.description,
          indicator: renderIndicator(selectedProviders.has(item.id) || item.required === true),
        },
      ];
    }
    if (item.kind === "capability") {
      const disabled = !item.required && disabledCapabilityIds.has(item.id);
      return [
        {
          key: `capability:${item.id}`,
          label: item.required ? `${item.label} (required)` : item.label,
          description: item.description,
          indicator: renderIndicator(selectedCapabilities.has(item.id) || item.required === true, {
            disabled,
          }),
          dimColor: disabled,
        },
      ];
    }
    if (item.kind === "gitMode") {
      return [
        {
          key: `gitMode:${item.id}`,
          label: item.label,
          description: item.description,
          indicator: renderIndicator(selectedGitMode === item.id, { mode: "radio" }),
        },
      ];
    }
    if (item.kind === "ticket") {
      return [
        {
          key: `ticket:${item.id}`,
          label: item.label,
          description: item.description,
          indicator: renderIndicator(selectedTicket === item.id, { mode: "radio" }),
        },
      ];
    }
    return [];
  });

  return (
    <Box flexDirection="column" width="100%">
      <WizardHeader title={stepName} step={currentStep} totalSteps={totalSteps} />
      {currentStep === 0 && <Text dimColor>Always installing: bun (node)</Text>}
      <Box marginTop={1} flexDirection="column">
        <SelectMenu
          items={menuItems}
          activeIndex={activeIndex}
          mode={isRadioStep ? "radio" : "multi"}
        />
      </Box>
      <WizardFooter hint={footerHint} />
    </Box>
  );
}

export async function selectSetupCompatibilities(
  options: SetupSelectorOptions,
): Promise<SetupSelections | null> {
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? process.stdin;
  const stderr = options.stderr ?? process.stderr;

  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error(
      "Interactive setup selection requires a TTY. Use --allowed-agent/--package-manager/--capability for automation.",
    );
  }

  // Ref stdin before rendering so the event loop stays alive during the gap
  // between render() returning and React's passive effects calling stdin.ref().
  // In Bun, readline's rl.close() leaves stdin paused/unrefed; if beforeExit
  // fires in that window, Ink unmounts before the user can interact.
  return new Promise<SetupSelections | null>((resolve, reject) => {
    let resolved = false;
    const keepAlive = setInterval(() => {}, 1 << 30);
    let currentStep = 0;
    let activeIndex = 0;
    // Required plugins are pre-selected regardless of saved selections.
    const initialSelections = withRequiredSelections(options.initialSelections);
    let selectedProviders = new Set(initialSelections.allowedAgents);
    let selectedPackageManagers = new Set(initialSelections.packageManagers);
    let selectedCapabilities = new Set(initialSelections.capabilities.map((entry) => entry.name));
    let selectedGitMode = initialSelections.selectedGitMode;
    let selectedTicket: TicketFormat = initialSelections.selectedTicket ?? "none";
    let rendered: ReturnType<typeof inkRender> | undefined;

    const cleanup = () => {
      clearInterval(keepAlive);
      stdin.off("data", onData);
      stdin.pause();
      stdin.unref?.();
      stdin.setRawMode?.(false);
      stdin.unref?.();
    };

    const doResolve = (value: SetupSelections | null) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(value);
    };

    const steps = () => wizardStepsFor(selectedCapabilities);
    const getCurrentStep = () => steps()[currentStep];
    const getCurrentItems = () => getItemsForStep(getCurrentStep());

    const rerender = () => {
      rendered?.rerender(
        <SetupSelectorApp
          activeIndex={activeIndex}
          currentStep={currentStep}
          selectedProviders={selectedProviders}
          selectedPackageManagers={selectedPackageManagers}
          selectedCapabilities={selectedCapabilities}
          selectedGitMode={selectedGitMode}
          selectedTicket={selectedTicket}
        />,
      );
    };

    const onData = (chunk: string) => {
      const action = parseSelectorInput(chunk);
      if (!action) return;

      if (action === "back") {
        if (currentStep === 0) return;
        currentStep--;
        activeIndex = 0;
        rerender();
        return;
      }

      if (action === "up") {
        const stepItems = getCurrentItems();
        if (stepItems.length === 0) return;
        activeIndex = activeIndex === 0 ? stepItems.length - 1 : activeIndex - 1;
        rerender();
        return;
      }

      if (action === "down") {
        const stepItems = getCurrentItems();
        if (stepItems.length === 0) return;
        activeIndex = activeIndex === stepItems.length - 1 ? 0 : activeIndex + 1;
        rerender();
        return;
      }

      if (action === "toggle") {
        const stepItems = getCurrentItems();
        const current = stepItems[activeIndex];
        if (!current) return;

        const next = toggleSelectableItem(
          {
            selectedProviders,
            selectedPackageManagers,
            selectedCapabilities,
            selectedGitMode,
          },
          current,
        );
        selectedProviders = next.selectedProviders;
        selectedPackageManagers = next.selectedPackageManagers;
        selectedCapabilities = next.selectedCapabilities;
        selectedGitMode = next.selectedGitMode;
        activeIndex = Math.max(0, Math.min(activeIndex, getCurrentItems().length - 1));
        rerender();
        return;
      }

      if (action === "submit") {
        const stepKey = getCurrentStep();
        if (RADIO_STEPS.has(stepKey)) {
          const current = getCurrentItems()[activeIndex];
          const selected = stepKey === "gitMode" ? selectedGitMode : selectedTicket;
          if (current && current.id !== selected) {
            const next = selectRadioItem(
              {
                selectedProviders,
                selectedPackageManagers,
                selectedCapabilities,
                selectedGitMode,
                selectedTicket,
              },
              current,
            );
            selectedGitMode = next.selectedGitMode;
            selectedTicket = next.selectedTicket ?? selectedTicket;
            rerender();
            return;
          }
        }

        if (currentStep < steps().length - 1) {
          currentStep++;
          activeIndex = getInitialActiveIndexForStep(
            steps()[currentStep],
            selectedGitMode,
            selectedTicket,
          );
          rerender();
          return;
        }
        const builtinCapabilityIds = new Set(
          listSetupCapabilityCompatibilities().map((entry) => entry.capability.name),
        );
        doResolve({
          allowedAgents: [...selectedProviders],
          packageManagers: [...selectedPackageManagers],
          capabilities: [
            ...listSetupCapabilityCompatibilities()
              .filter((entry) => selectedCapabilities.has(entry.capability.name))
              .map((entry) => entry.capability),
            // Distribution-registered capabilities without a builtin entry.
            ...[...selectedCapabilities]
              .filter((id) => !builtinCapabilityIds.has(id))
              .map((id) => ({ name: id })),
          ],
          selectedGitMode,
          selectedTicket,
        });
        rendered?.unmount();
        return;
      }

      doResolve(null);
      rendered?.unmount();
    };

    // Attach the stdin data listener only after the first Ink frame renders.
    // This drains any stdin data buffered before the selector was visible
    // (e.g. the Enter key the user pressed to launch `mate companion setup`), preventing
    // an accidental immediate submit.
    const onMounted = () => {
      stdin.on("data", onData);
    };

    try {
      stdin.setEncoding("utf8");
      stdin.resume();
      stdin.ref();
      stdin.setRawMode?.(true);

      rendered = setupSelectorDeps.render(
        <SetupSelectorApp
          activeIndex={activeIndex}
          currentStep={currentStep}
          selectedProviders={selectedProviders}
          selectedPackageManagers={selectedPackageManagers}
          selectedCapabilities={selectedCapabilities}
          selectedGitMode={selectedGitMode}
          selectedTicket={selectedTicket}
          onMounted={onMounted}
        />,
        { stdin, stdout, stderr, exitOnCtrlC: true, interactive: true },
      );
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }

    rendered.waitUntilExit().then(
      () => {
        if (!resolved) {
          cleanup();
          reject(
            new Error(
              "Interactive setup selector exited unexpectedly before a selection was made.",
            ),
          );
        }
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}
