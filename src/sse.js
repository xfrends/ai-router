/** Yields the parsed JSON payload of each server-sent event. */
export async function* readEvents(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];

  const flush = () => {
    const text = data.join('\n');
    data = [];
    return text === '' || text === '[DONE]' ? null : JSON.parse(text);
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line === '') {
        const event = flush();
        if (event) yield event;
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  const event = flush();
  if (event) yield event;
}
