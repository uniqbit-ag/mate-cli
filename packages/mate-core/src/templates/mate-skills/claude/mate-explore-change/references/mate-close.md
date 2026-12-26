# Close an exploration

Read this only when the exploration may be over. Steps 1 to 4 are one response.

1. **Summarise** the outcome: what is decided and what is still open. An assumption
   nobody checked is open: name it there, also when it blocks nothing.
2. **Slices.** Slicing test: a feature needs slicing only when it holds more work than
   one review can hold (roughly more than 20 tasks or 800 changed lines) and that work
   splits into behaviours that can each ship and be reviewed on their own. Several Areas
   alone are no reason to slice: they stay one change with a scope per Area. Cut as few
   slices as the work allows, each close to one review's size; merge a slice of fewer
   than about 10 tasks into its neighbour. When each slice needs the one before it to be
   useful, cut only where a reviewer needs a break, not at every behaviour. Suggest
   slices only when the test clearly passes; a borderline case stays one change. Name
   one change per slice in dependency order, with the dependencies (later `dependsOn`
   entries); slices may share one delivery branch. The user decides.
3. **Path.** When `mate workflow list` names paths besides `default`, suggest one by its
   label and description; the user chooses.
4. **Ask** whether the exploration is finished, naming no next stage, and stop there. Skip
   the question when the user already asked to move on or for a final result; that request
   holds across questions in between.
5. **Close** after the yes, or at once when you skipped the question, naming what is
   still open above the hand-off. Run the first command while no change folder exists,
   else the second, with `--workflow <name>` for the chosen path or the one the skill's
   arguments hold:

   ```bash
   mate workflow done mate-explore-change
   mate workflow done mate-explore-change "<change-name>"
   ```

It prints the next actions for the change. End the response with a final `## Next
steps` section: numbered required actions in execution order, with exact commands and
known change names, prerequisites first: required work of this run that is still
open, then the actions the command printed, in its order. A single action is unnumbered instead: the section's last line, its note or `After your review:` on the line above. Summaries, evidence,
warnings, optional work, and deferred context go above it; nothing follows it.
Listing an action never invokes it. Never offer the user an optional command, in or
above the section; optional work appears above it only as a skill invocation labelled
optional, as the command's `optional:` line names it. If the command fails, report its
problems and end without a `Next steps` section.

Swap skill prefixes per **Skill invocation** in `SKILL.md`. Add only what this skill
knows: the agreed change name on the printed action, or that action once per agreed slice
in dependency order. A slice deferred for later is context above the section, not an
action in it.
