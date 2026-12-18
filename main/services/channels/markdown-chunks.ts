/** Split code without the whitespace trimming used at prose boundaries. */
function fencedParts(open: string, body: string, close: string, limit: number): string[] {
  const capacity = limit - open.length - close.length;
  const parts: string[] = [];
  if (capacity < 0 || (capacity === 0 && body)) throw new Error('Message limit is too small for the code fence and language');
  while (body.length > capacity) {
    // A source newline can also introduce the closing fence. For a long
    // single line, reserve one extra character for a synthetic newline.
    let cut = body.lastIndexOf('\n', capacity - 1) + 1;
    if (!cut) {
      cut = capacity - 1;
      if (cut > 0 && /[\uD800-\uDBFF]/u.test(body[cut - 1]!) && /[\uDC00-\uDFFF]/u.test(body[cut]!)) cut--;
      // Keep an escape and its following character together in MarkdownV2.
      let slash = cut;
      while (slash > 0 && body[slash - 1] === '\\') slash--;
      if ((cut - slash) % 2) cut--;
    }
    if (cut <= 0) throw new Error('Message limit is too small for a character inside the code fence');
    parts.push(open + body.slice(0, cut) + (body[cut - 1] === '\n' ? '' : '\n') + close);
    body = body.slice(cut);
  }
  parts.push(open + body + close);
  return parts;
}

/** Match whole fence lines before chunking so a boundary cannot split a
 * delimiter or language tag. Shorter and differently marked fences are code. */
export function markdownChunks(text: string, limit: number, plain: (value: string) => string[]): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let start = 0;
  let fence: { marker: string; open: string; bodyStart: number } | undefined;
  function append(value: string, block = false): void {
    const last = chunks.at(-1);
    if (last && last.length + value.length <= limit && (!block || last.endsWith('\n'))) chunks[chunks.length - 1] = last + value;
    else if (value.trim()) chunks.push(value);
  }
  function prose(end: number): void {
    if (end > start) for (const part of plain(text.slice(start, end))) append(part);
  }
  for (const line of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)) {
    const marker = line[1]!, info = line[2]!;
    const end = line.index + line[0].length;
    if (!fence) {
      if (marker[0] === '`' && info.includes('`')) continue;
      const bodyStart = end + (text.startsWith('\r\n', end) ? 2 : 1);
      if (bodyStart > text.length) continue;
      prose(line.index);
      fence = { marker, open: text.slice(line.index, bodyStart), bodyStart };
    } else if (marker.startsWith(fence.marker) && !info.trim()) {
      for (const part of fencedParts(fence.open, text.slice(fence.bodyStart, line.index), line[0], limit)) append(part, true);
      start = end;
      fence = undefined;
    }
  }
  if (fence) {
    const rest = text.slice(fence.bodyStart);
    const body = rest.endsWith('\n') ? rest : rest + '\n';
    for (const part of fencedParts(fence.open, body, fence.marker, limit)) append(part, true);
  } else {
    if (!start) return plain(text);
    prose(text.length);
  }
  return chunks;
}
