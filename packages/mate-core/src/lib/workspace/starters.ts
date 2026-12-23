/** The starter workflows of a host application, by id: declarations with `mode: workspace`. */
export const WORKSPACE_STARTERS = {
  "case-review": `# Built-in Workspace Workflow: Case & Compliance Review (no code repository required).
version: 1
id: case-review
label: Case & Compliance Review
description: Structured intake, analysis, human sign-off, and archived dossier.
itemLabel: Case
mode: workspace
artifact: case-dossier
stages:
  - id: intake
    label: Intake & Risk Scan
    steps:
      - skill: case-intake
  - id: analysis
    label: Detailed Analysis
    steps:
      - skill: case-analysis
  - id: sign-off
    label: Human Sign-off
    review:
      - intake
      - analysis
  - id: decision
    label: Final Recommendation
    steps:
      - skill: case-decision
`,
  "decision-record": `# Built-in Workspace Workflow: Decision Record / ADR (no code repository required).
version: 1
id: decision-record
label: Decision Record
description: Capture context, weigh options, review with stakeholders, and record the decision.
itemLabel: Decision
mode: workspace
artifact: decision-record
stages:
  - id: context
    label: Frame Context & Options
    steps:
      - skill: frame-decision
  - id: review
    label: Stakeholder Review
    review:
      - context
      - decision
  - id: record
    label: Finalize Decision
    steps:
      - skill: finalize-decision
`,
  "document-draft": `# Built-in Workspace Workflow: Guided Document Draft (no code repository required).
version: 1
id: document-draft
label: Document Draft & Review
description: Draft a memo, policy, or brief, review it, and prepare final export.
itemLabel: Document
mode: workspace
artifact: document
stages:
  - id: draft
    label: Draft Document
    steps:
      - skill: draft-document
  - id: review
    label: Editorial Review
    review:
      - draft
  - id: finalize
    label: Finalize & Export
    steps:
      - skill: finalize-document
`,
} as const;

export type WorkspaceStarterId = keyof typeof WORKSPACE_STARTERS;
