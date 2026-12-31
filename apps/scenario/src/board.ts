import type {
  ApiErrorBody,
  DataResponse,
  MessageInfo,
  MutationResponse,
} from '@directorate/shared';

/** What the scenario does as the Board, through the daemon's API like any other client. */
export class Board {
  readonly #url: string;
  readonly #token: string;
  readonly #company: string;

  constructor(url: string, token: string, company: string) {
    this.#url = url;
    this.#token = token;
    this.#company = company;
  }

  /** A path under the company: `/goals` becomes `/companies/<slug>/goals`. */
  path(path: string): string {
    return `/companies/${this.#company}${path}`;
  }

  async get<T>(path: string): Promise<T> {
    return (await this.#request<DataResponse<T>>('GET', path)).data;
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return (await this.#request<MutationResponse<T>>('POST', path, body)).data;
  }

  /** Posts to a channel, `@handle` or `#department`, as the Board. */
  message(to: string, body: string): Promise<MessageInfo> {
    return this.post<MessageInfo>(this.path('/messages'), { to, body });
  }

  /** The channel's latest messages, oldest first. */
  messages(channel: string): Promise<MessageInfo[]> {
    return this.get<MessageInfo[]>(
      this.path(`/channels/${encodeURIComponent(channel)}/messages?limit=500`),
    );
  }

  async #request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${this.#url}/v1${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    if (!response.ok) {
      const message = (json as Partial<ApiErrorBody> | undefined)?.error?.message;
      throw new Error(`${method} ${path} failed (${response.status}): ${message ?? text}`);
    }
    return json as T;
  }
}
