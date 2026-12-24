/**
 * HTTP Client Infrastructure
 *
 * Fetch wrapper with timeout, TLS bypass, response size enforcement,
 * and WP REST API pagination. Transport-level utilities with no domain knowledge.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent as UndiciAgent } from 'undici';
import { Config, getAbilitiesApiUrl, getAuthHeaders } from './config.js';
import { safeWpErrorCode } from './credential-diagnostics.js';
import { createHttpError } from './errors.js';
import { isSchemaObject, sanitizeError } from './security.js';
import type { Logger } from './logging.js';

/** Maximum size for error response bodies (64KB) — prevents transient memory spikes */
export const MAX_ERROR_BODY_BYTES = 65536;

/** Maximum URL length for GET/DELETE requests — most HTTP servers reject URLs > 8KB */
export const MAX_URL_LENGTH = 8000;

/** Maximum number of pages to fetch during pagination — prevents unbounded requests */
export const MAX_PAGES = 50;

const PER_PAGE = 100;

export const CLIENT_HEADER = 'X-MainWP-MCP-Client';
export const MAX_CLIENT_LABEL_LENGTH = 64;

export const abilityApprovals = new AsyncLocalStorage<{
  url: string;
  delivery: 'dialog' | 'card' | 'dialog, card';
  prompt?: unknown;
  token?: string;
  responseTime?: { receivedAt: number; dashboardDate: number };
}>();

let clientLabel: string | undefined;

/**
 * Record the connecting MCP client's self-reported name and version for the
 * client header. The client can claim any name, so the Dashboard shows it in
 * its activity log only and must never base a permission decision on it.
 * Pass undefined to stop sending the header.
 */
export function setClientInfo(info: { name: string; version: string } | undefined): void {
  if (!info) {
    clientLabel = undefined;
    return;
  }
  // Printable ASCII only: header values cannot carry control characters, and
  // anything else would reach the Dashboard log as mojibake.
  const label = `${info.name} ${info.version}`
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, MAX_CLIENT_LABEL_LENGTH)
    .trim();
  clientLabel = label || undefined;
}

export interface PaginationMetadata {
  truncated: boolean;
  pagesFetched: number;
  pageLimit: number;
}

export interface PaginatedResult<T> extends PaginationMetadata {
  items: T[];
}

interface ResponseDeadline {
  timeoutId?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  effectiveTimeout: number;
  url: string;
  externalSignal?: AbortSignal;
  externalAbortHandler?: () => void;
  abilityRun: boolean;
}

const responseDeadlines = new WeakMap<Response, ResponseDeadline>();

function clearResponseDeadline(deadline: ResponseDeadline): void {
  if (deadline.timeoutId) {
    clearTimeout(deadline.timeoutId);
  }
  if (deadline.externalSignal && deadline.externalAbortHandler) {
    deadline.externalSignal.removeEventListener('abort', deadline.externalAbortHandler);
  }
}

/** This server stopped waiting. The Dashboard may still be handling the request. */
export class RequestTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
}

function createTimeoutError(deadline: Pick<ResponseDeadline, 'effectiveTimeout' | 'url'>): Error {
  // No query string in the message: GET and DELETE ability calls carry their
  // input there, including writeOnly values in percent-encoded form.
  return new RequestTimeoutError(
    `Request timeout after ${deadline.effectiveTimeout}ms: ${deadline.url.split('?')[0]}`
  );
}

// Node quotes the request URL in some transport errors (an unparseable URL,
// for one). Same reason as the timeout message: the query string carries GET
// and DELETE input.
function dropQueryFromError(error: unknown, url: string): void {
  if (error instanceof Error && url.includes('?') && error.message.includes(url)) {
    error.message = error.message.split(url).join(url.split('?')[0]);
  }
}

/**
 * Per-request undici dispatcher that skips TLS certificate verification.
 * Created lazily on first use — avoids process-global NODE_TLS_REJECT_UNAUTHORIZED.
 */
let unsafeDispatcher: UndiciAgent | null = null;

function getUnsafeDispatcher(): UndiciAgent {
  if (!unsafeDispatcher) {
    unsafeDispatcher = new UndiciAgent({
      connect: { rejectUnauthorized: false },
    });
  }
  return unsafeDispatcher;
}

/**
 * Create a fetch function that handles SSL verification, request timeout, and response size limits.
 * Wraps any caller-provided AbortSignal to enforce timeout while preserving external cancellation.
 *
 * @param config - Server configuration
 * @param perCallTimeout - Optional per-call timeout override (for retry budget enforcement)
 */
export function createFetch(config: Config, perCallTimeout?: number) {
  const effectiveTimeout = perCallTimeout ?? config.requestTimeout;

  return async (url: string, options: RequestInit = {}): Promise<Response> => {
    const requestUrl = url.split('?')[0];
    const approval = abilityApprovals.getStore();
    const controller = new AbortController();
    const deadline: ResponseDeadline = {
      timedOut: false,
      effectiveTimeout,
      url,
      abilityRun:
        requestUrl.startsWith(`${getAbilitiesApiUrl(config)}/abilities/`) &&
        requestUrl.endsWith('/run'),
    };
    deadline.timeoutId = setTimeout(() => {
      deadline.timedOut = true;
      controller.abort();
    }, effectiveTimeout);

    // Forward external signal abort to our controller (preserves caller cancellation)
    const externalSignal = options.signal;
    if (externalSignal) {
      deadline.externalSignal = externalSignal;
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        deadline.externalAbortHandler = () => controller.abort();
        externalSignal.addEventListener('abort', deadline.externalAbortHandler, { once: true });
      }
    }

    try {
      const fetchOptions: Record<string, unknown> = {
        ...options,
        signal: controller.signal,
        headers: {
          ...getAuthHeaders(config),
          ...(clientLabel ? { [CLIENT_HEADER]: clientLabel } : {}),
          ...(approval?.url === requestUrl ? { 'X-MainWP-MCP-Approvals': approval.delivery } : {}),
          ...options.headers,
        },
        // Do not auto-follow redirects. The remote Dashboard response is hostile
        // per the threat model, and a 3xx Location chosen by a compromised/MITM'd
        // Dashboard would make this host issue authenticated requests to
        // attacker-picked URLs (internal services, cloud metadata) and stream
        // their bodies back. The MainWP Abilities REST endpoints always return a
        // direct 2xx/4xx/5xx response, so a redirect is anomalous and fails closed
        // below. Placed after `...options` so no caller can opt back into following.
        redirect: 'manual',
      };

      // Per-request TLS bypass via undici dispatcher — avoids process-global
      // NODE_TLS_REJECT_UNAUTHORIZED which would disable TLS for all connections
      if (config.skipSslVerify) {
        fetchOptions.dispatcher = getUnsafeDispatcher();
      }

      let response: Response;
      try {
        response = await fetch(url, fetchOptions as RequestInit);
      } catch (error) {
        dropQueryFromError(error, url);
        throw error;
      }

      // Fail closed on redirects instead of following the Location header.
      // With `redirect: 'manual'`, fetch surfaces the 3xx response instead of
      // following it. Depending on the undici version this is either the real
      // 3xx status (type 'basic') or an opaque-redirect placeholder (status 0,
      // type 'opaqueredirect'); reject both. We never read the Location value —
      // it is attacker-controlled — so the target host is never contacted.
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        const redirectStatus = response.status || 302;
        // undici keeps the connection checked out until the body is consumed or
        // canceled, so a discarded response leaks it until GC. Fire-and-forget:
        // a rejected cancel() must not race the throw below.
        void response.body?.cancel().catch(() => {});
        throw createHttpError(
          redirectStatus,
          'redirect_not_allowed',
          // No URL in the message: it can carry remote-influenced path/query
          // data, and this string propagates to clients and logs.
          `Refusing to follow HTTP redirect (status ${redirectStatus}) from the MainWP Dashboard`
        );
      }

      // Check response size before parsing (if content-length is provided)
      const contentLength = response.headers.get('content-length');
      if (contentLength) {
        const size = parseInt(contentLength, 10);
        if (size > config.maxResponseSize) {
          // Same connection-leak reason as the redirect path above: nobody ever
          // reads this body, so cancel it before discarding the response.
          void response.body?.cancel().catch(() => {});
          throw new Error(
            `Response size ${size} bytes exceeds maximum allowed ${config.maxResponseSize} bytes`
          );
        }
      }

      responseDeadlines.set(response, deadline);
      if (approval?.url === requestUrl) {
        approval.responseTime = {
          receivedAt: performance.now(),
          dashboardDate: Date.parse(response.headers.get('date') ?? ''),
        };
      }
      return response;
    } catch (error) {
      clearResponseDeadline(deadline);
      if ((error as Error).name === 'AbortError' && deadline.timedOut) {
        throw createTimeoutError(deadline);
      }
      throw error;
    }
  };
}

/**
 * Read a response body with streaming size enforcement.
 * Prevents unbounded memory consumption from chunked responses without Content-Length.
 *
 * The fallback path (no ReadableStream) buffers the full body before checking size.
 * In production Node.js 18+, fetch responses always have a ReadableStream body,
 * so the fallback only executes in test mocks with minimal Response objects.
 *
 * @internal Exported for testing
 * @param response - The HTTP response to read
 * @param maxBytes - Maximum allowed body size in bytes
 * @returns The response body as a string
 */
export async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  const deadline = responseDeadlines.get(response);
  const finish = (body: string): string =>
    deadline?.abilityRun ? withoutApprovalPrompt(body, response.status, deadline.url) : body;
  try {
    const reader = response.body?.getReader();
    if (!reader) {
      // Fallback for test mocks without ReadableStream body
      let text: string;
      if (typeof response.text === 'function') {
        text = await response.text();
      } else {
        // Last resort: json() + stringify (handles minimal mock objects)
        text = JSON.stringify(await response.json());
      }
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error(`Response body exceeds ${maxBytes} bytes limit`);
      }
      return finish(text);
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        // Fire-and-forget: a rejected cancel() must not race the throw below
        void reader.cancel().catch(() => {});
        throw new Error(`Response body exceeds ${maxBytes} bytes limit`);
      }
      chunks.push(value);
    }

    return finish(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch (error) {
    if (deadline?.timedOut) {
      throw createTimeoutError(deadline);
    }
    if (deadline) {
      dropQueryFromError(error, deadline.url);
    }
    throw error;
  } finally {
    if (deadline) {
      clearResponseDeadline(deadline);
      responseDeadlines.delete(response);
    }
  }
}

function withoutApprovalPrompt(body: string, status: number, url: string): string {
  const approval = abilityApprovals.getStore();
  const exchange = approval?.url === url.split('?')[0] ? approval : undefined;
  if ((status < 400 || status >= 500) && !exchange?.token && !body.includes('approval_prompt')) {
    return body;
  }

  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return exchange?.token ? body.split(exchange.token).join('[redacted]') : body;
  }
  const data =
    isSchemaObject(value) && value.code === 'agent_approval_required' && isSchemaObject(value.data)
      ? value.data
      : undefined;
  const prompt = data?.approval_prompt;
  const token = isSchemaObject(prompt) && typeof prompt.token === 'string' ? prompt.token : '';
  if (exchange && status >= 400 && status < 500 && data) {
    exchange.prompt = prompt;
    exchange.token ??= token || undefined;
  }
  if (prompt === undefined && !exchange?.token) return body;
  if (data) delete data.approval_prompt;

  // Keep the prompt and any echoed token out of ability results and errors.
  const tokens = [token, exchange?.token].filter((value): value is string => !!value);
  try {
    return JSON.stringify(value, (key, child: unknown) => {
      if (tokens.some(value => key.includes(value))) return undefined;
      return typeof child === 'string'
        ? tokens.reduce((text, value) => text.split(value).join('[redacted]'), child)
        : child;
    });
  } catch {
    throw new Error('Invalid approval response from the Dashboard');
  }
}

/** The `code` of a WordPress REST error body, if it is a plain slug. */
function wpErrorCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return safeWpErrorCode((parsed as { code?: unknown }).code);
    }
  } catch {
    // Not JSON: fall back to the status code.
  }
  return undefined;
}

/**
 * Paginate through a WP REST API collection endpoint.
 * Fetches pages sequentially until X-WP-TotalPages is reached or MAX_PAGES cap hit.
 */
export async function paginateApi<T>(
  customFetch: (url: string, options?: RequestInit) => Promise<Response>,
  endpoint: string,
  label: string,
  maxResponseSize: number,
  logger?: Logger
): Promise<PaginatedResult<T>> {
  let page = 1;
  let capped = false;
  // The truncated flag must not read "complete" unless the headers say so: a
  // total advertised on an earlier page, a total that is not a plain digit
  // string, or a full page with no total at all means pages may remain even
  // where the loop stopped early.
  let advertisedPages = 0;
  let uncertainTotal = false;
  const allItems: T[] = [];

  while (true) {
    const response = await customFetch(`${endpoint}?per_page=${PER_PAGE}&page=${page}`);

    if (!response.ok) {
      const errorText = await readLimitedBody(response, MAX_ERROR_BODY_BYTES);
      throw createHttpError(
        response.status,
        // WordPress's error code tells a wrong username from a wrong password.
        wpErrorCode(errorText) ?? String(response.status),
        `Failed to fetch ${label}: ${response.status} ${response.statusText} - ${sanitizeError(errorText)}`
      );
    }

    const body = await readLimitedBody(response, maxResponseSize);
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed)) {
      throw new Error(
        `Expected JSON array from ${label} endpoint (page ${page}), got ${typeof parsed}`
      );
    }
    const batch = parsed as T[];
    allItems.push(...batch);

    const totalHeader = response.headers.get('X-WP-TotalPages');
    if (totalHeader === null) {
      // A missing total ends the loop on this page, so a full one may not be the last.
      if (batch.length >= PER_PAGE) uncertainTotal = true;
    } else if (/^\d+$/.test(totalHeader)) {
      // A shrink can land on the current page and stop the loop with nothing
      // left over, so the page count alone would read as complete.
      if (Number(totalHeader) < advertisedPages) uncertainTotal = true;
      advertisedPages = Math.max(advertisedPages, Number(totalHeader));
    } else {
      uncertainTotal = true;
    }
    const totalPages = parseInt(totalHeader || '1', 10);
    if (page >= totalPages) break;
    if (page >= MAX_PAGES) {
      capped = true;
      break;
    }
    page++;
  }

  if (capped) {
    logger?.warning(
      `Pagination capped at ${MAX_PAGES} pages (fetched ${allItems.length} ${label}) — some may be missing`
    );
  } else if (page > 1) {
    logger?.info(`Fetched ${allItems.length} ${label} across ${page} pages`);
  }

  return {
    items: allItems,
    truncated: capped || uncertainTotal || advertisedPages > page,
    pagesFetched: page,
    pageLimit: MAX_PAGES,
  };
}
