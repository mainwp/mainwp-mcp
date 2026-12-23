import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestId, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import { createFetch, MAX_ERROR_BODY_BYTES, readLimitedBody } from './http-client.js';
import { isSchemaObject as record, redactKnownSecrets } from './security.js';
import { isToolAllowed } from './policy.js';

const CARD_CLIENT_NAMES: ReadonlySet<string> = new Set();
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const DIALOG_TIMEOUT_MS = 110_000;
const MAX_OPEN_CARDS = 64;

export const APPROVAL_CARD_URI = 'ui://mainwp/request-approval';
export const DECIDE_REQUEST_TOOL: Tool = {
  name: 'decide_request',
  description: 'Save the decision selected on the MainWP approval card.',
  inputSchema: {
    type: 'object',
    properties: {
      token: { type: 'string' },
      decision: { type: 'string', enum: ['approve', 'deny'] },
    },
    required: ['token', 'decision'],
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ['app'] } },
};

type Decision = 'approve' | 'deny' | 'unseen';
type DecisionStatus =
  'approved' | 'denied' | 'waiting' | 'changed' | 'already_decided' | 'expired' | 'unavailable';
type ApprovalCard = {
  token: string;
  sites: string[];
  change: string;
  scopeNote: string;
  dashboardUrl: string;
};
type AppApprovalResult =
  { status: DecisionStatus; showDialogTip?: boolean } | { status: 'card'; card: ApprovalCard };

export type AppApproval = {
  delivery: 'dialog' | 'card' | 'dialog, card';
  ask: (
    operationId: string,
    approvalUrl: string | undefined,
    prompt: unknown
  ) => Promise<AppApprovalResult>;
};

async function postDecision(
  config: Config,
  operationId: string,
  token: string,
  decision: Decision,
  startedAt: number,
  signal: AbortSignal
): Promise<DecisionStatus> {
  if (signal.aborted) return 'unavailable';
  try {
    const fetch = createFetch(config);
    const response = await fetch(
      `${config.dashboardUrl}/wp-json/mainwp/v2/agent-approvals/decision`,
      {
        method: 'POST',
        body: JSON.stringify({
          operation_id: operationId,
          token,
          decision,
          elapsed_ms: Math.floor(performance.now() - startedAt),
        }),
        signal,
      }
    );
    const body: unknown = JSON.parse(await readLimitedBody(response, MAX_ERROR_BODY_BYTES));
    if (!record(body)) return 'unavailable';
    const status = body.status;
    if (status === 'approved' && decision !== 'approve') return 'unavailable';
    if (response.ok && (status === 'approved' || status === 'denied' || status === 'waiting')) {
      return status;
    }
    if (response.status === 409 && body.code === 'agent_card_changed') return 'changed';
    if (response.status === 409 && body.code === 'already_decided') return 'already_decided';
    if (response.status === 410 && body.code === 'agent_approval_expired') return 'expired';
  } catch {
    // Keep decision responses and transport errors private.
  }
  return 'unavailable';
}

export class AppApprovals {
  private readonly cards = new Map<
    string,
    {
      config: Config;
      operationId: string;
      startedAt: number;
      expiresAt: number;
    }
  >();

  constructor(private readonly server: Server) {}

  canShowCard(config: Config): boolean {
    const extension =
      this.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'];
    return (
      config.authType === 'basic' &&
      !!config.appPassword &&
      !config.safeMode &&
      !config.readOnly &&
      isToolAllowed(config, DECIDE_REQUEST_TOOL.name) &&
      !!extension &&
      CARD_CLIENT_NAMES.has(this.server.getClientVersion()?.name ?? '')
    );
  }

  forCall(config: Config, requestId: RequestId, signal: AbortSignal): AppApproval | undefined {
    const dialog = !!this.server.getClientCapabilities()?.elicitation?.form;
    const card = this.canShowCard(config);
    if (config.authType !== 'basic' || !config.appPassword || (!dialog && !card)) return undefined;
    return {
      delivery: card ? (dialog ? 'dialog, card' : 'card') : 'dialog',
      ask: async (operationId, approvalUrl, prompt) => {
        if (
          signal.aborted ||
          !record(prompt) ||
          typeof prompt.token !== 'string' ||
          !prompt.token ||
          typeof prompt.message !== 'string' ||
          !prompt.message.trim()
        )
          return { status: 'unavailable' };

        const { token } = prompt;
        const expiresAt =
          typeof prompt.expires_at === 'number'
            ? prompt.expires_at * 1000
            : typeof prompt.expires_at === 'string'
              ? Date.parse(prompt.expires_at)
              : NaN;
        const remainingMs = Math.floor(expiresAt - Date.now());
        if (!Number.isFinite(expiresAt)) return { status: 'unavailable' };
        if (remainingMs <= 0) return { status: 'expired' };
        const clean = (text: string): string =>
          redactKnownSecrets(text.split(token).join('[redacted]'));
        const startedAt = performance.now();

        if (prompt.kind === 'card' && card && approvalUrl && record(prompt.card)) {
          const { sites, change, scope_note: scopeNote } = prompt.card;
          if (
            !Array.isArray(sites) ||
            !sites.every((site): site is string => typeof site === 'string') ||
            typeof change !== 'string' ||
            typeof scopeNote !== 'string'
          )
            return { status: 'unavailable' };
          for (const [key, pending] of this.cards) {
            if (pending.expiresAt <= Date.now()) this.cards.delete(key);
          }
          if (this.cards.size >= MAX_OPEN_CARDS) return { status: 'unavailable' };
          this.cards.set(token, { config, operationId, startedAt, expiresAt });
          return {
            status: 'card',
            card: {
              token,
              sites: sites.map(clean),
              change: clean(change),
              scopeNote: clean(scopeNote),
              dashboardUrl: approvalUrl,
            },
          };
        }

        if (prompt.kind !== 'dialog' || !dialog) return { status: 'unavailable' };
        let decision: Decision = 'unseen';
        try {
          const answer = await this.server.elicitInput(
            {
              mode: 'form',
              message: clean(prompt.message),
              requestedSchema: {
                type: 'object',
                properties: { decision: { type: 'string', enum: ['Approve', 'Deny'] } },
                required: ['decision'],
              },
            },
            {
              relatedRequestId: requestId,
              signal,
              timeout: Math.min(remainingMs, DIALOG_TIMEOUT_MS),
            }
          );
          if (answer.action === 'decline') decision = 'deny';
          if (
            answer.action === 'accept' &&
            answer.content &&
            Object.keys(answer.content).length === 1
          ) {
            if (answer.content.decision === 'Approve') decision = 'approve';
            if (answer.content.decision === 'Deny') decision = 'deny';
          }
        } catch {
          // A closed or unavailable dialog leaves the request open in the Dashboard.
        }
        const status = await postDecision(config, operationId, token, decision, startedAt, signal);
        return {
          status,
          showDialogTip:
            status === 'waiting' &&
            /^codex(?:$|[\s_-])/i.test(this.server.getClientVersion()?.name ?? ''),
        };
      },
    };
  }

  async decideCard(
    config: Config,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<DecisionStatus> {
    const { token, decision } = args;
    if (typeof token !== 'string' || (decision !== 'approve' && decision !== 'deny'))
      return 'unavailable';
    const pending = this.cards.get(token);
    if (!pending || pending.config !== config) return 'unavailable';
    this.cards.delete(token);
    if (pending.expiresAt <= Date.now()) return 'expired';
    return postDecision(config, pending.operationId, token, decision, pending.startedAt, signal);
  }
}

export const APPROVAL_CARD_RESOURCE = {
  uri: APPROVAL_CARD_URI,
  mimeType: APP_MIME_TYPE,
  _meta: { ui: { csp: {} } },
  text: `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>MainWP approval</title>
<style>
  :root { color-scheme: light dark; font: 14px/1.5 system-ui, sans-serif; }
  body { margin: 0; }
  main { padding: 12px; overflow-wrap: anywhere; }
  h1 { font-size: 1.15rem; margin: 0; }
  ul { padding-inline-start: 1.4em; }
  pre { background: Canvas; border: 1px solid GrayText; border-radius: 6px; padding: 8px;
        max-height: 12em; overflow: auto; white-space: pre-wrap; }
  nav { display: flex; flex-wrap: wrap; gap: 8px; }
  button { font: inherit; padding: 6px 12px; cursor: pointer; }
  #approve:enabled { background: AccentColor; color: AccentColorText; border-color: transparent; }
</style>
<main hidden>
  <h1>Review this change</h1>
  <ul id="sites" aria-label="Sites"></ul>
  <pre id="change" tabindex="0" aria-label="Requested change"></pre>
  <p id="scope"></p>
  <nav aria-label="Approval actions">
    <button id="approve">Approve</button><button id="deny">Deny</button>
    <button id="open">Open in Dashboard</button>
  </nav>
  <p id="status" role="status">Waiting for your decision.</p>
</main>
<script>
  const main = document.querySelector('main');
  const byId = id => document.getElementById(id);
  const pending = new Map();
  let nextId = 0;
  let card;
  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.style.colorScheme = theme;
  }
  function send(method, params, id) {
    window.parent.postMessage({ jsonrpc: '2.0', method, params, ...(id === undefined ? {} : { id }) }, '*');
  }
  function request(method, params) {
    const id = ++nextId;
    return new Promise(resolve => {
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, 30000);
      pending.set(id, result => { clearTimeout(timer); resolve(result); });
      send(method, params, id);
    });
  }
  new ResizeObserver(() => send('ui/notifications/size-changed', {
    height: main.hidden ? 0 : main.getBoundingClientRect().height
  })).observe(main);
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (pending.has(message.id)) {
      const resolve = pending.get(message.id);
      pending.delete(message.id);
      resolve(message.result);
    }
    if (message.method === 'ui/notifications/host-context-changed') applyTheme(message.params?.theme);
    if (message.method !== 'ui/notifications/tool-result' || card) return;
    card = message.params?._meta?.mainwpApproval;
    if (!card || !Array.isArray(card.sites)) return;
    for (const name of card.sites) {
      const item = document.createElement('li');
      item.textContent = name;
      byId('sites').append(item);
    }
    byId('change').textContent = card.change;
    byId('scope').textContent = card.scopeNote;
    main.hidden = false;
  });
  byId('open').onclick = () => request('ui/open-link', { url: card.dashboardUrl });
  async function decide(decision) {
    byId('approve').disabled = byId('deny').disabled = true;
    byId('status').textContent = 'Saving your decision…';
    const result = await request('tools/call', { name: 'decide_request', arguments: { token: card.token, decision } });
    const status = result?._meta?.mainwpApprovalStatus;
    const messages = {
      approved: 'Approved. Send the message if your app asks you to continue.',
      denied: 'Denied. Nothing ran.',
      changed: 'This request changed. Open it in the Dashboard to review it again.',
      already_decided: 'This request was already decided.',
      expired: 'This request expired.',
      waiting: 'This request is still waiting. Open it in the Dashboard to decide.',
    };
    byId('status').textContent = messages[status] ?? 'Open in Dashboard to check the request.';
    if (status === 'approved' || status === 'denied') {
      await request('ui/message', { role: 'user', content: [{ type: 'text', text: status === 'approved'
        ? 'I approved the MainWP request. Continue with its operation ID.'
        : 'I denied the MainWP request.' }] });
    }
  }
  byId('approve').onclick = () => decide('approve');
  byId('deny').onclick = () => decide('deny');
  request('ui/initialize', {
    protocolVersion: '2026-01-26', appInfo: { name: 'MainWP approval', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] }
  }).then(result => {
    if (!result) return;
    applyTheme(result.hostContext?.theme);
    send('ui/notifications/initialized', {});
  });
</script>
</html>`,
};
