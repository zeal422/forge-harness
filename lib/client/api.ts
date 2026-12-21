export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    let code: string | undefined;
    try {
      const body = (await response.json()) as { error?: string; code?: string };
      if (body.error) message = body.error;
      if (typeof body.code === 'string') code = body.code;
    } catch {
      // Keep the status message.
    }
    const failure = new Error(message) as Error & { status: number; code?: string };
    failure.status = response.status;
    if (code !== undefined) failure.code = code;
    throw failure;
  }
  return (await response.json()) as T;
}

export async function apiFetchText(path: string): Promise<string> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
  return response.text();
}
