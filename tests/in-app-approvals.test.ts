import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, initRateLimiter } from '../src/abilities.js';
import { createServer } from '../src/index.js';
import { clearKnownSecrets } from '../src/security.js';
import { clearToolsCache } from '../src/tools.js';
import { ConfigState } from '../src/setup.js';
import { makeBaseConfig } from './helpers/config.js';

const TOOL = 'run_site_php_v1';
const CATALOG = '/wp-json/wp-abilities/v1/abilities';
const RUN = `${CATALOG}/mainwp/run-site-php-v1/run`;
const DECISION = '/wp-json/mainwp/v2/agent-approvals/decision';
const CARD_URI = 'ui://mainwp/request-approval';
const LINK = 'https://test.local/wp-admin/admin.php?page=agent-approvals&operation=op-a';
const MESSAGE = 'Approve this change on Test Site?\nPHP: echo 1;\nApprove applies to this change.';
const WAITING_TEXT =
  'It looks like the approval dialog was closed or wasn’t shown. Use the Dashboard link.';
const TOKEN = 'private-test-approval-token';
const REPLY_DETAIL = 'private-decision-transport-detail';
const WRITE_ONLY = 'private-write-only-value';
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
}: {
  older?: boolean;
  refusal?: string;
  expiresAt?: number;
  dashboardDate?: number;
  resumeError?: Record<string, unknown>;
} = {}) {
  let approved = false;
  const requests: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      requests.push({ path, headers, body });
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
      if (path === RUN && body.input?.site_id === 1) {
        const delivery = headers.get('X-MainWP-MCP-Approvals');
        const card = delivery?.includes('card');
        return Response.json(
          {
            code: 'agent_approval_required',
            message: 'Approval required',
            data: {
              operation_id: 'op-a',
              approval_url: LINK,
              ...(!older &&
                delivery && {
                  approval_reason: `Review the pending change. ${TOKEN}`,
                  approval_prompt: {
                    token: TOKEN,
                    kind: card ? 'card' : 'dialog',
                    message: MESSAGE,
                    expires_at: expiresAt ?? Math.floor(dashboardDate / 1000) + 600,
                    ...(card && {
                      card: {
                        sites: ['Test Site'],
                        change: 'PHP\necho 1;',
                        scope_note: 'Approve applies to this change.',
                        dashboard_url: LINK,
                      },
                    }),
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
        expect(body).toMatchObject({ operation_id: 'op-a', token: TOKEN });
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
        const { decision, elapsed_ms: elapsed } = body;
        approved = decision === 'approve' && elapsed >= 1000;
        const status =
          decision === 'unseen' || elapsed < 1000 ? 'waiting' : approved ? 'approved' : 'denied';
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
  card = false,
  config = makeBaseConfig() as ReturnType<typeof makeBaseConfig> | ConfigState,
} = {}) {
  const { server } = await createServer(config);
  const client = new Client(
    { name, version: '1.0.0' },
    {
      capabilities: {
        ...(dialog && { elicitation: { form: {} } }),
        ...(card && {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
          },
        }),
      },
    }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const sent = vi.spyOn(serverTransport, 'send');
  const previousClose = closeConnection;
  closeConnection = async () => {
    await client.close();
    await server.close();
    await previousClose?.();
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
  it('asks the Dashboard’s question and resumes only the approved operation in the same call', async () => {
    const requests = dashboard();
    const { client, answer, change, sent } = await connect();
    const now = vi.spyOn(performance, 'now').mockReturnValue(2000);
    answer.mockImplementation(() => {
      now.mockReturnValue(3000);
      return { action: 'accept', content: { decision: 'Approve' } };
    });
    const result = await change();
    expect(result).toEqual({
      content: [{ type: 'text', text: '{"status":"complete","result":"1"}' }],
    });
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
    expect(await change()).toEqual({
      content: [{ type: 'text', text: '{"status":"complete","result":"1"}' }],
    });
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
    ['agent_approval_refused', 'This request is waiting for a Dashboard administrator'],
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

  it('treats the app-only tool and resource as unknown outside the card group', async () => {
    const requests = dashboard();
    const { client, change } = await connect({ card: true });
    const list = await client.listTools();
    expect(JSON.stringify(list)).not.toContain('ui://mainwp/request-approval');
    expect(list.tools.map(tool => tool.name)).not.toContain('decide_request');
    const result = await client.callTool({
      name: 'decide_request',
      arguments: { token: TOKEN, decision: 'approve' },
    });
    const unknown = await client.callTool({ name: 'decide_unknown' });
    expect(JSON.stringify(result).replaceAll('decide_request', 'decide_unknown')).toBe(
      JSON.stringify(unknown)
    );
    await expect(client.readResource({ uri: 'ui://mainwp/request-approval' })).rejects.toThrow(
      'Resource not found'
    );
    await change();
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION]);
    expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBe('dialog');
  });

  const cardClientNames = ['claude-ai', 'local-agent-mode-Test server'];

  it.each(cardClientNames)(
    'offers the approval card and decision tool to %s with UI support',
    async name => {
      const requests = dashboard();
      const { client, change } = await connect({ name, card: true, dialog: false });
      const { tools } = await client.listTools();
      expect(tools.find(tool => tool.name === 'decide_request')?._meta).toMatchObject({
        ui: { visibility: ['app'] },
      });
      expect(tools.find(tool => tool.name === TOOL)?._meta).toMatchObject({
        ui: { resourceUri: CARD_URI },
      });
      const resource = await client.readResource({ uri: CARD_URI });
      expect(resource.contents[0]).toMatchObject({
        uri: CARD_URI,
        mimeType: 'text/html;profile=mcp-app',
      });

      const result = await change();
      expect(result._meta).toMatchObject({ mainwpApproval: { token: TOKEN, dashboardUrl: LINK } });
      expect(result.content).toContainEqual({
        type: 'text',
        text: expect.stringContaining(
          `Approval link: ${LINK}\nOperation ID: op-a\n` +
            'Tell the user they can approve or deny this request in the MainWP card. ' +
            'Always include the Dashboard approval link in your reply in case the card does not appear. ' +
            'Wait for the user to answer in the card or tell you they decided in the Dashboard before calling this tool again. ' +
            'After approval, call this tool with operation_id only. If the user denies the request, stop.'
        ),
      });
      expect(JSON.stringify(result.content)).not.toContain(TOKEN);
      expect(requests.map(request => request.path)).toEqual([CATALOG, RUN]);
      expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBe('card');
    }
  );

  it.each([
    ...cardClientNames.map(name => ({ name, card: false })),
    ...[
      'local-agent-mode-',
      'Local-Agent-Mode-x',
      'x-local-agent-mode-y',
      'claude-ai-extra',
      'claude-code',
      'codex-mcp-client',
      'openai-mcp',
      'Cursor',
      'grok-bot-desktop',
    ].map(name => ({ name, card: true })),
  ])(
    'uses the link and refuses the decision tool for $name with UI capability $card',
    async ({ name, card }) => {
      const requests = dashboard();
      const { client, change } = await connect({ name, card, dialog: false });
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name)).not.toContain('decide_request');
      expect(JSON.stringify(tools)).not.toContain(CARD_URI);
      await expect(client.readResource({ uri: CARD_URI })).rejects.toThrow('Resource not found');
      const result = await change();
      expect(result._meta).toBeUndefined();
      expect(JSON.stringify(result.content)).toContain(LINK);
      expect(requests[1].headers.get('X-MainWP-MCP-Approvals')).toBeNull();
      const decision = await client.callTool({
        name: 'decide_request',
        arguments: { token: TOKEN, decision: 'approve' },
      });
      expect(decision.isError).toBe(true);
      expect(JSON.stringify(decision.content)).toContain('Tool not found: decide_request');
      expect(requests.map(request => request.path)).toEqual([CATALOG, RUN]);
    }
  );

  it('only submits a card decision from the server instance holding the pending card', async () => {
    const requests = dashboard();
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    const options = { name: 'claude-ai', card: true, dialog: false };
    const origin = await connect(options);
    const result = await origin.change();
    expect(result._meta).toMatchObject({ mainwpApproval: { token: TOKEN, dashboardUrl: LINK } });

    const second = await connect(options);
    const request = { name: 'decide_request', arguments: { token: TOKEN, decision: 'approve' } };
    now.mockReturnValue(1101);
    const unavailable = await second.client.callTool(request);
    expect(unavailable).toMatchObject({ _meta: { mainwpApprovalStatus: 'unavailable' } });
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN]);

    const approved = await origin.client.callTool(request);
    expect(approved).toMatchObject({ _meta: { mainwpApprovalStatus: 'approved' } });
    expect(requests.map(request => request.path)).toEqual([CATALOG, RUN, DECISION]);
  });

  it.each([
    ['read-only mode', makeBaseConfig({ readOnly: true })],
    ['an allowlist', makeBaseConfig({ allowedTools: [TOOL] })],
    [
      'setup mode',
      ConfigState.fromResolution({
        status: 'unconfigured',
        missing: 'credentials',
        message: 'Authentication required',
        policy: makeBaseConfig(),
      }),
    ],
  ] as const)('uses the ordinary unknown-name result in %s', async (_label, config) => {
    const requests = dashboard();
    const { client } = await connect({ config, card: true });
    const result = await client.callTool({ name: 'decide_request' });
    const unknown = await client.callTool({ name: 'decide_unknown' });
    expect(JSON.stringify(result).replaceAll('decide_request', 'decide_unknown')).toBe(
      JSON.stringify(unknown)
    );
    expect(requests.every(request => request.path === CATALOG)).toBe(true);
  });
});
