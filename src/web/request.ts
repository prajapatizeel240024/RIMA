export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function request<Data>(path: string, options: { method?: string; body?: unknown } = {}): Promise<Data> {
  const response = await fetch(`/app${path}`, {
    method: options.method,
    headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await response.json();
  if (!response.ok) throw new RequestError(response.status, data.error.message);
  return data;
}
