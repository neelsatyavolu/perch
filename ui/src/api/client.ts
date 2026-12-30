/** The app API from a page: JSON over fetch with the token, and events over one WebSocket. */

import type { AppEvent, AppInfo, ArtifactKind, ArtifactMeta, Chat, ChatMessage, ChatSettings, ChatSummary, QueuedMessage, RunSnapshot, TabInfo, WindowState } from "./types";

export type ChatPayload = { chat: Chat | null; run: RunSnapshot | null; artifacts: ArtifactMeta[] };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type Client = ReturnType<typeof createClient>;

type Deps = { fetch?: typeof fetch; WebSocket?: typeof WebSocket; retryMs?: number };

export function createClient(api: string, token: string, deps: Deps = {}) {
  const doFetch = deps.fetch ?? fetch.bind(globalThis);
  async function request(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await doFetch(`${api}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => {
      // Nothing is listening: Perch's agent is starting, or restarting after a crash.
      throw new ApiError("Perch is still starting. Try again in a moment", 0);
    });
    if (!res.ok) {
      const message = await res
        .json()
        .then((j: { error?: string }) => j.error)
        .catch(() => undefined);
      throw new ApiError(message ?? `Perch did not answer (${res.status}). Try again in a moment`, res.status);
    }
    return res;
  }
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await request(method, path, body);
    return (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as T) : ((await res.text()) as T);
  }

  return {
    info: () => call<AppInfo>("GET", "/api/info"),
    /** Sets the model and effort every new chat starts with; perchd keeps them across restarts. */
    setDefaults: (patch: Partial<Pick<ChatSettings, "model" | "effort">>) => call<ChatSettings>("PATCH", "/api/defaults", patch),
    chats: () => call<ChatSummary[]>("GET", "/api/chats"),
    createChat: (init: { title?: string; settings?: Partial<ChatSettings> } = {}) => call<Chat>("POST", "/api/chats", init),
    chat: (id: string) => call<ChatPayload>("GET", `/api/chats/${encodeURIComponent(id)}`),
    patchChat: (id: string, patch: { title?: string; draft?: string; scrollTop?: number; settings?: Partial<ChatSettings>; pinned?: boolean; read?: true }) => call<Chat>("PATCH", `/api/chats/${encodeURIComponent(id)}`, patch),
    deleteChat: (id: string) => call<{ removed: string }>("DELETE", `/api/chats/${encodeURIComponent(id)}`),
    /** `files` are attachment ids from the browser's file panel; `mentions` are tab ids picked with @. */
    /** `when`, while a task runs: "queue" sends it once the task ends, "steer" stops the task and sends it now. */
    send: (id: string, text: string, context?: TabInfo, extras: { files?: string[]; mentions?: string[]; when?: "queue" | "steer"; noPage?: true } = {}) =>
      call<{ runId: string; message: ChatMessage } | { queued: QueuedMessage }>("POST", `/api/chats/${encodeURIComponent(id)}/messages`, {
        text,
        ...(context ? { context } : {}),
        ...(extras.files?.length ? { files: extras.files } : {}),
        ...(extras.mentions?.length ? { mentions: extras.mentions } : {}),
        ...(extras.when ? { when: extras.when } : {}),
        ...(extras.noPage ? { noPage: true } : {}),
      }),
    unqueue: (id: string, queuedId: string) => call<{ removed: boolean }>("DELETE", `/api/chats/${encodeURIComponent(id)}/queue/${encodeURIComponent(queuedId)}`),
    sendQueuedNow: (id: string, queuedId: string) => call<{ runId: string; message: ChatMessage }>("POST", `/api/chats/${encodeURIComponent(id)}/queue/${encodeURIComponent(queuedId)}/steer`, {}),
    /** Attaches a file pasted or dropped into the chat; its bytes go as base64. */
    pasteFile: (name: string, data: string) => call<{ file: { id: string; name: string; size: number } }>("POST", "/api/files/paste", { name, data }).then((r) => r.file),
    /** An attached image as a data: URL for its thumbnail, or null when it has none. */
    filePreview: (id: string) =>
      request("GET", `/api/files/${encodeURIComponent(id)}/preview`)
        .then((r) => r.blob())
        .then((b) => new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(b);
        }))
        .catch(() => null),
    /** Every open tab the browser reported, for @. */
    tabs: () => call<TabInfo[]>("GET", "/api/tabs"),
    /** Stops the task; `unsent` is the text of messages that were waiting behind it. */
    cancel: (id: string) => call<{ stopped: boolean; unsent?: string[] }>("POST", `/api/chats/${encodeURIComponent(id)}/cancel`, {}),
    branch: (id: string, messageId: string) => call<Chat>("POST", `/api/chats/${encodeURIComponent(id)}/branch`, { messageId }),
    exportChat: (id: string) => call<string>("GET", `/api/chats/${encodeURIComponent(id)}/export`),
    artifact: (id: string, version?: number) => call<{ meta: ArtifactMeta; content: string | null }>("GET", `/api/artifacts/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`),
    /** A version's bytes, for saving to disk. */
    artifactFile: (id: string, version?: number) => request("GET", `/api/artifacts/${encodeURIComponent(id)}/file${version ? `?version=${version}` : ""}`).then((r) => r.blob()),
    renameArtifact: (id: string, title: string) => call<ArtifactMeta>("PATCH", `/api/artifacts/${encodeURIComponent(id)}`, { title }),
    deleteArtifact: (id: string) => call<{ removed: string }>("DELETE", `/api/artifacts/${encodeURIComponent(id)}`),
    /** Writes the newest version to Downloads (once) and returns its path; `reveal` also shows it in Finder. */
    downloadArtifact: (id: string, reveal = false) => call<{ path: string }>("POST", `/api/artifacts/${encodeURIComponent(id)}/save`, { reveal }),
    saveArtifact: (chatId: string, a: { title: string; kind: ArtifactKind; content: string; language?: string; mime?: string }) => call<ArtifactMeta>("POST", `/api/chats/${encodeURIComponent(chatId)}/artifacts`, a),
    /**
     * `login`: what the person typed into a sign-in card that asked for one; it fills the page, never the chat.
     * `always`: also stop asking on the card's site (`alwaysSite`). `text`: an editable card's text as they changed it.
     */
    decide: (approvalId: string, approved: boolean, login?: { username: string; password: string }, always?: true, text?: string) =>
      call<{ ok: true }>("POST", `/api/approvals/${encodeURIComponent(approvalId)}`, { approved, ...(login ? { login } : {}), ...(always ? { always } : {}), ...(text !== undefined ? { text } : {}) }),
    /** Brings the tab the chat's agent works in to the front; `shown` is false when it has none of its own. */
    watch: (id: string) => call<{ shown: boolean }>("POST", `/api/chats/${encodeURIComponent(id)}/watch`, {}),
    windowState: (windowId: string) => call<WindowState>("GET", `/api/windows/${encodeURIComponent(windowId)}`),
    tabChat: (tabId: string) => call<ChatPayload>("GET", `/api/tabs/${encodeURIComponent(tabId)}/chat`),
    openSideChat: (tabId: string, windowId: string, chatId?: string, settings?: Partial<ChatSettings>) =>
      call<Chat>("POST", `/api/tabs/${encodeURIComponent(tabId)}/chat`, chatId ? { windowId, chatId } : { windowId, ...(settings && Object.keys(settings).length ? { settings } : {}) }),

    /** Calls onEvent for every app event; reconnects after a drop. Returns a function that closes it. */
    connect(onEvent: (event: AppEvent) => void, onStatus?: (connected: boolean) => void): () => void {
      const Socket = deps.WebSocket ?? WebSocket;
      let socket: WebSocket | null = null;
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const open = () => {
        socket = new Socket(`${api.replace(/^http/, "ws")}/ws`, ["perch-app", `token.${token}`]);
        socket.onopen = () => onStatus?.(true);
        socket.onmessage = (m) => {
          if (typeof m.data !== "string" || m.data === "pong") return;
          let event: AppEvent;
          try {
            event = JSON.parse(m.data) as AppEvent;
          } catch {
            // A malformed frame is dropped; the next full load corrects the view.
            return;
          }
          onEvent(event);
        };
        socket.onclose = () => {
          onStatus?.(false);
          if (!closed) timer = setTimeout(open, deps.retryMs ?? 1000);
        };
      };
      open();
      return () => {
        closed = true;
        clearTimeout(timer);
        socket?.close();
      };
    },
  };
}
