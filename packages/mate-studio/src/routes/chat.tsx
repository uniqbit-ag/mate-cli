import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { registeredCompanion } from "../lib/queries";
import { shellQuery } from "../lib/studio-queries";
import { ChatView } from "../views/chat/chat-view";

export const Route = createFileRoute("/chat")({
  staticData: { view: "chat" },
  loaderDeps: ({ search }) => ({ companion: search.companion, studioMode: search.studioMode }),
  ssr: false,
  loader: ({ context, deps }) => registeredCompanion(context.queryClient, deps),
  component: function ChatRoute() {
    const companion = Route.useLoaderData();
    const search = Route.useSearch();
    const { data: shell } = useSuspenseQuery(
      shellQuery({ companion: search.companion, studioMode: search.studioMode }),
    );
    const selected = shell.selected;
    const roots = selected
      ? [selected.path, ...(selected.realPath ? [selected.realPath] : [])]
      : [];
    return companion ? <ChatView key={companion} companion={companion} roots={roots} /> : null;
  },
});
