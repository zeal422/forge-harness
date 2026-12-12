export async function consumeSse(
  response: Response,
  onEvent: (event: unknown) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!response.body) throw new Error('The response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  /**
   * Parses complete frames out of the buffer, consuming what it uses. CRLF
   * normalization runs on the accumulated buffer (not per chunk) so a
   * '\r\n' terminator split across chunk boundaries still closes its frame
   * exactly once; a lone trailing '\r' stays parked until its '\n' arrives.
   */
  const extractFrames = (): string[] => {
    buffer = buffer.replace(/\r\n/g, '\n');
    const events: string[] = [];
    let separator = buffer.indexOf('\n\n');
    while (separator >= 0) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      separator = buffer.indexOf('\n\n');
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (trimmed.startsWith('data:')) {
          dataLines.push(trimmed.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n');
      if (!payload || payload === '[DONE]') continue;
      events.push(payload);
    }
    return events;
  };

  const emitPayloads = (chunks: string[]): void => {
    for (const payload of chunks) {
      try {
        onEvent(JSON.parse(payload));
      } catch {
        // Ignore malformed events rather than breaking the stream.
      }
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      emitPayloads(extractFrames());
    }
    // Flush the decoder and close any final frame the server ended without a
    // blank line after, instead of dropping it on the floor.
    buffer += decoder.decode();
    emitPayloads(extractFrames());
    const remainder = buffer.replace(/\r\n/g, '\n').trim();
    if (remainder.startsWith('data:')) {
      const payload = remainder.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try {
          onEvent(JSON.parse(payload));
        } catch {
          // Ignore a malformed tail event.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
