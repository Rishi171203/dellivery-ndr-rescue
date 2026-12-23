const configuredApiBase = import.meta.env.VITE_API_BASE_URL?.trim();
const apiBase = configuredApiBase?.replace(/\/+$/, "") ?? "";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  operatorToken?: string
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (operatorToken) headers.set("Authorization", `Bearer ${operatorToken}`);
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      message = `Request failed (${response.status})`;
    }
    const retryAfter = response.headers.get("Retry-After");
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    const delay = Number.isFinite(seconds) ? seconds * 1000 :
      retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
    throw new ApiError(message, response.status, Number.isFinite(delay) ? Math.max(0, delay) : undefined);
  }
  return (await response.json()) as T;
}

export function queryString(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && String(value).trim() !== "") {
      params.set(key, String(value));
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}
