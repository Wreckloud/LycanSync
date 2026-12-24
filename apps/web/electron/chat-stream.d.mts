import type { ChatMessagePage, ChatProgress } from '../src/chat/chatApi';

export function connectChatStream(origin: string, token: string, groupId: string, progress: ChatProgress,
  receive: (page: ChatMessagePage | null) => void): () => void;
