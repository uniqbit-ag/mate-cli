# Comment Pass

One fresh reviewer deletes the comments that the keep-list does not cover and flags the code they excused. You, the agent running `mate-simplify-code`, check its report, fix the accepted flags at the root cause, and offer encodings for claimed constraints. Defer to the reviewer's fresh perspective: it does not share the author's wish to keep a comment.

You do all orchestration. You start the one reviewer; the reviewer starts nothing.

## Scope

- Files the user names: every comment in those files.
- Otherwise the current diff against the base branch, `main` by default, or `origin/main` when no local `main` exists: `git diff "$(git merge-base <base> HEAD)"` plus the untracked files `git ls-files --others --exclude-standard` lists. Only comments on added or changed lines are in scope; a comment on an unchanged line stays, even in a changed file.

## Behavior

This pass may change behavior where an accepted flag requires it: removing a workaround, or fixing the bug a deleted suppression hid. Each such change is the smallest root-cause fix, the project's checks pass after it, and the report names it. Principle 1 applies without exception again in the simplification phase that follows.

## Steps

1. **Snapshot.** Record `git status --porcelain`. Copy every file in scope, and every other file with uncommitted changes, under its repository-relative path, to a new folder outside the repository. The snapshot lets you undo the reviewer's edits without touching the user's uncommitted work.
   - Run `mktemp -d` once per run and reuse the literal path it prints; shell variables do not survive between tool calls. A new folder per run keeps parallel sessions apart. Never use a fixed `$TMPDIR` folder.
   - Where `mktemp` is unavailable (native Windows shells), create the folder in PowerShell and reuse the path it prints: `(New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))).FullName`.
   - Undo edits only from this snapshot: copy a file back, or, for a file that was clean before the reviewer ran, write the output of `git show HEAD:<path>` over it. Never use `git checkout`, `git restore`, `git stash` or `git reset`.
   - However the run ends, also when it stops at step 2 or fails at step 5, delete this folder last.
2. **Find the subagent tool.** Use the runtime's native tool: `Agent` in Claude Code, `spawn_agent` in Codex, `task` in OpenCode. When the runtime offers no tool that starts a subagent, as in Pi, edit nothing yet: tell the user that no fresh reviewer is available and ask whether you should review in this session. Continue only on an explicit yes; then follow the brief yourself, and say in the final report that no fresh reviewer ran.
3. **Start the reviewer.** Start exactly one fresh subagent with write access, and wait for it. Resolve two absolute paths from the folder this skill's `SKILL.md` was loaded from: `comment-review.md` as its brief, and `../mate-why/SKILL.md` for tracing claims. The prompt holds only the scope, its limits and the two paths: tell it to read the brief and follow it, and do not restate the brief's rules. When the scope holds uncommitted edits, say they belong to this session, so it does not report them as another session's work.
4. **Check the report.** Inspect the reviewer's report, its diff, and `git status --porcelain` against the one you recorded.
   - Reject the report when it holds an application-code edit, an edit outside the scope, a deletion the keep-list protects, a `MUST KILL` with a misstated reason, or a flag on code that is intentional and correct.
   - A reshape flag on a surprise in our own code stays actionable. Do not restore that comment.
   - A reference to a spec, proposal, design or change, and artifact rationale or provenance of any form, is no keep exception. Never restore such a comment.
   - A keep survives only with the proof the brief asks for, that it is about something the project cannot change. Delete a keep that is refuted, unproven or still ambiguous. Never restore an ambiguous kill.
   - Before you accept a thin `IMPORTANT` or `do not remove` kill or keep, trace its symbol or follow `../mate-why/SKILL.md` on it.
   - Audit lint and type suppressions in scope that the reviewer missed. A suppression of a rule that protects correctness or safety stays an actionable `MUST KILL`.
5. **Rerun once.** On a rejected report, restore the snapshot and start one new subagent, naming the failure. When you reject the second report as well, restore the snapshot, report the comment pass as failed, and change nothing else in it.
6. **Sketch when a fix needs a shape.** Fix a trivial accepted flag directly: delete a dead path, drop a parameter, or use the real API. When any fix needs a new shape, sketch once for the whole accepted set: trace every system the fix touches, sketch two shapes (types, signatures, module boundaries), and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Stop at the sketch; the next step implements it.
7. **Fix at the root cause.** Implement the smallest root-cause fix inside the scope, and remove every workaround the flags name. Redesign when workarounds repeat; neither widens the scope. Never add a guard that only hides a symptom. When the root cause lies outside the scope, leave those files unchanged, land the smallest in-scope fix, and report the rest as open.
8. **Offer encodings for claimed constraints.** A deleted comment such as `do not remove`, `do not change wording` or `talk to X before changing` claims a constraint. For each one no keep-list entry covers, offer the cheapest in-scope type, runtime check, test or lint rule that enforces it, and wait for the user's approval. A run without a live user needs that approval given up front. With approval, add the encoding; the comment stays deleted. Without it, leave the comment deleted and report the constraint as unenforced.
9. **Run the checks.** When steps 6 to 8 changed code, run the project's type checker and test runner on it.
10. **Clean up.** Delete only the snapshot folder this run created.

## Report Entries

Under **Comment pass** in the skill's final report: the deletion count, restored comments, reruns, whether a fresh reviewer ran, the shape sketch when there was one, fixes, each behavior change, encoding offers and encodings, unenforced constraints, and open work. Accepted `MUST KILL` flags you did not fix become candidates of the simplification phase.
