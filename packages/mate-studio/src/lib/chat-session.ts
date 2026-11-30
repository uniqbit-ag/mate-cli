import { queryOptions } from "@tanstack/react-query";
import { CHAT_SESSION_ROUTE, type ChatSession } from "@uniqbit/mate-core/studio";

import { call } from "./studio-call";

export const chatSessionQuery = (companion: string) =>
  queryOptions({
    queryKey: [companion, "chat-session"] as const,
    queryFn: () =>
      call<ChatSession>(
        "GET",
        `${CHAT_SESSION_ROUTE}?${new URLSearchParams({ companion }).toString()}`,
      ),
    staleTime: Infinity,
  });
