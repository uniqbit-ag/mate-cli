import { DiagramFrame, Flow } from "./frame";

const stages = [
  { title: "Scope", code: "area", detail: "Repository, branch, and area, agreed before fetching" },
  { title: "Mine", code: "review threads", detail: "Human comments only" },
  { title: "Cluster", code: "themes", detail: "Bug, convention, overruled, nit" },
  { title: "Diff", code: "git apply --check", detail: "Rules from themes in 3+ reviews" },
  { title: "Merge", code: "review.md", detail: "Bot reads the default branch" },
];

export function ReviewMdLoop() {
  return (
    <DiagramFrame caption="Each run turns repeated review themes into reviewed rules the bot reads after the merge">
      <Flow items={stages} wideFrom="lg">
        {(stage) => (
          <>
            <div className="text-sm font-semibold">{stage.title}</div>
            <code className="mt-1.5 block truncate font-mono text-[11px] text-fd-primary">
              {stage.code}
            </code>
            <div className="mt-1.5 text-[11px] text-fd-muted-foreground">{stage.detail}</div>
          </>
        )}
      </Flow>
    </DiagramFrame>
  );
}
