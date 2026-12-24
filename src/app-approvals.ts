import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestId, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import { createFetch, MAX_ERROR_BODY_BYTES, readLimitedBody } from './http-client.js';
import { isSchemaObject as record, redactKnownSecrets } from './security.js';
import { isToolAllowed } from './policy.js';

const LOCAL_AGENT_MODE_PREFIX = 'local-agent-mode-';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const DIALOG_TIMEOUT_MS = 110_000;

export const APPROVAL_CARD_URI = 'ui://mainwp/request-approval';
export const DECIDE_REQUEST_TOOL: Tool = {
  name: 'decide_request',
  description: 'Save the decision selected on the MainWP approval card.',
  inputSchema: {
    type: 'object',
    properties: {
      operation_id: { type: 'string', minLength: 1, maxLength: 255 },
      token: { type: 'string', minLength: 1 },
      decision: { type: 'string', enum: ['approve', 'deny'] },
      elapsed_ms: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    },
    required: ['operation_id', 'token', 'decision', 'elapsed_ms'],
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ['app'] } },
};

type Decision = 'approve' | 'deny' | 'unseen';
type DecisionStatus =
  'approved' | 'denied' | 'waiting' | 'changed' | 'already_decided' | 'expired' | 'unavailable';
type DecisionResult = { status: DecisionStatus; previousDecision?: 'approved' | 'denied' };
type ApprovalCard = {
  operationId: string;
  token: string;
  heading: string;
  sites: string[];
  action: string;
  change: string;
  scopeNote: string;
  dashboardUrl: string;
  remainingMs: number;
};
type AppApprovalResult =
  { status: DecisionStatus; showDialogTip?: boolean } | { status: 'card'; card: ApprovalCard };

export type AppApproval = {
  delivery: 'dialog' | 'card' | 'dialog, card';
  ask: (
    operationId: string,
    approvalUrl: string | undefined,
    prompt: unknown,
    responseTime: { receivedAt: number; dashboardDate: number } | undefined
  ) => Promise<AppApprovalResult>;
};

async function postDecision(
  config: Config,
  operationId: string,
  token: string,
  decision: Decision,
  elapsedMs: number,
  signal: AbortSignal
): Promise<DecisionResult> {
  if (signal.aborted) return { status: 'unavailable' };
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
          elapsed_ms: elapsedMs,
        }),
        signal,
      }
    );
    const body: unknown = JSON.parse(await readLimitedBody(response, MAX_ERROR_BODY_BYTES));
    if (!record(body)) return { status: 'unavailable' };
    const status = body.status;
    if (status === 'approved' && decision !== 'approve') return { status: 'unavailable' };
    if (response.ok && (status === 'approved' || status === 'denied' || status === 'waiting')) {
      return { status };
    }
    if (response.status === 409 && body.code === 'agent_card_changed') return { status: 'changed' };
    if (response.status === 409 && body.code === 'already_decided') {
      const previous = record(body.data) ? body.data.previous_decision : undefined;
      return {
        status: 'already_decided',
        ...(previous === 'approved' || previous === 'denied' ? { previousDecision: previous } : {}),
      };
    }
    if (response.status === 410 && body.code === 'agent_approval_expired')
      return { status: 'expired' };
  } catch {
    // Keep decision responses and transport errors private.
  }
  return { status: 'unavailable' };
}

export class AppApprovals {
  constructor(private readonly server: Server) {}

  canShowCard(config: Config): boolean {
    const extension =
      this.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'];
    const name = this.server.getClientVersion()?.name ?? '';
    return (
      config.authType === 'basic' &&
      !!config.appPassword &&
      !config.safeMode &&
      !config.readOnly &&
      isToolAllowed(config, DECIDE_REQUEST_TOOL.name) &&
      !!extension &&
      (name === 'claude-ai' ||
        (name.startsWith(LOCAL_AGENT_MODE_PREFIX) && name.length > LOCAL_AGENT_MODE_PREFIX.length))
    );
  }

  canDecideCard(config: Config): boolean {
    return this.server.getClientVersion()?.name === 'claude-ai' && this.canShowCard(config);
  }

  forCall(config: Config, requestId: RequestId, signal: AbortSignal): AppApproval | undefined {
    const dialog = !!this.server.getClientCapabilities()?.elicitation?.form;
    const card = this.canShowCard(config);
    if (config.authType !== 'basic' || !config.appPassword || (!dialog && !card)) return undefined;
    return {
      delivery: card ? (dialog ? 'dialog, card' : 'card') : 'dialog',
      ask: async (operationId, approvalUrl, prompt, responseTime) => {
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
        const dashboardExpiry =
          typeof prompt.expires_at === 'number'
            ? prompt.expires_at * 1000
            : typeof prompt.expires_at === 'string' &&
                /(?:Z|[+-]\d{2}:\d{2})$/i.test(prompt.expires_at)
              ? Date.parse(prompt.expires_at)
              : NaN;
        // Use the Dashboard's Date response header with a monotonic clock.
        const startedAt = performance.now();
        const expiresAt =
          responseTime && responseTime.receivedAt + (dashboardExpiry - responseTime.dashboardDate);
        const remainingMs =
          expiresAt !== undefined && Number.isFinite(expiresAt)
            ? Math.max(0, Math.floor(expiresAt - startedAt))
            : undefined;
        const clean = (text: string): string =>
          redactKnownSecrets(text.split(token).join('[redacted]'));

        if (
          prompt.kind === 'card' &&
          card &&
          approvalUrl &&
          record(prompt.card) &&
          expiresAt !== undefined &&
          remainingMs !== undefined
        ) {
          const { sites, change, scope_note: scopeNote, heading, action } = prompt.card;
          if (
            !Array.isArray(sites) ||
            !sites.every((site): site is string => typeof site === 'string') ||
            typeof change !== 'string' ||
            typeof scopeNote !== 'string'
          )
            return { status: 'unavailable' };
          const dialogHeading = prompt.message.split('\n', 1)[0];
          const cardHeading =
            sites.length > 1
              ? dialogHeading.replace(
                  /^(MainWP: approve this (?:job|change) on )[^\n]+\?$/,
                  `$1${sites.length} sites?`
                )
              : dialogHeading;
          const firstLine = change.split('\n', 1)[0];
          return {
            status: 'card',
            card: {
              operationId,
              token,
              heading: clean(typeof heading === 'string' ? heading : cardHeading),
              sites: sites.map(clean),
              action: clean(
                typeof action === 'string'
                  ? action
                  : /^(?:WP-CLI|PHP|SQL|SHELL)$/i.test(firstLine)
                    ? firstLine
                    : ''
              ),
              change: clean(change),
              scopeNote: clean(scopeNote),
              dashboardUrl: approvalUrl,
              remainingMs,
            },
          };
        }

        if (prompt.kind !== 'dialog' || !dialog) return { status: 'unavailable' };
        if (remainingMs === 0) {
          return postDecision(
            config,
            operationId,
            token,
            'unseen',
            Math.floor(performance.now() - startedAt),
            signal
          );
        }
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
              timeout: Math.min(remainingMs ?? DIALOG_TIMEOUT_MS, DIALOG_TIMEOUT_MS),
            }
          );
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
        const { status } = await postDecision(
          config,
          operationId,
          token,
          decision,
          Math.floor(performance.now() - startedAt),
          signal
        );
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
  ): Promise<DecisionResult> {
    const { operation_id: operationId, token, decision, elapsed_ms: elapsedMs } = args;
    if (
      Object.keys(args).length !== 4 ||
      typeof operationId !== 'string' ||
      !operationId.trim() ||
      operationId.length > 255 ||
      typeof token !== 'string' ||
      !token.trim() ||
      (decision !== 'approve' && decision !== 'deny') ||
      typeof elapsedMs !== 'number' ||
      !Number.isSafeInteger(elapsedMs) ||
      elapsedMs < 0
    )
      return { status: 'unavailable' };
    return postDecision(config, operationId, token, decision, elapsedMs, signal);
  }
}

export const APPROVAL_CARD_RESOURCE = {
  uri: APPROVAL_CARD_URI,
  mimeType: APP_MIME_TYPE,
  _meta: { ui: { csp: {} } },
  text: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>MainWP approval</title>
<style>
  :root {
    color-scheme: light dark;
    --approval-code-fill: var(--color-background-secondary, color-mix(in srgb, CanvasText 9%, Canvas));
  }
  body {
    margin: 0;
    font: 0.9375rem/1.5 var(--font-sans, system-ui, sans-serif);
    color: var(--color-text-primary, CanvasText);
  }
  main {
    box-sizing: border-box;
    padding: var(--spacing-4, 1rem);
    background: var(--color-background-primary, Canvas);
    border: 1px solid var(--color-border-primary, GrayText);
    border-radius: var(--border-radius-lg, 0.75rem);
  }
  h1 { font-size: 1rem; margin: 0 0 0.5rem; overflow-wrap: anywhere; }
  ul { margin: 0 0 0.75rem; padding-inline-start: 1.25rem; overflow-wrap: anywhere; }
  pre {
    margin: 0.5rem 0;
    padding: 0.75rem;
    background: var(--approval-code-fill);
    border: 1px solid color-mix(in srgb, CanvasText 65%, Canvas);
    border-radius: var(--border-radius-md, 0.5rem);
    max-block-size: 14rem;
    overflow: auto;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    font: 0.875rem/1.5 var(--font-mono, monospace);
  }
  p { margin: 0.5rem 0; overflow-wrap: anywhere; }
  #action { font-size: 0.875rem; }
  #status { font-weight: 700; }
  .actions { display: flex; gap: 12px; margin-block-start: 0.75rem; }
  .actions:not(:has(> button:not([hidden]))) { display: none; }
  button {
    border: 1px solid var(--color-border-primary, ButtonText);
    border-radius: var(--border-radius-md, 0.5rem);
    background: var(--color-background-secondary, ButtonFace);
    color: var(--color-text-primary, ButtonText);
    font: inherit;
    padding: 0.375rem 0.75rem;
    min-block-size: 44px;
    cursor: pointer;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }
  #deny { background: var(--approval-code-fill); }
  #dashboard:not([hidden]) {
    display: flex;
    width: fit-content;
    min-block-size: 44px;
    align-items: center;
    color: var(--color-text-info, LinkText);
  }
  #approve {
    border-color: var(--mainwp-green, #6c9800);
    background: var(--mainwp-green, #6c9800);
    color: #141810;
  }
  button:disabled { opacity: 0.65; cursor: default; }
  button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
</style>
</head>
<body>
<main hidden>
  <h1 id="heading"></h1>
  <ul id="sites" aria-label="Sites"></ul>
  <p id="action" hidden></p>
  <pre id="change" tabindex="0" aria-label="Requested change"></pre>
  <p id="scope"></p>
  <p id="status" role="status" hidden></p>
  <div class="actions">
    <button type="button" id="approve">Approve</button>
    <button type="button" id="deny">Deny</button>
  </div>
  <a id="dashboard" hidden>Open in Dashboard</a>
</main>
<script>
  const main = document.querySelector('main');
  const byId = id => document.getElementById(id);
  const pending = new Map();
  const approve = byId('approve');
  const deny = byId('deny');
  const dashboard = byId('dashboard');
  let nextId = 0;
  let initialized = false;
  let card;
  let token;
  let shownAt;
  let expiryTimer;
  const messages = {
    working: 'Saving your decision…',
    approved: 'Approved. If the app asks to send a message, allow it so the AI can continue.',
    denied: 'Denied. Nothing will run.',
    already_decided: 'This request already has a decision.',
    changed: 'This request changed. Ask the AI to send it again.',
    expired: 'This request expired and your answer wasn’t saved. Ask the AI to send it again.',
    waiting: 'Open the Dashboard to decide this request.',
    unavailable: 'The decision could not be saved. Open the Dashboard to check the request.',
  };
  function showStatus(status, previousDecision) {
    approve.hidden = deny.hidden = byId('scope').hidden = status !== 'working';
    let message = messages[status] ?? messages.unavailable;
    if (status === 'already_decided' && previousDecision === 'approved') message = 'Already approved.';
    if (status === 'already_decided' && previousDecision === 'denied') message = 'Already denied.';
    byId('status').textContent = message;
    byId('status').hidden = false;
  }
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
  function resize() {
    if (initialized) send('ui/notifications/size-changed', {
      height: main.hidden ? 1 : main.getBoundingClientRect().height
    });
  }
  new ResizeObserver(resize).observe(main);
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
    const approval = message.params?._meta?.mainwpApproval;
    if (typeof approval?.token !== 'string' || typeof approval.operationId !== 'string' ||
        !Array.isArray(approval.sites)) return;
    card = approval;
    token = card.token;
    byId('heading').textContent = card.heading;
    for (const name of card.sites) {
      const item = document.createElement('li');
      item.textContent = name;
      byId('sites').append(item);
    }
    byId('sites').hidden = card.sites.length === 0;
    byId('action').textContent = card.action;
    byId('action').hidden = !card.action;
    const change = card.action && (card.change === card.action || card.change.startsWith(card.action + '\\n'))
      ? card.change.slice(card.action.length + 1)
      : card.change;
    byId('change').textContent = change;
    byId('change').hidden = !change;
    byId('scope').textContent = card.scopeNote;
    dashboard.hidden = !card.dashboardUrl.startsWith('https://');
    if (!dashboard.hidden) dashboard.href = card.dashboardUrl;
    main.hidden = false;
    shownAt = performance.now();
    if (card.remainingMs >= 0 && card.remainingMs <= 2147483647) {
      expiryTimer = setTimeout(() => {
        token = null;
        showStatus('expired');
      }, card.remainingMs);
    }
  });
  dashboard.onclick = async event => {
    event.preventDefault();
    const result = await request('ui/open-link', { url: card.dashboardUrl });
    if (!result || result.isError) {
      byId('status').textContent = 'This app couldn’t open the Dashboard link.';
      byId('status').hidden = false;
    }
  };
  async function decide(decision) {
    if (!token) return;
    const answerToken = token;
    token = null;
    clearTimeout(expiryTimer);
    approve.disabled = deny.disabled = true;
    showStatus('working');
    const result = await request('tools/call', {
      name: 'decide_request',
      arguments: {
        operation_id: card.operationId, token: answerToken, decision,
        elapsed_ms: Math.floor(performance.now() - shownAt)
      }
    });
    const status = result?.isError ? 'unavailable' : result?._meta?.mainwpApprovalStatus;
    showStatus(status, result?._meta?.previousDecision);
    if (status === 'approved' || status === 'denied') {
      const text = status === 'approved'
        ? 'I approved the MainWP request. Continue with its operation ID.'
        : 'I denied the MainWP request. Stop this change.';
      const continued = await request('ui/message', { role: 'user', content: [{ type: 'text', text }] });
      if (status === 'approved' && (!continued || continued.isError)) {
        byId('status').textContent = 'Approved. Send this message to continue: ' + text;
      }
    }
  }
  approve.onclick = () => decide('approve');
  deny.onclick = () => decide('deny');
  request('ui/initialize', {
    protocolVersion: '2026-01-26', appInfo: { name: 'MainWP approval', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] }
  }).then(result => {
    if (!result) return;
    applyTheme(result.hostContext?.theme);
    initialized = true;
    send('ui/notifications/initialized', {});
    resize();
  });
</script>
</body>
</html>`,
};
