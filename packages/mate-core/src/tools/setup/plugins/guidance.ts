import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import { companionBlockMarkers } from "../../../runtime/managed-block";
import { writeAtomicThroughLink } from "../../../runtime/write-atomic";
import { removeLegacyGraphifySection } from "../retired-capabilities";

// Marker names derive from the framework identity, never the invocation name.
const upperName = () => FRAMEWORK_NAME.toUpperCase();

function allMateStarts(): string[] {
  return [
    companionBlockMarkers(FRAMEWORK_NAME).start,
    "<!-- COMPANION:GUIDANCE:START -->",
    `<!-- ${upperName()}:COMPANION:GUIDANCE:START -->`,
    `<!-- ${upperName()}:GRAPHIFY:START -->`,
  ];
}

function allMateEnds(): string[] {
  return [
    companionBlockMarkers(FRAMEWORK_NAME).end,
    "<!-- COMPANION:GUIDANCE:END -->",
    `<!-- ${upperName()}:COMPANION:GUIDANCE:END -->`,
    `<!-- ${upperName()}:GRAPHIFY:END -->`,
  ];
}

export async function stripGuidanceBlock(filePath: string): Promise<void> {
  let existing = "";
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    return;
  }

  // Strip all MATE-managed blocks iteratively
  const ALL_MATE_STARTS = allMateStarts();
  const ALL_MATE_ENDS = allMateEnds();
  let content = existing;
  let changed = true;
  while (changed) {
    changed = false;
    for (const startMarker of ALL_MATE_STARTS) {
      if (!content.includes(startMarker)) continue;
      const startIdx = content.indexOf(startMarker);
      const endMarker = ALL_MATE_ENDS.find((m) => content.indexOf(m, startIdx) > startIdx);
      const endIdx = endMarker
        ? content.indexOf(endMarker, startIdx) + endMarker.length
        : startIdx + startMarker.length;
      const before = content.slice(0, startIdx);
      const after = content.slice(endIdx);
      content = (before + after).replace(/\n{3,}/g, "\n\n").trimEnd();
      changed = true;
      break; // restart loop since content changed
    }
  }

  content = removeLegacyGraphifySection(content);

  await writeAtomicThroughLink(filePath, content ? content + "\n" : "");
}

/**
 * Refreshes a file from a template, preserving any non-MATE content.
 * Strips all MATE-managed blocks (COMPANION, GRAPHIFY) from the existing file,
 * then prepends the fresh template content.
 */
export async function refreshFromTemplate(
  filePath: string,
  templatePath: string,
  options: boolean | { ensureParentDir?: boolean; appendSections?: string[] } = false,
): Promise<void> {
  const normalizedOptions =
    typeof options === "boolean" ? { ensureParentDir: options } : (options ?? {});
  let templateContent = "";
  try {
    templateContent = await fs.readFile(templatePath, "utf8");
  } catch {
    return;
  }

  let existing = "";
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    // File doesn't exist yet, just copy template
  }

  // Strip all MATE-managed blocks from existing content
  const ALL_MATE_STARTS = allMateStarts();
  const ALL_MATE_ENDS = allMateEnds();
  let remaining = existing;
  for (const startMarker of ALL_MATE_STARTS) {
    if (!remaining.includes(startMarker)) continue;
    const startIdx = remaining.indexOf(startMarker);
    const endMarker = ALL_MATE_ENDS.find((m) => remaining.indexOf(m, startIdx) > startIdx);
    const endIdx = endMarker
      ? remaining.indexOf(endMarker, startIdx) + endMarker.length
      : startIdx + startMarker.length;
    const before = remaining.slice(0, startIdx);
    const after = remaining.slice(endIdx);
    remaining = (before + after).replace(/\n{3,}/g, "\n\n").trimEnd();
  }

  remaining = removeLegacyGraphifySection(remaining).trimEnd();

  const template = templateContent.trimEnd();
  /**
   * A template carrying no managed markers cannot be stripped by marker above,
   * so without this it would be prepended again on every refresh. Consuming
   * every leading copy also heals a file an earlier refresh already grew.
   */
  if (template) {
    while (remaining.startsWith(template)) {
      remaining = remaining.slice(template.length).trimStart();
    }
  }

  const sections = [
    template,
    ...(normalizedOptions.appendSections ?? []).map((section) => section.trim()).filter(Boolean),
  ];
  if (remaining) {
    sections.push(remaining);
  }

  const result = sections.filter(Boolean).join("\n\n") + "\n";

  if (normalizedOptions.ensureParentDir) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }
  /** A session-start hook may read the file while another session's prepare rewrites it. */
  await writeAtomicThroughLink(filePath, result);
}
