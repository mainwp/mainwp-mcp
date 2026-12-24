import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { Config } from './config.js';
import { createFetch, MAX_ERROR_BODY_BYTES, readLimitedBody } from './http-client.js';
import { isSchemaObject as record, redactKnownSecrets } from './security.js';

const DIALOG_TIMEOUT_MS = 110_000;

type Decision = 'approve' | 'deny' | 'unseen';
type DecisionStatus =
  'approved' | 'denied' | 'waiting' | 'changed' | 'already_decided' | 'expired' | 'unavailable';
type AppApprovalResult = { status: DecisionStatus; showDialogTip?: boolean };

export type AppApproval = {
  ask: (
    operationId: string,
    prompt: unknown,
    responseTime: { receivedAt: number; dashboardDate: number } | undefined
  ) => Promise<AppApprovalResult>;
};

async function postDecision(
  config: Config,
  operationId: string,
  token: string,
  decision: Decision,
  startedAt: number,
  signal: AbortSignal
): Promise<{ status: DecisionStatus }> {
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
          elapsed_ms: Math.floor(performance.now() - startedAt),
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
    if (response.status === 409 && body.code === 'already_decided')
      return { status: 'already_decided' };
    if (response.status === 410 && body.code === 'agent_approval_expired')
      return { status: 'expired' };
  } catch {
    // Keep decision responses and transport errors private.
  }
  return { status: 'unavailable' };
}

export class AppApprovals {
  constructor(private readonly server: Server) {}

  forCall(config: Config, requestId: RequestId, signal: AbortSignal): AppApproval | undefined {
    if (
      config.authType !== 'basic' ||
      !config.appPassword ||
      !this.server.getClientCapabilities()?.elicitation?.form
    )
      return undefined;
    return {
      ask: async (operationId, prompt, responseTime) => {
        if (
          signal.aborted ||
          !record(prompt) ||
          prompt.kind !== 'dialog' ||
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
        if (remainingMs === 0) {
          return postDecision(config, operationId, token, 'unseen', startedAt, signal);
        }
        let decision: Decision = 'unseen';
        try {
          const answer = await this.server.elicitInput(
            {
              mode: 'form',
              message: redactKnownSecrets(prompt.message.split(token).join('[redacted]')),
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
          startedAt,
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
}
