# Mate Revise Mode

Revises the planning artifacts a change already has, for example after a person reviewed
them, and keeps them consistent with each other. Not a Delivery Path stage.

1. **Name the change.** Use the change the user names; otherwise infer it from the
   conversation, or list the active changes and ask. `openspec list` also names changes
   awaiting publication: leave a change whose
   `openspec/changes/<name>/delivery.yaml` says `state: submitted` out of the inference
   and the list, checking only that `state` line, and revise one only when the user names
   it. A named submitted change that is not in this checkout, a teammate's or the user's
   own from another machine, is taken into it first with `mate artifact take "<name>"`;
   after the revision it is submitted again with `mate-submit-change`.

2. **Follow the OpenSpec workflow.** Read
   [openspec-update-change.md](openspec-update-change.md) and follow it. Propose the requested edit together with the matching edits to the other
   artifacts, and write each one only after the user confirms it. Never ask for a ticket. Keep a `ticket` in the frontmatter.

3. **Upgrade a minimal change when it outgrows the gate.** When a revision makes a
   `mate-minimal` change fail a statement of the minimal gate (Step 1 of `SKILL.md`), or
   the user asks, name the failing statement and offer the upgrade to `mate-full` once. Declined: continue
   the revision unchanged. Confirmed:

   1. Set `schema: mate-full` in the change's `.openspec.yaml`, first, so `openspec
      instructions` returns the `mate-full` text.
   2. Write the proposal from the existing specs and tasks, then the design, each from
      `openspec instructions <artifact-id> --change "<name>" --json` and each confirmed
      before writing.
   3. Align `tasks.md`: frontmatter `schema: mate-full`, the `← [[proposal]] | [[design]]`
      line after the title, one heading per Area. Keep task numbers and check marks.
   4. Run `openspec validate "<name>" --strict` and `openspec status --change "<name>"`,
      and report any artifact still missing.

   This upgrade is the only case in which revise mode creates a missing artifact. Never
   downgrade a `mate-full` or `mate-v1` change; suggest a new change instead.

4. **Hand off.**
   End the response with a final `## Next steps` section: numbered required actions in execution order, with exact commands and known change names, prerequisites first. A single action is unnumbered instead: the section's last line, its note or `After your review:` on the line above.
   Summaries, evidence, warnings, optional work, and deferred context go above it; nothing
   follows it. Listing an action never invokes it. Never offer the user an optional command, in or above the section; optional work appears above it only as a skill invocation labelled optional.
   Swap skill prefixes per **Skill invocation** in `SKILL.md`.
   Start with reviewing the revised artifacts. When the change already has checked
   tasks, then list `/mate-apply-change <change-name>` to carry the revision into code;
   when every task is checked, `/mate-submit-change <change-name>`.

Guardrails:

- Planning artifacts only; never edit product code.
- Reviews are done by people. Never describe a revision or a passing validation as
  approval.
