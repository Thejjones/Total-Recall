// Incremental Claude Code transcript (JSONL) extractor. Reads only the byte
// delta since the last processed offset, bounded by capBytes, and tolerates a
// truncated final line (the offset only ever advances to a complete newline).
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';

const MAX_LIST = 50;
const MAX_FIELD = 10_000;

export function extractDelta(path, fromOffset = 0, capBytes = 5 * 1024 * 1024) {
  const result = {
    newOffset: fromOffset,
    toolCounts: {},
    filesRead: [],
    filesModified: [],
    commands: [],
    errors: [],
    assistantTail: '',
  };
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    if (size <= fromOffset) return result;
    const len = Math.min(size - fromOffset, capBytes);
    const buf = Buffer.alloc(len);
    const read = readSync(fd, buf, 0, len, fromOffset);
    const text = buf.toString('utf8', 0, read);
    const lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return result; // no complete line yet
    result.newOffset = fromOffset + Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
    const filesRead = new Set();
    const filesModified = new Set();
    const commands = [];
    const errors = [];
    for (const line of text.slice(0, lastNl).split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const content = entry && entry.message && Array.isArray(entry.message.content)
        ? entry.message.content : null;
      if (!content) continue;
      if (entry.type === 'assistant') {
        for (const block of content) {
          if (block.type === 'text' && block.text && block.text.trim()) {
            result.assistantTail = String(block.text).slice(0, MAX_FIELD);
          } else if (block.type === 'tool_use') {
            const name = String(block.name || 'unknown');
            result.toolCounts[name] = (result.toolCounts[name] || 0) + 1;
            const input = block.input || {};
            if (name === 'Read' && input.file_path) filesRead.add(String(input.file_path));
            if ((name === 'Edit' || name === 'Write' || name === 'NotebookEdit') && input.file_path) {
              filesModified.add(String(input.file_path));
            }
            if ((name === 'Bash' || name === 'PowerShell') && input.command) {
              if (commands.length < MAX_LIST) commands.push(String(input.command).slice(0, 300));
            }
          }
        }
      } else if (entry.type === 'user') {
        for (const block of content) {
          if (block.type === 'tool_result' && block.is_error) {
            const msg = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => c.text || '').join(' ')
                : '';
            if (msg.trim() && errors.length < MAX_LIST) errors.push(msg.trim().slice(0, 200));
          }
        }
      }
    }
    result.filesRead = [...filesRead].slice(0, MAX_LIST);
    result.filesModified = [...filesModified].slice(0, MAX_LIST);
    result.commands = commands;
    result.errors = errors;
    return result;
  } catch {
    return result; // missing/unreadable transcript => empty extraction, offset unchanged
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* noop */ } }
  }
}
