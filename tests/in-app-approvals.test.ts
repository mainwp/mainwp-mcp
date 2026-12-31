import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, initRateLimiter } from '../src/abilities.js';
import { AGENT_WRITE_TIMEOUT_TEXT } from '../src/agent-bridge.js';
import { RequestTimeoutError } from '../src/http-client.js';
import { createServer } from '../src/index.js';
import { clearKnownSecrets } from '../src/security.js';
import { getSessionDataUsage, resetSessionData } from '../src/session.js';
import { clearToolsCache } from '../src/tools.js';
import { makeBaseConfig } from './helpers/config.js';

const TOOL = 'run_site_php_v1';
const CATALOG = '/wp-json/wp-abilities/v1/abilities';
const RUN = `${CATALOG}/mainwp/run-site-php-v1/run`;
const DECISION = '/wp-json/mainwp/v2/agent-approvals/decision';
const LINK = 'https://test.local/wp-admin/admin.php?page=agent-approvals&operation=op-a';
const MESSAGE = 'Approve this change on Test Site?\nPHP: echo 1;\nApprove applies to this change.';
const WAITING_TEXT =
  'It looks like the approval dialog was closed or wasn’t shown. Use the Dashboard link.';
const TOKEN = 'private-test-approval-token';
const CARD_URI = 'ui://mainwp/request-approval';
const UI = { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } };
const CARD = {
  sites: ['Test Site'],
  change: 'PHP\necho 1;',
  scope_note: 'Applies to this change.',
};
const DECIDE = 'decide_request';
const DECISION_INPUT = {
  operation_id: 'op-a',
  token: TOKEN,
  decision: 'approve',
  elapsed_ms: 1001,
};
const REPLY_DETAIL = 'private-decision-transport-detail';
const WRITE_ONLY = 'private-write-only-value';
const COMPLETE_RESULT = { type: 'text', text: '{"status":"complete","result":"1"}' };
const APPROVAL_CONFIRMATION = { type: 'text', text: 'The user approved this MainWP request.' };
const ability = {
  name: 'mainwp/run-site-php-v1',
  label: 'Run Site PHP',
  category: 'mainwp-agent-bridge',
  input_schema: {
    type: 'object',
    properties: {
      site_id: { type: 'integer' },
      code: { type: 'string' },
      operation_id: { type: 'string' },
    },
  },
  meta: { annotations: { readonly: false, destructive: true, idempotent: false } },
};

function dashboard({
  older = false,
  refusal,
  expiresAt,
  dashboardDate = Date.now(),
  resumeError,
  timeout,
  includeLink = true,
  repeatWaiting = false,
  approvedInDashboard = false,
}: {
  older?: boolean;
  refusal?: string;
  expiresAt?: number;
  dashboardDate?: number;
  resumeError?: Record<string, unknown>;
  timeout?: number | 'request';
  includeLink?: boolean;
  repeatWaiting?: boolean;
  approvedInDashboard?: boolean;
} = {}) {
  let approved = approvedInDashboard;
  let saved: 'approved' | 'denied' | undefined;
  const requests: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requests.push({ path, headers, body });
      const approvalModes = headers.get('X-MainWP-MCP-Approvals') ?? '';
      const kind = approvalModes.includes('card') ? 'card' : 'dialog';
      if (path === CATALOG)
        return Response.json([
          resumeError
            ? {
                ...ability,
                input_schema: {
                  ...ability.input_schema,
                  properties: {
                    ...ability.input_schema.properties,
                    code: { type: 'string', writeOnly: true },
                  },
                },
              }
            : ability,
        ]);
      if (path === RUN && timeout !== undefined && (approved || older)) {
        if (timeout === 'request') throw new RequestTimeoutError('Request timed out');
        return new Response(null, { status: timeout });
      }
      if (
        path === RUN &&
        (body.input?.site_id === 1 ||
          (repeatWaiting && !approved && body.input?.operation_id === 'op-a'))
      ) {
        return Response.json(
          {
            code: 'agent_approval_required',
            message: 'Approval required',
            data: {
              operation_id: 'op-a',
              ...(includeLink && { approval_url: LINK }),
              ...(!older &&
                approvalModes && {
                  approval_reason: `Review the pending change. ${TOKEN}`,
                  approval_prompt: {
                    token: TOKEN,
                    kind,
                    ...(kind === 'card' && { card: CARD }),
                    message: MESSAGE,
                    expires_at: expiresAt ?? Math.floor(dashboardDate / 1000) + 600,
                  },
                }),
            },
          },
          { status: 403, headers: { Date: new Date(dashboardDate).toUTCString() } }
        );
      }
      if (path === DECISION) {
        expect(init?.method).toBe('POST');
        expect(headers.get('Authorization')).toBe(
          `Basic ${Buffer.from('admin:xxxx').toString('base64')}`
        );
        expect(headers.get('X-MainWP-MCP-Approvals')).toBeNull();
        if (body.operation_id !== 'op-a' || body.token !== TOKEN) {
          return Response.json({ code: 'agent_approval_refused' }, { status: 403 });
        }
        if (refusal) {
          const status =
            refusal === 'agent_approval_expired'
              ? 410
              : refusal === 'agent_approval_refused'
                ? 403
                : 409;
          return Response.json(
            { code: refusal, message: REPLY_DETAIL, data: { token: TOKEN } },
            { status }
          );
        }
        if (saved) {
          return Response.json(
            { code: 'already_decided', data: { previous_decision: saved } },
            { status: 409 }
          );
        }
        const { decision, elapsed_ms: elapsed } = body;
        approved = decision === 'approve' && elapsed >= 1000;
        const status =
          decision === 'unseen' || elapsed < 1000 ? 'waiting' : approved ? 'approved' : 'denied';
        if (status !== 'waiting') saved = status;
        return Response.json({ status, reason: REPLY_DETAIL, token: TOKEN });
      }
      if (path === RUN && approved && body.input?.operation_id === 'op-a') {
        expect(body).toEqual({ input: { operation_id: 'op-a' } });
        if (resumeError) return Response.json(resumeError, { status: 403 });
        return Response.json({ status: 'complete', result: '1' });
      }
      return Response.json(
        { code: 'unexpected_request', message: 'Unexpected request' },
        { status: 400 }
      );
    })
  );
  return requests;
}

let closeConnection: (() => Promise<void>) | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function connect({
  dialog = true,
  name = 'test-client',
  ui = false,
  config = makeBaseConfig(),
} = {}) {
  const { server } = await createServer(config);
  const client = new Client(
    { name, version: '1.0.0' },
    {
      capabilities: {
        ...(dialog && { elicitation: { form: {} } }),
        ...(ui && {
          extensions: UI,
        }),
      },
    }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const sent = vi.spyOn(serverTransport, 'send');
  closeConnection = async () => {
    await client.close();
    await server.close();
  };
  const answer = vi.fn<() => ElicitResult | Promise<ElicitResult>>(() => ({ action: 'cancel' }));
  if (dialog) client.setRequestHandler(ElicitRequestSchema, answer);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const change = (signal?: AbortSignal, code = 'echo 1;') =>
    client.callTool(
      {
        name: TOOL,
        arguments: { site_id: 1, code },
      },
      undefined,
      { signal }
    );
  return { client, answer, change, sent };
}

beforeEach(() => {
  clearCache();
  clearToolsCache();
  clearKnownSecrets();
  resetSessionData();
  initRateLimiter(0);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await closeConnection?.();
  closeConnection = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('in-app Agent approvals', () => {
  it('saves an approval from another stdio process and applies the change once', async () => {
    let approved = false;
    let applied = 0;
    let pending = 0;
    const decisions: unknown[] = [];
    const server = createHttpServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      const reply = (status: number, data: unknown) => {
        res.writeHead(status).end(JSON.stringify(data));
      };
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === CATALOG) return reply(200, [ability]);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (path === DECISION) {
        decisions.push(body);
        if (
          pending !== 1 ||
          approved ||
          body.operation_id !== 'op-a' ||
          body.token !== TOKEN ||
          body.decision !== 'approve' ||
          body.elapsed_ms < 1000
        )
          return reply(403, { code: 'agent_approval_refused' });
        approved = true;
        return reply(200, { status: 'approved' });
      }
      if (
        path === RUN &&
        approved &&
        body.input?.operation_id === 'op-a' &&
        Object.keys(body.input).length === 1 &&
        req.headers['x-mainwp-mcp-approvals'] === 'card'
      ) {
        if (applied) return reply(409, { code: 'already_decided' });
        applied++;
        return reply(200, { status: 'complete', result: '1' });
      }
      if (
        path === RUN &&
        body.input?.site_id === 1 &&
        req.headers['x-mainwp-mcp-approvals'] === 'card'
      ) {
        pending++;
        return reply(403, {
          code: 'agent_approval_required',
          message: 'Approval required',
          data: {
            operation_id: 'op-a',
            approval_url: `http://${req.headers.host}/wp-admin/admin.php?operation=op-a`,
            approval_prompt: {
              token: TOKEN,
              kind: 'card',
              message: MESSAGE,
              expires_at: Math.floor(Date.now() / 1000) + 600,
              card: CARD,
            },
          },
        });
      }
      return reply(400, { code: 'unexpected_request', message: `Unexpected request to ${path}` });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');

    const cwd = mkdtempSync(join(tmpdir(), 'mainwp-mcp-card-'));
    const built = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const entry = existsSync(built)
      ? [built]
      : [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('../src/index.ts', import.meta.url)),
        ];
    const start = (name: string) => {
      const client = new Client({ name, version: '1.0.0' }, { capabilities: { extensions: UI } });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: entry,
        cwd,
        stderr: 'ignore',
        env: {
          HOME: cwd,
          MAINWP_URL: `http://127.0.0.1:${address.port}`,
          MAINWP_ALLOW_HTTP: 'true',
          MAINWP_USER: 'admin',
          MAINWP_APP_PASSWORD: 'test-password',
          MAINWP_RATE_LIMIT: '0',
        },
      });
      return { client, transport };
    };
    const ask = start('local-agent-mode-test');
    const answer = start('claude-ai');
    try {
      await Promise.all([
        ask.client.connect(ask.transport),
        answer.client.connect(answer.transport),
      ]);
      expect(ask.transport.pid).not.toBe(answer.transport.pid);
      const request = await ask.client.callTool({
        name: TOOL,
        arguments: { site_id: 1, code: 'echo 1;' },
      });
      const card = request._meta?.mainwpApproval as { operationId: string; token: string };
      expect(card).toMatchObject({ token: TOKEN });
      const reply = await answer.client.callTool({
        name: DECIDE,
        arguments: {
          operation_id: 'op-a',
          token: card.token,
          decision: 'approve',
          elapsed_ms: 1001,
        },
      });
      expect(reply._meta).toMatchObject({ mainwpApprovalStatus: 'approved' });
      expect(card.operationId).toBe('op-a');
      const result = await ask.client.callTool({
        name: TOOL,
        arguments: { operation_id: card.operationId },
      });
      expect(result.content).toContainEqual(COMPLETE_RESULT);
      expect(result._meta).toBeUndefined();
      expect(decisions).toEqual([DECISION_INPUT]);
      expect(pending).toBe(1);
      expect(applied).toBe(1);
    } finally {
      await Promise.allSettled([ask.client.close(), answer.client.close()]);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(cwd, { force: true, recursive: true });
    }
  });

  it('asks the Dashboard’s question and resumes only the approved operation in the same call', async () => {
    const requests = dashboard();
    const config = makeBaseConfig();
    const { client, answer, change, sent } = await connect({ config });
    const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
    answer.mockImplementation(() => {
      now.mockReturnValue(3000);
      return { action: 'accept', content: { decision: 'Approve' } };
    });
    const result = await change();
    expect(result).toEqual({ content: [COMPLETE_RESULT, APPROVAL_CONFIRMATION] });
    expect(getSessionDataUsage(config).used).toBe(
      Buffer.byteLength(COMPLETE_RESULT.text) + Buffer.byteLength(APPROVAL_CONFIRMATION.text)
    );
    expect(answer).toHaveBeenCalledOnce();
    expect(answer).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          mode: 'form',
          message: MESSAGE,
          requestedSchema: {
            type: 'object',
            properties: { decision: { type: 'string', enum: ['Approve', 'Deny'] } },
            required: ['decision'],
          },
        },
      }),
      expect.anything()
    );
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION, RUN]);
    expect(requests[0].headers.get('X-MainWP-MCP-Approvals')).toBeNull();
    expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBe('dialog');
    expect(requests[2].body).toMatchObject({ decision: 'approve', elapsed_ms: 1000 });
    expect(requests[3].body).toEqual({ input: { operation_id: 'op-a' } });
    const observed = JSON.stringify([
      await client.listTools(),
      sent.mock.calls,
      vi.mocked(console.error).mock.calls,
    ]);
    for (const secret of [TOKEN, DECISION, REPLY_DETAIL, 'approval_prompt'])
      expect(observed).not.toContain(secret);
  });

  it('keeps the successful result when only that result fits in the session limit', async () => {
    dashboard();
    const config = makeBaseConfig();
    config.maxSessionData = Buffer.byteLength(COMPLETE_RESULT.text);
    const { answer, change } = await connect({ config });
    const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
    answer.mockImplementation(() => {
      now.mockReturnValue(3001);
      return { action: 'accept', content: { decision: 'Approve' } };
    });
    expect(await change()).toEqual({ content: [COMPLETE_RESULT, APPROVAL_CONFIRMATION] });
    expect(getSessionDataUsage(config).used).toBe(config.maxSessionData);
  });

  it.each([false, true])(
    'returns only the result after Dashboard approval (dialog support: %s)',
    async dialog => {
      dashboard({ approvedInDashboard: true });
      const { answer, client } = await connect({ dialog });
      const result = await client.callTool({ name: TOOL, arguments: { operation_id: 'op-a' } });
      expect(result).toEqual({ content: [COMPLETE_RESULT] });
      expect(answer).not.toHaveBeenCalled();
    }
  );

  it('reports a Dashboard-recorded denial for a submitted Deny without resuming', async () => {
    const requests = dashboard();
    const { answer, change } = await connect();
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    answer.mockImplementation(() => {
      now.mockReturnValue(1101);
      return { action: 'accept', content: { decision: 'Deny' } };
    });
    const result = JSON.stringify(await change());
    expect(result).toContain('The user denied this MainWP request.');
    expect(result).not.toContain(LINK);
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION]);
    expect(requests[2].body).toMatchObject({ decision: 'deny', elapsed_ms: 1001 });
  });

  it('posts unseen and offers the Dashboard link after a slow decline', async () => {
    const requests = dashboard();
    const { answer, change } = await connect();
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    answer.mockImplementation(() => {
      now.mockReturnValue(1101);
      return { action: 'decline' };
    });
    const result = JSON.stringify(await change());
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION]);
    expect(requests[2].body).toMatchObject({ decision: 'unseen', elapsed_ms: 1001 });
    expect(result).toContain(WAITING_TEXT);
    expect(result).toContain(LINK);
    expect(result).not.toContain('The user denied this MainWP request.');
  });

  it.each(['Approve', 'Deny'])(
    'shows the link when the Dashboard leaves a fast %s waiting',
    async decision => {
      const requests = dashboard();
      const { answer, change } = await connect({ name: 'codex-cli' });
      const now = vi.spyOn(performance, 'now').mockReturnValue(100);
      answer.mockImplementation(() => {
        now.mockReturnValue(1099);
        return { action: 'accept', content: { decision } };
      });
      const result = JSON.stringify(await change());
      expect(result).toContain(WAITING_TEXT);
      expect(result).toContain('mcp_elicitations = true');
      expect(result).toContain(LINK);
      expect(result).not.toContain(TOKEN);
      expect(requests[2].body).toMatchObject({ decision: decision.toLowerCase(), elapsed_ms: 999 });
      expect(requests).toHaveLength(3);
    }
  );

  it.each([
    ['cancel', () => ({ action: 'cancel' })],
    ['malformed content', () => ({ action: 'accept', content: { decision: 'Maybe' } })],
    ['extra field', () => ({ action: 'accept', content: { decision: 'Approve', extra: 'yes' } })],
    [
      'dialog error',
      () => {
        throw new Error('dialog failed');
      },
    ],
  ] satisfies [string, () => ElicitResult][])(
    'sends unseen after %s and offers the link',
    async (_label, reply) => {
      const requests = dashboard();
      const { answer, change } = await connect();
      answer.mockImplementation(reply);
      const result = JSON.stringify(await change());
      expect(result).toContain(LINK);
      expect(result).toContain(WAITING_TEXT);
      expect(result).not.toContain(TOKEN);
      expect(requests[2].body.decision).toBe('unseen');
      expect(requests).toHaveLength(3);
    }
  );

  it('sends unseen when the dialog times out', async () => {
    vi.useFakeTimers();
    const requests = dashboard({ expiresAt: Math.floor(Date.now() / 1000) + 2 });
    const { answer, change } = await connect();
    const opened = deferred<void>();
    answer.mockImplementation(() => {
      opened.resolve();
      return new Promise(() => {});
    });
    const result = change();
    await Promise.race([opened.promise, result]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(JSON.stringify(await result)).toContain(LINK);
    expect(requests[2]?.body.decision).toBe('unseen');
    expect(requests).toHaveLength(3);
  });

  it('uses the Dashboard clock when the local clock is ahead', async () => {
    const dashboardDate = Date.now() - 86_400_000;
    const requests = dashboard({ dashboardDate });
    const { answer, change } = await connect();
    const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
    answer.mockImplementation(() => {
      now.mockReturnValue(3001);
      return { action: 'accept', content: { decision: 'Approve' } };
    });
    expect(await change()).toEqual({ content: [COMPLETE_RESULT, APPROVAL_CONFIRMATION] });
    expect(answer).toHaveBeenCalledOnce();
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION, RUN]);
  });

  it('does not submit approval after the tool call is aborted', async () => {
    const requests = dashboard();
    const { answer, change, client } = await connect();
    const opened = deferred<void>();
    const lateAnswer = deferred<ElicitResult>();
    answer.mockImplementation(() => {
      opened.resolve();
      return lateAnswer.promise;
    });
    const controller = new AbortController();
    const result = change(controller.signal);
    expect(await Promise.race([opened.promise.then(() => 'opened'), result])).toBe('opened');
    controller.abort();
    await expect(result).rejects.toThrow();
    lateAnswer.resolve({ action: 'accept', content: { decision: 'Approve' } });
    await client.listTools();
    expect(requests.filter(request => request.path === DECISION)).toEqual([]);
    expect(requests.filter(request => request.path === RUN)).toHaveLength(1);
  });

  it.each([
    ['a client without dialogs', false, false],
    ['an older Dashboard', true, true],
  ] as const)('returns the existing link response with %s', async (_label, dialog, older) => {
    const requests = dashboard({ older });
    const { answer, change } = await connect({ dialog });
    const result = await change();
    expect(JSON.stringify(result)).toContain(LINK);
    expect(result.content).toHaveLength(2);
    expect(answer).not.toHaveBeenCalled();
    expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBe(dialog ? 'dialog' : null);
    expect(requests).toHaveLength(2);
  });

  it.each([
    ['agent_card_changed', 'This MainWP request changed.'],
    ['already_decided', 'This MainWP request was already decided.'],
    ['agent_approval_expired', 'This MainWP approval request expired.'],
    ['agent_approval_refused', 'This request is waiting for approval in Agent approvals'],
  ])('does not resume after %s', async (refusal, message) => {
    const requests = dashboard({ refusal });
    const { answer, change } = await connect();
    answer.mockReturnValue({ action: 'accept', content: { decision: 'Approve' } });
    const result = JSON.stringify(await change());
    expect(result).toContain(message);
    expect(result).toContain(LINK);
    expect(result).not.toContain(REPLY_DETAIL);
    expect(result).not.toContain(TOKEN);
    expect(requests).toHaveLength(3);
  });

  it.each(['agent_card_changed', 'already_decided'])(
    'keeps the operation ID after %s',
    async refusal => {
      dashboard({ refusal });
      const { answer, change } = await connect();
      answer.mockReturnValue({ action: 'accept', content: { decision: 'Approve' } });
      expect(JSON.stringify(await change())).toContain('Operation ID: op-a');
    }
  );

  it.each(['agent_rule_blocked', 'agent_approval_required'])(
    'redacts write-only values from a resumed %s response',
    async code => {
      const requests = dashboard({
        resumeError: {
          code,
          message: `Dashboard diagnostics: ${WRITE_ONLY}`,
          data: {
            approval_reason: `Saved input: ${WRITE_ONLY}`,
            preview: { code: WRITE_ONLY },
          },
        },
      });
      const { answer, change, sent } = await connect();
      const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
      answer.mockImplementation(() => {
        now.mockReturnValue(3001);
        return { action: 'accept', content: { decision: 'Approve' } };
      });

      const result = await change(undefined, WRITE_ONLY);
      expect(result.content).not.toContainEqual(APPROVAL_CONFIRMATION);
      expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION, RUN]);
      expect(requests[3].body).toEqual({ input: { operation_id: 'op-a' } });
      const output = JSON.stringify([sent.mock.calls, vi.mocked(console.error).mock.calls, result]);
      expect(output).not.toContain(WRITE_ONLY);
      expect(output).not.toContain('Dashboard diagnostics');
      expect(JSON.stringify(result)).toContain(
        code === 'agent_rule_blocked' ? 'upstream message is withheld' : '[redacted]'
      );
    }
  );

  it.each(['claude-ai', 'local-agent-mode-test'])(
    'returns the card and the Dashboard link for %s with UI support',
    async name => {
      const requests = dashboard();
      const { client, change } = await connect({ name, ui: true, dialog: false });
      const { tools } = await client.listTools();
      expect(tools.find(tool => tool.name === TOOL)?._meta?.ui).toEqual({ resourceUri: CARD_URI });
      expect(tools.find(tool => tool.name === DECIDE)?._meta?.ui).toEqual(
        name === 'claude-ai' ? { visibility: ['app'] } : undefined
      );
      const { contents } = await client.readResource({ uri: CARD_URI });
      expect(contents[0]).toMatchObject({ mimeType: 'text/html;profile=mcp-app' });

      const result = await change();
      const text = JSON.stringify(result.content);
      expect(result._meta?.mainwpApproval).toMatchObject({ operationId: 'op-a', token: TOKEN });
      expect(text).not.toContain(TOKEN);
      expect(text).toContain(LINK);
      expect(text).toContain('Never open or approve the link yourself');
      expect(text).toContain(
        'Wait for the user to answer in the card or tell you they decided in the Dashboard before calling this tool again.'
      );
      expect(text).toContain('with only an operation_id');
      expect(requests.map(request => request.path)).toEqual([CATALOG, RUN]);
      expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBe('card');
    }
  );

  it('keeps card approval available when the same pending operation is called again', async () => {
    const requests = dashboard({ repeatWaiting: true });
    const { client, change } = await connect({ name: 'claude-ai', ui: true, dialog: false });
    expect((await change())._meta?.mainwpApproval).toMatchObject({ operationId: 'op-a' });
    const repeated = await client.callTool({ name: TOOL, arguments: { operation_id: 'op-a' } });
    expect(repeated._meta?.mainwpApproval).toMatchObject({ operationId: 'op-a', token: TOKEN });
    expect(requests[2].headers.get('X-MainWP-MCP-Approvals')).toBe('card');
    const decision = await client.callTool({ name: DECIDE, arguments: DECISION_INPUT });
    expect(decision._meta).toMatchObject({ mainwpApprovalStatus: 'approved' });
    const resumed = await client.callTool({ name: TOOL, arguments: { operation_id: 'op-a' } });
    expect(resumed.content).toContainEqual(COMPLETE_RESULT);
    expect(resumed._meta).toBeUndefined();
  });

  it.each(['local-agent-mode-test', 'other-app', 'CLAUDE-AI'])(
    'treats the decision tool as unknown for %s',
    async name => {
      const requests = dashboard();
      const { client } = await connect({ name, ui: true, dialog: false });
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name)).not.toContain(DECIDE);
      const decision = await client.callTool({ name: DECIDE, arguments: DECISION_INPUT });
      const unknown = await client.callTool({ name: 'decide_unknown' });
      expect(decision.isError).toBe(true);
      expect(JSON.stringify(decision).replaceAll(DECIDE, 'decide_unknown')).toBe(
        JSON.stringify(unknown)
      );
      expect(requests.filter(request => request.path === DECISION)).toEqual([]);
    }
  );

  it.each([
    { blockedTools: [DECIDE] },
    { allowedTools: [TOOL] },
    { safeMode: true },
    { readOnly: true },
    { authType: 'bearer' as const, appPassword: '' },
  ])('keeps the card unavailable with %j', async policy => {
    const requests = dashboard();
    const { client } = await connect({
      config: makeBaseConfig(policy),
      name: 'claude-ai',
      ui: true,
      dialog: false,
    });
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === TOOL)?._meta?.ui).toBeUndefined();
    expect(tools.map(tool => tool.name)).not.toContain(DECIDE);
    await expect(client.readResource({ uri: CARD_URI })).rejects.toThrow();
    expect((await client.callTool({ name: DECIDE, arguments: DECISION_INPUT })).isError).toBe(true);
    expect(requests.filter(request => request.path === DECISION)).toEqual([]);
  });

  it.each([
    ['approve', 1001, 'approved'],
    ['deny', 1001, 'denied'],
    ['approve', 999, 'waiting'],
  ] as const)('posts a %s decision at %i ms', async (decision, elapsed, status) => {
    const requests = dashboard();
    const { client } = await connect({ name: 'claude-ai', ui: true, dialog: false });
    const args = { ...DECISION_INPUT, decision, elapsed_ms: elapsed };
    const reply = await client.callTool({ name: DECIDE, arguments: args });
    expect(reply).toMatchObject({ content: [], _meta: { mainwpApprovalStatus: status } });
    expect(requests.map(request => request.body)).toEqual([args]);
    if (status === 'waiting') return;
    const second = await client.callTool({ name: DECIDE, arguments: args });
    expect(second._meta).toEqual({
      mainwpApprovalStatus: 'already_decided',
      previousDecision: status,
    });
    expect(requests.map(request => request.body)).toEqual([args, args]);
  });

  it.each([
    ['agent_card_changed', 'changed', 'op-a'],
    ['agent_approval_expired', 'expired', 'op-a'],
    [undefined, 'unavailable', 'op-b'],
  ])('reports %s as %s for operation %s', async (refusal, status, operationId) => {
    const requests = dashboard({ refusal });
    const { client } = await connect({ name: 'claude-ai', ui: true, dialog: false });
    const args = { ...DECISION_INPUT, operation_id: operationId };
    const reply = await client.callTool({ name: DECIDE, arguments: args });
    expect(reply).toMatchObject({ content: [], _meta: { mainwpApprovalStatus: status } });
    expect(requests.map(request => request.body)).toEqual([args]);
  });

  it.each([
    { elapsed_ms: undefined },
    { elapsed_ms: '1001' },
    { elapsed_ms: -1 },
    { elapsed_ms: 1000.5 },
    { elapsed_ms: Number.MAX_SAFE_INTEGER + 1 },
    { operation_id: '' },
    { operation_id: 'a'.repeat(256) },
    { token: '' },
    { decision: 'unseen' },
    { extra: 'unexpected' },
  ])('refuses malformed card input %j before contacting the Dashboard', async invalid => {
    const requests = dashboard();
    const { client } = await connect({ name: 'claude-ai', ui: true, dialog: false });
    const reply = await client.callTool({
      name: DECIDE,
      arguments: { ...DECISION_INPUT, ...invalid },
    });
    expect(reply).toMatchObject({ content: [], _meta: { mainwpApprovalStatus: 'unavailable' } });
    expect(requests).toEqual([]);
  });

  it.each(['request', 504, 524] as const)(
    'keeps the operation ID and link when the approved run times out (%s)',
    async timeout => {
      const requests = dashboard({ timeout });
      const { answer, change } = await connect();
      const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
      answer.mockImplementation(() => {
        now.mockReturnValue(3001);
        return { action: 'accept', content: { decision: 'Approve' } };
      });
      const result = await change();
      expect(result.content).toEqual([
        {
          type: 'text',
          text: [
            AGENT_WRITE_TIMEOUT_TEXT,
            'The user approved this MainWP request. To continue it, call this tool again with only operation_id.',
            'Operation ID: op-a',
            `Approval link: ${LINK}`,
          ].join('\n'),
        },
      ]);
      expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION, RUN]);
    }
  );

  it('keeps the ordinary timeout reply', async () => {
    dashboard({ older: true, timeout: 504 });
    const { change } = await connect();
    expect(await change()).toEqual({ content: [{ type: 'text', text: AGENT_WRITE_TIMEOUT_TEXT }] });
  });

  it('includes the approved operation ID on timeout when the Dashboard omits the link', async () => {
    dashboard({ timeout: 504, includeLink: false });
    const { answer, change } = await connect();
    const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
    answer.mockImplementation(() => {
      now.mockReturnValue(3001);
      return { action: 'accept', content: { decision: 'Approve' } };
    });
    const result = await change();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: [
          AGENT_WRITE_TIMEOUT_TEXT,
          'The user approved this MainWP request. To continue it, call this tool again with only operation_id.',
          'Operation ID: op-a',
        ].join('\n'),
      },
    ]);
  });
});
