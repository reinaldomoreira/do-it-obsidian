export interface HttpRequest { url: string; method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: string }
/** Never throws on an HTTP status; throws only on network failure. */
export interface HttpResponse { status: number; text: string }
export type HttpPort = (req: HttpRequest) => Promise<HttpResponse>;
