type MessageId = string | number;
type TimelineMessage = { readonly id: MessageId };
type Immutable<T> = T extends object ? { readonly [Key in keyof T]: Immutable<T[Key]> } : T;

export interface SessionBranch<T extends TimelineMessage> {
  readonly id: string;
  readonly label: string;
  readonly parent?: Readonly<{ branchId: string; messageId: MessageId }>;
  readonly messages: readonly Immutable<T>[];
}

/** Conversation messages are JSON-compatible records. Snapshot and freeze nested content. */
function snapshot<T>(value: T): Immutable<T> {
  if (!value || typeof value !== "object") return value as Immutable<T>;
  const copy = Array.isArray(value)
    ? value.map(snapshot)
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)]));
  return Object.freeze(copy) as Immutable<T>;
}

export function createSessionBranch<T extends TimelineMessage>(
  id: string,
  label: string,
  messages: readonly T[] = [],
): SessionBranch<T> {
  return Object.freeze({ id, label, messages: Object.freeze(messages.map(snapshot)) });
}

export function checkpointSession<T extends TimelineMessage>(
  branch: SessionBranch<T>,
  messageId: MessageId,
) {
  const index = branch.messages.findIndex(({ id }) => id === messageId);
  if (index < 0) throw new Error("Message is absent from the timeline.");
  return Object.freeze({
    parent: Object.freeze({ branchId: branch.id, messageId }),
    messages: Object.freeze(branch.messages.slice(0, index + 1)),
  });
}

export function forkSessionBranch<T extends TimelineMessage>(
  branch: SessionBranch<T>,
  messageId: MessageId,
  id: string,
  label: string,
): SessionBranch<T> {
  if (id === branch.id) throw new Error("A fork needs a distinct branch ID.");
  return Object.freeze({ id, label, ...checkpointSession(branch, messageId) });
}

export function appendBranchMessage<T extends TimelineMessage>(
  branch: SessionBranch<T>,
  message: T,
): SessionBranch<T> {
  if (branch.messages.some(({ id }) => id === message.id))
    throw new Error("Message already exists on this timeline.");
  return Object.freeze({
    ...branch,
    messages: Object.freeze([...branch.messages, snapshot(message)]),
  });
}
