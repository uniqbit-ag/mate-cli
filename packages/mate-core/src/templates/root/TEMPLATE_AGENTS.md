<!-- MATE:COMPANION:START -->

- When reporting information to me, be extremely concise and sacrifice grammar for the sake of concision. Apply this same preference to comments and JSDoc, not implementation code; retain necessary contract details.
- Code comments: none by default. Refactor a surprise or workaround in our own code, or encode the constraint in a type, runtime check, test, or lint rule, instead of commenting it. Never write narration, banners, commented-out code, workaround justifications, or spec, proposal, design, or change references; that history lives in git and the change artifacts. Keep only: legal or license headers; non-obvious behavior forced by an external dependency, platform, vendor, or protocol; formatter directives, and lint suppressions whose rule is faulty, pedantic, or style-only; doc comments (JSDoc in JS/TS) that define a public API contract and state only what the name and signature hide; compliance or data-handling statements the project requires; issue or RFC links for a constraint code cannot express. Preserve generated files and language-appropriate syntax. Do not rewrite unchanged comments or unrelated code for this preference.
- Never add a `Co-Authored-By: <model>` trailer or model-attribution footer to commit messages.
- Never commit, push, or open a pull request in the working repo (`$MATE_REPO_PATH`) unless the user explicitly asks for it.
- Never connect to a database (local or remote), touch live/external systems (deploys, infra), or take destructive/irreversible actions without asking the user first.

<!-- MATE:COMPANION:END -->
