import { Chat } from "@ai-sdk/react";
import { CHAT_ROUTE, type ChatModel, chatModel } from "@uniqbit/mate-core/studio";
import { DefaultChatTransport, type UIMessage } from "ai";
import { createStore, type StoreApi } from "zustand/vanilla";

import type { QueuedQuestion } from "../../components/ai-elements/queue";
import { useChatUi } from "../../stores/chat-ui";
import { sentMessages } from "./chat-text";
import { forgetConversation, setForgetConversation } from "./forget-conversation";

export type ChatTransportOptions = ConstructorParameters<typeof DefaultChatTransport<UIMessage>>[0];

export interface Conversation {
  readonly companion: string;
  readonly chat: Chat<UIMessage>;
  readonly queue: StoreApi<{ queued: QueuedQuestion[] }>;
}

export const effortless = (model: ChatModel) =>
  chatModel("claude-code", model)?.effortless === true;

// Outside React so the conversation outlives the Chat view; useChat stops only a chat it created.
let current: Conversation | null = null;

setForgetConversation((keep) => {
  if (!current || current.companion === keep) return;
  void current.chat.stop();
  current = null;
});

/** The companion's conversation; another companion's is stopped and replaced. */
export function conversationFor(companion: string, transport?: ChatTransportOptions): Conversation {
  if (current?.companion === companion) return current;
  forgetConversation();
  const queue = createStore<{ queued: QueuedQuestion[] }>(() => ({ queued: [] }));
  const chat: Chat<UIMessage> = new Chat<UIMessage>({
    transport: new DefaultChatTransport<UIMessage>({
      api: CHAT_ROUTE,
      credentials: "same-origin",
      prepareSendMessagesRequest: ({ id, messages, trigger, messageId }) => {
        const settings = useChatUi.getState();
        return {
          body: {
            companion,
            id,
            messages: sentMessages(messages),
            trigger,
            messageId,
            model: settings.model,
            ...(effortless(settings.model) ? {} : { effort: settings.effort }),
          },
        };
      },
      ...transport,
    }),
    onFinish: ({ isError, isAbort, isDisconnect }) => {
      const [next, ...rest] = queue.getState().queued;
      if (isError || isAbort || isDisconnect || !next) return;
      queue.setState({ queued: rest });
      void chat.sendMessage({ text: next.text });
    },
  });
  current = { companion, chat, queue };
  return current;
}
