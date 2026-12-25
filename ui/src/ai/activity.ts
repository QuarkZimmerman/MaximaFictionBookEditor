/**
 * The conversation and the activity list of the assistant as the request loop writes them
 * (feature 005 T046; feature 028 Clarify Q3: separate in-memory workspace vs Batch Conversion
 * threads). In memory only: nothing here is serialised anywhere.
 */

import {
  actions,
  emptyConversation,
  type AiPanelContext,
  type AppStore,
  type AssistantActivityEntry,
  type AssistantConversation,
  type AssistantMessage,
} from '@/model/store';

/** The activity kinds of ai-catalogue §6.16 (data-model §5.2). */
export type ActivityKind =
  | 'request.start'
  | 'validate.baseline'
  | 'exchange.sent'
  | 'exchange.answered'
  | 'limit.wait'
  | 'history.trimmed'
  | 'split'
  | 'tool.call'
  | 'tool.result'
  | 'tool.error'
  | 'change.try'
  | 'validate'
  | 'change.accepted'
  | 'change.rejected'
  | 'script.dialog'
  | 'script.proposed'
  | 'request.done'
  | 'request.answered'
  | 'request.askedBack'
  | 'request.cancelled'
  | 'request.failed'
  | 'request.rejected';

let messageCounter = 0;
let requestCounter = 0;

/** The next request id of this page session (`r<N>`, data-model §4.1). */
export function nextRequestId(): string {
  requestCounter += 1;
  return `r${requestCounter}`;
}

function readThread(store: AppStore, thread: AiPanelContext): AssistantConversation {
  const ai = store.getState().ai;
  return thread === 'batch' ? ai.batchConversation : ai.conversation;
}

function writeThread(
  store: AppStore,
  thread: AiPanelContext,
  next: AssistantConversation,
): void {
  actions.updateAi(
    store,
    thread === 'batch' ? { batchConversation: next } : { conversation: next },
  );
}

/**
 * Makes sure the workspace conversation belongs to `docId`: a conversation of another document is
 * dropped first (FR-045); an empty one adopts the id. Batch thread is document-independent.
 */
export function conversationFor(
  store: AppStore,
  docId: string,
  thread: AiPanelContext = 'workspace',
): void {
  if (thread === 'batch') return;
  const conversation = readThread(store, thread);
  if (conversation.docId === docId) return;
  writeThread(store, thread, { ...emptyConversation(), docId });
}

/** Appends one message to the specified conversation thread and returns it. */
export function appendMessage(
  store: AppStore,
  message: Omit<AssistantMessage, 'id' | 'at'> & { at?: number },
  thread: AiPanelContext = 'workspace',
): AssistantMessage {
  messageCounter += 1;
  const full: AssistantMessage = { id: `m${messageCounter}`, at: Date.now(), ...message };
  const conversation = readThread(store, thread);
  writeThread(store, thread, { ...conversation, messages: [...conversation.messages, full] });
  return full;
}

/** Appends one activity entry (`at` = now) to the specified thread and returns it. */
export function appendActivity(
  store: AppStore,
  entry: {
    requestId: string;
    elapsedMs: number;
    kind: ActivityKind;
    payload?: Record<string, unknown>;
  },
  thread: AiPanelContext = 'workspace',
): AssistantActivityEntry {
  const full: AssistantActivityEntry = {
    at: Date.now(),
    requestId: entry.requestId,
    elapsedMs: entry.elapsedMs,
    kind: entry.kind,
    payload: entry.payload ?? {},
  };
  const conversation = readThread(store, thread);
  writeThread(store, thread, { ...conversation, activity: [...conversation.activity, full] });
  return full;
}

/**
 * Completes the payload of an entry written earlier in the specified thread.
 */
export function updateActivity(
  store: AppStore,
  entry: AssistantActivityEntry,
  payload: Record<string, unknown>,
  thread: AiPanelContext = 'workspace',
): void {
  const conversation = readThread(store, thread);
  const at = conversation.activity.indexOf(entry);
  if (at < 0) return;
  const next = [...conversation.activity];
  next[at] = { ...entry, payload: { ...entry.payload, ...payload } };
  writeThread(store, thread, { ...conversation, activity: next });
}

/** Empties one conversation thread (or the active panel thread when omitted). */
export function clearConversation(store: AppStore, thread?: AiPanelContext): void {
  const resolved = thread ?? store.getState().ai.panelContext;
  writeThread(store, resolved, emptyConversation());
}
