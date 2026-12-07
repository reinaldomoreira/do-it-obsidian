import { requestUrl } from 'obsidian';
import { OfflineError } from './api';
import type { HttpPort } from './http';

// requestUrl, not fetch: it is not bound by the renderer's CORS rules (mobile included).
export const obsidianHttp: HttpPort = async (req) => {
  try {
    const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
    return { status: res.status, text: res.text };
  } catch {
    throw new OfflineError('the network is unreachable');
  }
};
