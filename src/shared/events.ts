// Socket.IO event contract shared by the server and the browser client.

export interface ChatMessage {
  id: string;
  roomId: string;
  userId: string;
  name: string;
  text: string;
  ts: number;
}

export interface PresenceEntry {
  userId: string;
  name: string;
}

export type Ack<T = object> = (
  res: ({ ok: true } & T) | { ok: false; error: string; retryAfterMs?: number },
) => void;

export interface ClientToServerEvents {
  "room:join": (
    payload: { roomId: string },
    ack: Ack<{ room: { id: string; name: string }; messages: ChatMessage[]; users: PresenceEntry[] }>,
  ) => void;
  "room:leave": (payload: { roomId: string }, ack?: Ack) => void;
  "message:send": (payload: { roomId: string; text: string }, ack: Ack<{ message: ChatMessage }>) => void;
  typing: (payload: { roomId: string; typing: boolean }) => void;
}

export interface ServerToClientEvents {
  message: (msg: ChatMessage) => void;
  presence: (payload: { roomId: string; users: PresenceEntry[] }) => void;
  typing: (payload: { roomId: string; userId: string; name: string; typing: boolean }) => void;
  "rooms:changed": () => void;
}

export const LIMITS = {
  messageLength: 2000,
  messagesPerWindow: 10,
  messageWindowMs: 10_000,
  historySize: 100,
} as const;
