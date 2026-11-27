import { io, type Socket } from "socket.io-client";
import type {
  ChatMessage,
  ClientToServerEvents,
  PresenceEntry,
  ServerToClientEvents,
} from "../shared/events.ts";
import { LIMITS } from "../shared/events.ts";

type ChatSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface RoomSummary {
  id: string;
  name: string;
  lastActivity: number;
  online: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  status: $<HTMLSpanElement>("conn-status"),
  changeName: $<HTMLButtonElement>("change-name"),
  meName: $<HTMLSpanElement>("me-name"),
  themeToggle: $<HTMLButtonElement>("theme-toggle"),
  nameView: $<HTMLElement>("name-view"),
  nameForm: $<HTMLFormElement>("name-form"),
  nameInput: $<HTMLInputElement>("name-input"),
  nameError: $<HTMLParagraphElement>("name-error"),
  nameCancel: $<HTMLButtonElement>("name-cancel"),
  chatView: $<HTMLDivElement>("chat-view"),
  roomList: $<HTMLUListElement>("room-list"),
  roomForm: $<HTMLFormElement>("room-form"),
  roomInput: $<HTMLInputElement>("room-input"),
  roomError: $<HTMLParagraphElement>("room-error"),
  roomTitle: $<HTMLHeadingElement>("room-title"),
  roomMeta: $<HTMLParagraphElement>("room-meta"),
  messages: $<HTMLOListElement>("messages"),
  typing: $<HTMLParagraphElement>("typing"),
  composer: $<HTMLFormElement>("composer"),
  input: $<HTMLTextAreaElement>("composer-input"),
  charCount: $<HTMLSpanElement>("char-count"),
  send: $<HTMLButtonElement>("send-btn"),
  composerError: $<HTMLParagraphElement>("composer-error"),
  presenceList: $<HTMLUListElement>("presence-list"),
  presenceCount: $<HTMLSpanElement>("presence-count"),
};

const state = {
  userId: "",
  name: null as string | null,
  csrf: "",
  socket: null as ChatSocket | null,
  rooms: [] as RoomSummary[],
  roomId: null as string | null,
  messages: new Map<string, ChatMessage>(),
  typers: new Map<string, { name: string; timer: number }>(),
  typingSent: false,
  typingTimer: 0,
};

// ---- theme ---------------------------------------------------------------

function effectiveTheme(): "light" | "dark" {
  const forced = document.documentElement.getAttribute("data-theme");
  if (forced === "light" || forced === "dark") return forced;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function syncThemeButton() {
  const dark = effectiveTheme() === "dark";
  els.themeToggle.setAttribute("aria-pressed", String(dark));
  els.themeToggle.title = dark ? "Switch to light mode" : "Switch to dark mode";
}

els.themeToggle.addEventListener("click", () => {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("theme", next);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
  syncThemeButton();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncThemeButton);
syncThemeButton();

// ---- HTTP helpers ----------------------------------------------------------

async function api<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json", "X-CSRF-Token": state.csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

function setFieldError(input: HTMLInputElement | HTMLTextAreaElement, out: HTMLElement, msg: string) {
  out.textContent = msg;
  if (msg) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

// ---- connection status -----------------------------------------------------

function setStatus(s: "connecting" | "online" | "offline", text: string) {
  els.status.dataset.state = s;
  els.status.textContent = text;
}

// ---- name ------------------------------------------------------------------

function showNameForm(canCancel: boolean) {
  els.nameView.hidden = false;
  els.chatView.hidden = true;
  els.nameCancel.hidden = !canCancel;
  els.nameInput.value = state.name ?? "";
  setFieldError(els.nameInput, els.nameError, "");
  els.nameInput.focus();
}

function showChat() {
  els.nameView.hidden = true;
  els.chatView.hidden = false;
  els.changeName.hidden = false;
  els.meName.textContent = state.name ?? "";
}

els.nameForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = els.nameInput.value.trim();
  if (!name) return setFieldError(els.nameInput, els.nameError, "Name is required");
  try {
    const res = await api<{ name: string }>("POST", "/api/session", { name });
    const first = !state.name;
    state.name = res.name;
    showChat();
    if (first || !state.socket) connect();
    else state.socket.disconnect().connect(); // new handshake picks up the new name
  } catch (err) {
    setFieldError(els.nameInput, els.nameError, (err as Error).message);
  }
});

els.nameCancel.addEventListener("click", () => {
  showChat();
  els.input.focus();
});
els.changeName.addEventListener("click", () => showNameForm(true));

// ---- rooms -----------------------------------------------------------------

function renderRooms() {
  els.roomList.replaceChildren(
    ...state.rooms.map((r) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.roomId = r.id;
      if (r.id === state.roomId) btn.setAttribute("aria-current", "true");
      const name = document.createElement("span");
      name.className = "room-name";
      name.textContent = `# ${r.name}`;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = String(r.online);
      badge.setAttribute("aria-label", `${r.online} online`);
      btn.append(name, badge);
      btn.addEventListener("click", () => void joinRoom(r.id));
      li.append(btn);
      return li;
    }),
  );
}

async function loadRooms() {
  const res = await api<{ rooms: RoomSummary[] }>("GET", "/api/rooms");
  state.rooms = res.rooms;
  renderRooms();
}

els.roomForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = els.roomInput.value.trim();
  if (name.length < 2)
    return setFieldError(els.roomInput, els.roomError, "Room name must be at least 2 characters");
  try {
    const res = await api<{ room: RoomSummary }>("POST", "/api/rooms", { name });
    els.roomInput.value = "";
    setFieldError(els.roomInput, els.roomError, "");
    await loadRooms();
    await joinRoom(res.room.id);
  } catch (err) {
    setFieldError(els.roomInput, els.roomError, (err as Error).message);
  }
});

// ---- messages --------------------------------------------------------------

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

function messageEl(m: ChatMessage): HTMLLIElement {
  const li = document.createElement("li");
  li.className = m.userId === state.userId ? "msg mine" : "msg";
  li.dataset.id = m.id;
  const meta = document.createElement("div");
  meta.className = "msg-meta";
  const author = document.createElement("span");
  author.className = "msg-author";
  author.textContent = m.name; // text only: never parsed as HTML
  const time = document.createElement("time");
  time.dateTime = new Date(m.ts).toISOString();
  time.textContent = timeFmt.format(m.ts);
  meta.append(author, time);
  const text = document.createElement("p");
  text.className = "msg-text";
  text.textContent = m.text; // text only: never parsed as HTML
  li.append(meta, text);
  return li;
}

function nearBottom() {
  const el = els.messages;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

function renderMessages() {
  const sorted = [...state.messages.values()].sort((a, b) => a.ts - b.ts).slice(-LIMITS.historySize * 2);
  if (sorted.length === 0) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No messages yet. Say hello!";
    els.messages.replaceChildren(li);
  } else {
    els.messages.replaceChildren(...sorted.map(messageEl));
  }
  els.messages.scrollTop = els.messages.scrollHeight;
}

function addMessage(m: ChatMessage) {
  if (m.roomId !== state.roomId || state.messages.has(m.id)) return;
  const stick = nearBottom() || m.userId === state.userId;
  state.messages.set(m.id, m);
  els.messages.querySelector(".empty")?.remove();
  els.messages.append(messageEl(m));
  if (stick) els.messages.scrollTop = els.messages.scrollHeight;
  clearTyper(m.userId);
}

// ---- presence and typing ---------------------------------------------------

function renderPresence(users: PresenceEntry[]) {
  els.presenceCount.textContent = String(users.length);
  els.presenceList.replaceChildren(
    ...users.map((u) => {
      const li = document.createElement("li");
      li.textContent = u.userId === state.userId ? `${u.name} (you)` : u.name;
      if (u.userId === state.userId) li.className = "me";
      return li;
    }),
  );
  const room = state.rooms.find((r) => r.id === state.roomId);
  if (room && room.online !== users.length) {
    room.online = users.length;
    renderRooms();
  }
}

function renderTyping() {
  const names = [...state.typers.values()].map((t) => t.name);
  els.typing.textContent =
    names.length === 0
      ? ""
      : names.length === 1
        ? `${names[0]} is typing…`
        : names.length === 2
          ? `${names[0]} and ${names[1]} are typing…`
          : "Several people are typing…";
}

function clearTyper(userId: string) {
  const t = state.typers.get(userId);
  if (!t) return;
  clearTimeout(t.timer);
  state.typers.delete(userId);
  renderTyping();
}

function stopTyping() {
  clearTimeout(state.typingTimer);
  if (state.typingSent && state.roomId) state.socket?.emit("typing", { roomId: state.roomId, typing: false });
  state.typingSent = false;
}

// ---- joining ---------------------------------------------------------------

function setComposerEnabled(on: boolean) {
  els.input.disabled = !on;
  els.send.disabled = !on;
}

async function joinRoom(roomId: string, opts: { merge?: boolean } = {}) {
  const socket = state.socket;
  if (!socket) return;
  if (state.roomId && state.roomId !== roomId) stopTyping();
  try {
    const res = await socket.timeout(8000).emitWithAck("room:join", { roomId });
    if (!res.ok) {
      els.roomMeta.textContent = res.error;
      return;
    }
    const switched = state.roomId !== roomId;
    state.roomId = roomId;
    if (switched || !opts.merge) state.messages.clear();
    for (const m of res.messages) state.messages.set(m.id, m);
    for (const id of [...state.typers.keys()]) clearTyper(id);
    els.roomTitle.textContent = `# ${res.room.name}`;
    els.roomMeta.textContent = `Last ${LIMITS.historySize} messages are kept. Rooms expire after 7 days without activity.`;
    document.title = `#${res.room.name} · ${document.title.split(" · ").pop()}`;
    history.replaceState(null, "", `#room=${encodeURIComponent(roomId)}`);
    renderMessages();
    renderPresence(res.users);
    renderRooms();
    setComposerEnabled(true);
    setFieldError(els.input, els.composerError, "");
    if (switched) els.input.focus();
  } catch {
    els.roomMeta.textContent = "Could not join the room. Retrying when the connection is back.";
  }
}

function initialRoom(): string | null {
  const m = /room=([a-z0-9-]+)/.exec(location.hash);
  const wanted = m?.[1];
  if (wanted && state.rooms.some((r) => r.id === wanted)) return wanted;
  return state.rooms.find((r) => r.id === "general")?.id ?? state.rooms[0]?.id ?? null;
}

// ---- sending ---------------------------------------------------------------

function updateCount() {
  const n = els.input.value.length;
  els.charCount.textContent = String(n);
}

els.input.addEventListener("input", () => {
  updateCount();
  if (!state.roomId || !state.socket?.connected) return;
  if (!state.typingSent && els.input.value.trim()) {
    state.typingSent = true;
    state.socket.emit("typing", { roomId: state.roomId, typing: true });
  }
  clearTimeout(state.typingTimer);
  state.typingTimer = window.setTimeout(stopTyping, 2500);
  if (!els.input.value.trim()) stopTyping();
});

els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

let retryTimer = 0;
els.composer.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = els.input.value.trim();
  const socket = state.socket;
  if (!text || !state.roomId || !socket) return;
  if (text.length > LIMITS.messageLength) {
    return setFieldError(
      els.input,
      els.composerError,
      `Message must be at most ${LIMITS.messageLength} characters`,
    );
  }
  if (!socket.connected) return setFieldError(els.input, els.composerError, "You are offline. Reconnecting…");
  try {
    const res = await socket.timeout(8000).emitWithAck("message:send", { roomId: state.roomId, text });
    if (!res.ok) {
      if (res.error === "rate_limited") {
        const s = Math.ceil((res.retryAfterMs ?? 1000) / 1000);
        setFieldError(
          els.input,
          els.composerError,
          `Slow down: you can send ${LIMITS.messagesPerWindow} messages every 10 seconds. Try again in ${s} s.`,
        );
        clearTimeout(retryTimer);
        retryTimer = window.setTimeout(() => setFieldError(els.input, els.composerError, ""), s * 1000);
      } else {
        setFieldError(els.input, els.composerError, res.error);
      }
      return;
    }
    els.input.value = "";
    updateCount();
    stopTyping();
    setFieldError(els.input, els.composerError, "");
    addMessage(res.message);
  } catch {
    setFieldError(
      els.input,
      els.composerError,
      "The message was not confirmed. Check your connection and try again.",
    );
  }
});

// ---- socket ----------------------------------------------------------------

function connect() {
  if (state.socket) return;
  setStatus("connecting", "Connecting…");
  const socket: ChatSocket = io({ transports: ["websocket", "polling"], withCredentials: true });
  state.socket = socket;

  socket.on("connect", async () => {
    setStatus("online", "Online");
    try {
      await loadRooms();
    } catch {
      /* the list refreshes on the next rooms:changed */
    }
    const target = state.roomId ?? initialRoom();
    if (target) await joinRoom(target, { merge: true }); // after a reconnect: re-join and merge missed messages
  });

  socket.on("disconnect", (reason) => {
    setComposerEnabled(false);
    for (const id of [...state.typers.keys()]) clearTyper(id);
    if (reason === "io client disconnect") return setStatus("connecting", "Reconnecting…");
    setStatus("offline", "Offline · reconnecting…");
  });

  socket.on("connect_error", async (err) => {
    setStatus("offline", "Offline · retrying…");
    if (err.message === "name_required") {
      socket.disconnect();
      state.socket = null;
      state.name = null;
      showNameForm(false);
    } else if (err.message === "unauthorized") {
      await refreshSession().catch(() => undefined); // the cookie is re-issued, the next attempt succeeds
    }
  });

  socket.io.on("reconnect_attempt", (n) => setStatus("connecting", `Reconnecting (attempt ${n})…`));

  socket.on("message", addMessage);
  socket.on("presence", (p) => {
    if (p.roomId === state.roomId) renderPresence(p.users);
  });
  socket.on("typing", (t) => {
    if (t.roomId !== state.roomId || t.userId === state.userId) return;
    clearTyper(t.userId);
    if (t.typing) {
      const timer = window.setTimeout(() => clearTyper(t.userId), 4000);
      state.typers.set(t.userId, { name: t.name, timer });
    }
    renderTyping();
  });
  socket.on("rooms:changed", () => void loadRooms().catch(() => undefined));
}

async function refreshSession() {
  const s = await api<{ userId: string; name: string | null; csrfToken: string }>("GET", "/api/session");
  state.userId = s.userId;
  state.name = s.name;
  state.csrf = s.csrfToken;
  return s;
}

async function main() {
  try {
    const s = await refreshSession();
    if (s.name) {
      showChat();
      connect();
    } else {
      setStatus("offline", "Not connected");
      showNameForm(false);
    }
  } catch {
    setStatus("offline", "Server unavailable");
    window.setTimeout(main, 3000);
  }
}

// Online counts of the other rooms: refresh every 30 s while the tab is visible.
window.setInterval(() => {
  if (document.visibilityState === "visible" && state.socket?.connected)
    void loadRooms().catch(() => undefined);
}, 30_000);

void main();
