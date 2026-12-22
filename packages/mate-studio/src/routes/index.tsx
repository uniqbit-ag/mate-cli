import { createFileRoute } from "@tanstack/react-router";

import { loadView, registeredCompanion } from "../lib/queries";
import { companionViewQuery } from "../lib/studio-queries";
import { CompanionView } from "../shell/companion-view";
import { AnalystOverview } from "../views/overview/analyst-overview";
import { Dashboard } from "../views/overview/dashboard";

export const Route = createFileRoute("/")({
  staticData: { view: "dashboard" },
  validateSearch: (raw: { change?: unknown }): { change?: string } =>
    typeof raw.change === "string" && raw.change !== "" ? { change: raw.change } : {},
  loaderDeps: ({ search }) => ({ companion: search.companion, studioMode: search.studioMode }),
  ssr: true,
  loader: async ({ context, deps }) =>
    (await registeredCompanion(context.queryClient, deps))
      ? loadView(context.queryClient, companionViewQuery("dashboard", deps))
      : null,
  component: Overview,
});

function Overview() {
  const search = Route.useSearch();
  return (
    <CompanionView view="dashboard" search={search}>
      {(data) =>
        data.studioMode === "analysis" ? (
          <AnalystOverview payload={{ shipped: data.shipped ?? [], warnings: data.warnings }} />
        ) : (
          <Dashboard
            payload={{
              changes: data.changes ?? [],
              submitted: data.submitted,
              warnings: data.warnings,
              workflow: data.workflow,
              ...(data.paths ? { paths: data.paths } : {}),
              ...(data.noWorkflow ? { noWorkflow: true as const } : {}),
            }}
            selected={search.change}
            companion={search.companion}
          />
        )
      }
    </CompanionView>
  );
}
