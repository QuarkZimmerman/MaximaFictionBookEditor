import { Fragment, type ReactNode } from 'react';

/**
 * Renders plain Help prose with safe inline `` `code` `` and `**bold**` spans only (never HTML).
 */
export function renderSafeInlineText(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(<Fragment key={key++}>{text.slice(lastIndex, match.index)}</Fragment>);
    }
    if (match[1] !== undefined) {
      parts.push(
        <code key={key++} className="mfbe-help-code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      parts.push(<strong key={key++}>{match[2]}</strong>);
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(<Fragment key={key}>{text.slice(lastIndex)}</Fragment>);
  }
  return parts;
}
