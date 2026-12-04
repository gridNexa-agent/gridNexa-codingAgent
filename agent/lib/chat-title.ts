const MAX_TITLE_LENGTH = 72;

/**
 * A message part (`type`, from `onMessage`) or an event part (`kind`, from `delivery.consumed`).
 * Only text parts carry `text`; file parts contribute nothing to a title.
 */
type TextLike =
  | { readonly type: string; readonly text?: string }
  | { readonly kind: string; readonly text?: string };

/**
 * Sidebar title for a conversation: the first non-empty line of what the user sent, bounded so a
 * pasted document does not become a title. Shared by the eve channel (run title) and the hook
 * that writes the chat history row, so both show the same text.
 */
export function chatTitleFrom(content: string | readonly TextLike[]): string {
  const text =
    typeof content === "string"
      ? content
      : content.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
  const line =
    text
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0) ?? "";
  return line.length > MAX_TITLE_LENGTH ? `${line.slice(0, MAX_TITLE_LENGTH - 1)}…` : line;
}
