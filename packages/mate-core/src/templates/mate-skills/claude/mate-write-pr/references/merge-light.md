# Merge Light

The Merge Light rates the risk of merging the branch, from its diff and its commits. Rate it again on every run: an earlier marker says nothing about later commits.

## The colour rule

- 🔴 for a one-way door: any signal under **Red**.
- At least 🟡 for a change to architecture, a domain rule or a security path: any signal under **Architecture**, **Domain** or **Security**.
- 🟡 for a blast radius beyond one deployable: any signal under **Blast radius**. It raises green to yellow, never to red.
- 🟢 otherwise.

The worst signal wins. A bundled pull request takes the worst colour of its parts. A signal under **No signal** raises nothing.

The reason names the strongest signal in a few words, such as `drops the sessions table` or `changes the validity rule`.

## The title

Write a title with every body. Take its conventional header and subject from the branch's commits. The marker follows the conventional header and any `Draft:` prefix:

- `feat(workflow): 🟡 record the named path`
- `Draft: feat(store): 🔴 drop the legacy table`

A title without a header starts with the marker, after any `Draft:`: `🟢 wrap long lines`.

For an open pull request, replace only the marker and keep the author's wording. When its title has no marker, insert one at the place above. The title falls under the permission that covers the body.

## Red

A one-way door: the merge cannot be walked back.

- A destructive migration (DROP, DELETE, RENAME, or UPDATE of existing rows), or a change to an already-merged migration.
- A persisted format that other versions or teammates read, without backward compatibility.
- A field removed from a published contract, or a new required field.
- A new required setting checked at startup.
- User data deleted.
- A native binary shipped to devices.
- `!` or `BREAKING CHANGE` in a commit.
- A door that depends on state outside the diff, such as whether a deleted migration already ran somewhere. The reason names that condition: `one-way if the migration already ran`.

## Architecture

- Module or package boundaries, and code moved into a shared package.
- Public exports or signatures.
- Persistence, data formats, or where the source of truth lives.
- Entrypoints, middleware, interceptors, or the app shell.
- A framework swap or a major upgrade.
- CI or release structure.

## Domain

Only when behaviour changes:

- A business rule or predicate changes.
- The default of a stored setting changes.
- Payloads sent to external systems change.
- Consent, legal or privacy rules change.

## Security

- Auth, session, or a guard.

## Blast radius

Raises green to yellow only:

- Several deployables or published packages.
- Code that runs on every request or screen, or in every pipeline.
- A change that reaches every consumer without their action.
- A flow customers see.

## No signal

- Moves, renames, or import rewrites.
- Diff size.
- Domain terms without a change in behaviour.
