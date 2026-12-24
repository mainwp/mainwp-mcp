/**
 * MCP Tool Conversion
 *
 * Converts MainWP Abilities to MCP Tool definitions and handles
 * tool execution by forwarding to the Abilities API.
 */

import crypto from 'crypto';
import { Tool, TextContent } from '@modelcontextprotocol/sdk/types.js';
import {
  Ability,
  AbilityAnnotations,
  fetchAbilities,
  executeAbility,
  getAbilityByToolName,
  configIdentityHash,
} from './abilities.js';
import { Config, formatJson, getAbilitiesApiUrl } from './config.js';
import { validateInput, sanitizeError, isSchemaObject } from './security.js';
import {
  MCP_ERROR_CODES,
  McpError,
  McpErrorFactory,
  formatErrorResponse,
  createHttpError,
  getErrorMessage,
  UpstreamHttpError,
  getHttpStatus,
} from './errors.js';
import { Logger, withRequestId, withSecretRedaction } from './logging.js';
import {
  trackSessionData,
  getSessionDataUsage,
  isNoOpError,
  NOOP_DESCRIPTIONS,
} from './session.js';
import { abilityToTool } from './tool-schema.js';
import { handleConfirmationFlow } from './confirmation.js';
import {
  decidePolicy,
  classifyDestructive,
  declaresUsableBooleanParam,
  isToolAllowed,
  pinnedConfirmationParams,
  resolveConfirmationParam,
  isDashboardGatedAbility,
  isUpdateAbility,
} from './policy.js';
import { buildSafeModeBlockedResponse, buildNoChangeResponse } from './confirmation-responses.js';
import { createWriteOnlyRedactor, type WriteOnlyRedactor } from './write-only.js';
import { withUpdatePlanSummary } from './update-plan.js';
import {
  AGENT_WRITE_TIMEOUT_TEXT,
  approvalPendingText,
  describeAgentResponse,
} from './agent-bridge.js';
import { abilityApprovals, RequestTimeoutError } from './http-client.js';
import { APPROVAL_CARD_URI, DECIDE_REQUEST_TOOL, type AppApproval } from './app-approvals.js';
import { safeWpErrorCode } from './credential-diagnostics.js';

const UPDATE_TIMEOUT_TEXT =
  'The server stopped waiting for the Dashboard, and the update may still be running. Assume it may have applied and re-read state before doing anything else.';

function redactResumeError(error: unknown, redactor: WriteOnlyRedactor): unknown {
  const status = getHttpStatus(error);
  if (!redactor.carriesWriteOnly || status === undefined) return error;
  const safeCode = (candidate: unknown): string | undefined => {
    const code = safeWpErrorCode(candidate);
    return code && !redactor.mentions(code) ? code : undefined;
  };
  const code = (isSchemaObject(error) && safeCode(error.code)) || String(status);
  const message = `Ability execution failed: ${code} (HTTP ${status}). The upstream message is withheld because this call carried write-only input.`;
  if (!(error instanceof UpstreamHttpError)) return createHttpError(status, code, message);
  const approval = redactor.deep(error.approval);
  return new UpstreamHttpError(
    status,
    code,
    message,
    safeCode(error.upstreamCode),
    safeCode(error.replacement),
    isSchemaObject(approval) ? approval : undefined
  );
}

/**
 * Options for tool execution
 */
export interface ExecuteToolOptions {
  /** AbortSignal for cancellation support */
  signal?: AbortSignal;
  approval?: AppApproval;
  /**
   * Internal: set by preview_change_v1. The call may only return a preview;
   * it never reaches the execution path.
   */
  previewOnly?: boolean;
}

export const PREVIEW_TOOL_NAME = 'preview_change_v1';

/**
 * Preview for tools that need the user's confirmation. Apps that prompt
 * before every call to a tool not marked read-only would otherwise ask the
 * user to allow a preview that changes nothing. It runs the preview step of a
 * confirm: true call, and only the named tool can redeem the token it issues,
 * with user_confirmed: true and the same arguments.
 */
const PREVIEW_TOOL: Tool = {
  name: PREVIEW_TOOL_NAME,
  description:
    "Preview a change that needs the user's confirmation. Use it instead of calling that tool with confirm: true or dry_run: true. Pass the tool name and the arguments you intend to use. Read-only. Follow the reply to confirm the change.",
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string', description: 'Name of the tool to preview.' },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'Arguments for that tool, as you would send them.',
      },
    },
    required: ['tool_name', 'arguments'],
    additionalProperties: false,
  },
  annotations: {
    title: 'Preview a change',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

/** Whether calls to this ability go through this server's confirmation flow. */
function usesChatConfirmation(config: Config, ability: Ability, toolName: string): boolean {
  const annotations = ability.meta?.annotations;
  return (
    decidePolicy(config, toolName, classifyDestructive(annotations), ability.name, annotations) ===
      'needs-confirmation' && resolveConfirmationParam(ability.input_schema) !== undefined
  );
}

/**
 * Result of a tool call, matching the MCP CallToolResult shape.
 * `isError: true` marks failed calls (unknown tool, validation failure,
 * execution failure, confirmation rejection) so clients can branch on it.
 * A type alias (not interface) so it gets an implicit index signature and
 * stays assignable to the SDK's CallToolResult handler return type.
 */
export type ToolCallResult = {
  content: TextContent[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

/**
 * Cached tool list to avoid re-converting abilities on every ListTools call.
 *
 * This is the second tier of a two-tier cache and deliberately uses a
 * different invalidation model than abilities.ts:
 * - abilities.ts owns the SOURCE cache: TTL + namespace signature, with
 *   stale-serving on upstream failures.
 * - this is a pure derivation memo: abilities → tools is deterministic given
 *   the config, so it's keyed on the abilities array identity (fetchAbilities
 *   returns the same array while its cache is valid) plus a fingerprint of
 *   the config fields that affect conversion. No TTL or staleness concept
 *   needed — freshness is entirely the source cache's problem.
 */
let cachedTools: Tool[] | null = null;
let cachedToolsAbilitiesRef: Ability[] | null = null;
let cachedToolsFingerprint: string | null = null;

/**
 * Clear the cached tool list (for testing).
 * @internal
 */
export function clearToolsCache(): void {
  cachedTools = null;
  cachedToolsAbilitiesRef = null;
  cachedToolsFingerprint = null;
}

// Re-exported for existing consumers; the implementation lives in the pure
// policy gate (policy.ts), the single policy authority for every surface.
export { isToolAllowed };

/**
 * Fetch all MainWP abilities and convert them to MCP tools
 *
 * Applies optional filtering based on config:
 * - allowedTools: If set, only include tools in this list
 * - blockedTools: If set, exclude tools in this list
 *
 * Caches the converted tool list by abilities array reference and config
 * fingerprint. fetchAbilities() returns the same cached array while valid,
 * so reference equality is a reliable cache key.
 *
 * @param config - Server configuration
 * @param logger - Optional structured logger for filtering/verbosity messages
 * @param approvalCard - Whether the client supports the MainWP approval card
 */
export async function getTools(
  config: Config,
  logger?: Logger,
  approvalCard = false
): Promise<Tool[]> {
  const abilities = await fetchAbilities(config, false, logger);
  // JSON.stringify (not delimiter-joining) so a tool or namespace name
  // containing the delimiter could never produce a colliding fingerprint
  const fingerprint = JSON.stringify([
    config.schemaVerbosity,
    config.readOnly,
    config.safeMode,
    config.requireUserConfirmation,
    config.allowedTools ?? [],
    config.blockedTools ?? [],
    config.abilityNamespaces,
    approvalCard,
  ]);

  if (
    cachedTools &&
    abilities === cachedToolsAbilitiesRef &&
    fingerprint === cachedToolsFingerprint
  ) {
    return cachedTools;
  }

  const primaryNamespace = config.abilityNamespaces[0];
  let tools = abilities
    .map(ability => {
      const tool = abilityToTool(ability, primaryNamespace, config.schemaVerbosity);
      return approvalCard && isDashboardGatedAbility(ability.name)
        ? { ...tool, _meta: { ...tool._meta, ui: { resourceUri: APPROVAL_CARD_URI } } }
        : tool;
    })
    .filter(tool => tool.name !== DECIDE_REQUEST_TOOL.name);
  const originalCount = tools.length;

  // Apply allowlist filter (whitelist)
  let previewable = false;
  tools = tools.filter((tool, index) => {
    const listed =
      decidePolicy(config, tool.name, false, undefined, abilities[index].meta?.annotations) ===
      'allow';
    if (listed && usesChatConfirmation(config, abilities[index], tool.name)) previewable = true;
    return listed;
  });

  // Log if tools were filtered
  if (tools.length !== originalCount && logger) {
    const allowedCount = config.allowedTools?.length ?? 'all';
    const blockedCount = config.blockedTools?.length ?? 0;
    logger.info('Tool filtering applied', {
      originalCount,
      filteredCount: tools.length,
      allowedCount,
      blockedCount,
    });
  }

  // Log when non-default schema verbosity is active
  if (config.schemaVerbosity !== 'standard' && logger) {
    logger.info('Schema verbosity mode active', {
      verbosity: config.schemaVerbosity,
      note: 'Uses minimal descriptions to reduce token usage',
    });
  }

  // Listed only when a listed tool can use it and no ability already has the name.
  if (
    previewable &&
    isToolAllowed(config, PREVIEW_TOOL_NAME) &&
    !tools.some(tool => tool.name === PREVIEW_TOOL_NAME)
  ) {
    tools.push(PREVIEW_TOOL);
  }

  cachedTools = tools;
  cachedToolsAbilitiesRef = abilities;
  cachedToolsFingerprint = fingerprint;
  return tools;
}

/**
 * Run preview_change_v1: the named tool's first confirmation step, with any
 * confirmation fields the caller sent removed so it can only preview.
 */
async function previewChange(
  config: Config,
  args: Record<string, unknown>,
  logger: Logger,
  options?: ExecuteToolOptions
): Promise<ToolCallResult> {
  const target = args.tool_name;
  const targetArgs = args.arguments;
  if (
    typeof target !== 'string' ||
    target === PREVIEW_TOOL_NAME ||
    targetArgs === null ||
    typeof targetArgs !== 'object' ||
    Array.isArray(targetArgs)
  ) {
    return {
      content: [{ type: 'text', text: 'Pass a tool name and an arguments object.' }],
      isError: true,
    };
  }
  const {
    user_confirmed: _userConfirmed,
    confirmation_token: _confirmationToken,
    dry_run: _dryRun,
    ...previewArgs
  } = targetArgs as Record<string, unknown>;
  const ability = isToolAllowed(config, target)
    ? await getAbilityByToolName(config, target, logger)
    : undefined;
  const confirmationParam = ability ? resolveConfirmationParam(ability.input_schema) : undefined;
  if (confirmationParam !== undefined) previewArgs[confirmationParam] = true;
  return executeTool(config, target, previewArgs, logger, { ...options, previewOnly: true });
}

/**
 * Execute an MCP tool call by forwarding to the corresponding ability
 */
export async function executeTool(
  config: Config,
  toolName: string,
  args: Record<string, unknown>,
  logger: Logger,
  options?: ExecuteToolOptions
): Promise<ToolCallResult> {
  const startTime = performance.now();
  const hasArguments = Object.keys(args).length > 0;
  const requestId = crypto.randomUUID();

  // Create a child logger that includes requestId in every log entry
  // for end-to-end tracing of this tool call through retry and API execution
  const reqLogger = withRequestId(logger, requestId);
  let callLogger = reqLogger;
  let writeOnlyRedactor: WriteOnlyRedactor | undefined;

  // SECURITY: Only log metadata (toolName, hasArguments boolean), never log actual
  // argument values or response content as they may contain sensitive data.
  reqLogger.debug('Tool execution started', { toolName, hasArguments });

  let abilityName: string | undefined;
  let annotations: AbilityAnnotations | undefined;
  // Set once the executing call is known to carry a write, not a dry run.
  let writeSent = false;
  let appApproval: Awaited<ReturnType<AppApproval['ask']>> | undefined;
  let dialogApproval: { operationId: string; approvalUrl?: string } | undefined;

  try {
    // Check for cancellation before starting
    if (options?.signal?.aborted) {
      throw McpErrorFactory.cancelled();
    }

    // Policy gate, listing stage: runs before ability resolution so a blocked
    // tool is indistinguishable from a nonexistent one (no ability-name leak).
    if (!isToolAllowed(config, toolName)) {
      throw McpErrorFactory.permissionDenied(`Tool is not allowed: ${toolName}`);
    }

    if (
      toolName === PREVIEW_TOOL_NAME &&
      !options?.previewOnly &&
      !(await getAbilityByToolName(config, toolName, reqLogger))
    ) {
      return await previewChange(config, args, logger, options);
    }

    // Resolve tool name → ability via the cache reverse index built during
    // fetchAbilities. This handles both primary-namespace (unprefixed) tools
    // and prefixed `{ns}__tool` names from non-primary namespaces.
    const ability =
      toolName === DECIDE_REQUEST_TOOL.name
        ? undefined
        : await getAbilityByToolName(config, toolName, reqLogger);
    if (!ability) {
      // Under read-only access an unknown tool gets the same error as a hidden
      // one, so the error doesn't reveal which hidden tools exist.
      if (config.readOnly) {
        throw McpErrorFactory.permissionDenied(`Tool is not allowed: ${toolName}`);
      }
      throw McpErrorFactory.toolNotFound(toolName);
    }
    const policyDecision = decidePolicy(
      config,
      toolName,
      false,
      undefined,
      ability.meta?.annotations
    );
    if (policyDecision === 'blocked-by-policy') {
      throw McpErrorFactory.permissionDenied(`Tool is not allowed: ${toolName}`);
    }
    abilityName = ability.name;

    // Validate against the schema of this same ability object, which is what
    // executeAbility runs below, so the declared limits and the executed
    // ability cannot come from different fetches.
    validateInput(args, ability.input_schema);
    writeOnlyRedactor = createWriteOnlyRedactor(ability.input_schema, args);
    callLogger = withSecretRedaction(reqLogger, writeOnlyRedactor.text);

    const ctx = { tool: toolName, ability: abilityName };

    // Default-deny: treat missing annotations as destructive (fail-closed)
    annotations = ability.meta?.annotations;
    const isDestructive = classifyDestructive(annotations);
    let effectiveArgs = args;

    // Always warn when annotations are missing — abilities without annotations
    // are treated as destructive and require confirmation as a safety default
    if (!annotations || typeof annotations.destructive !== 'boolean') {
      callLogger.warning('Ability missing destructive annotation, defaulting to destructive', {
        toolName,
        abilityName,
        hasAnnotations: !!annotations,
      });
    }

    // Audit: fires for every destructive request, including ones safe mode
    // blocks below. The matching "executed" event lives in executeAbility;
    // grep "AUDIT:" for the full trail.
    if (isDestructive) {
      callLogger.info('AUDIT: destructive operation requested', {
        toolName,
        abilityName,
        safeMode: config.safeMode,
      });
    }

    // Policy gate, execution stage: with destructiveness resolved, the gate
    // decides safe-mode blocking and confirmation routing. The executor only
    // acts on the decision; precedence lives in decidePolicy.
    const decision = decidePolicy(config, toolName, isDestructive, abilityName, annotations);

    if (config.safeMode) {
      // Always strip confirm parameter in safe mode (defensive approach)
      if ('confirm' in args) {
        // The supplied value is not logged: it is caller input, and a number
        // passes the writeOnly log redaction, which matches strings.
        const { confirm: _confirm, ...safeArgs } = args;
        effectiveArgs = safeArgs;
        callLogger.info('Stripped confirm parameter in safe mode', { toolName });
      }
      // Every pinned confirm_*, not only the resolved one: a schema that
      // declares confirm next to a pinned confirm_* resolves to no channel.
      for (const confirmationParam of pinnedConfirmationParams(ability.input_schema)) {
        if (confirmationParam in effectiveArgs) {
          const { [confirmationParam]: _confirmation, ...safeArgs } = effectiveArgs;
          effectiveArgs = safeArgs;
          callLogger.info('Stripped confirmation parameter in safe mode', {
            toolName,
            confirmationParam,
          });
        }
      }
    }

    // Note: Safe-mode early-return responses are intentionally excluded from
    // sessionDataBytes tracking. The session data limit is designed to prevent
    // runaway API responses, not small fixed-size local error messages.
    // An update tool may still preview. Dashboard 6.5 returns the plan for
    // dry_run: true without contacting a child site, and rejects dry_run with
    // confirm; stripping confirm above keeps the call a plain dry run.
    const safeModePreview =
      isUpdateAbility(abilityName) &&
      args.dry_run === true &&
      !Object.hasOwn(args, 'user_confirmed') &&
      declaresUsableBooleanParam(ability.input_schema?.properties, 'dry_run');
    if (decision === 'safe-mode-blocked' && !safeModePreview) {
      callLogger.warning('Change blocked by safe mode', { toolName, abilityName });
      return {
        content: [
          {
            type: 'text',
            text: formatJson(config, buildSafeModeBlockedResponse(ctx)),
          },
        ],
        isError: true,
      };
    }

    if (options?.previewOnly && decision !== 'needs-confirmation') {
      return {
        content: [
          {
            type: 'text',
            text: `${toolName} does not use chat confirmation. Call it directly and follow its reply.`,
          },
        ],
        isError: true,
      };
    }

    // user_confirmed and confirmation_token are this server's inputs, added to
    // the schema of every destructive tool with a confirm channel. The ability
    // never declared them, and one that rejects unknown keys fails the whole
    // call, so they are dropped from every upstream input, including calls
    // made with confirmation disabled. The confirmation flow reads them from
    // the original args.
    if (isDestructive && resolveConfirmationParam(ability.input_schema) !== undefined) {
      const {
        user_confirmed: _userConfirmed,
        confirmation_token: _confirmationToken,
        ...upstreamArgs
      } = effectiveArgs;
      effectiveArgs = upstreamArgs;
    }

    // Two-phase confirmation flow for destructive operations
    // Only applies when requireUserConfirmation is enabled and tool is destructive
    if (decision === 'needs-confirmation') {
      const confirmResult = await handleConfirmationFlow({
        config,
        ability,
        toolName,
        abilityName,
        args,
        effectiveArgs,
        logger: callLogger,
        signal: options?.signal,
        namedTool: options?.previewOnly,
      });

      if (confirmResult.action === 'respond') {
        return confirmResult.isError
          ? { content: confirmResult.response, isError: true }
          : { content: confirmResult.response };
      }
      if (options?.previewOnly) {
        throw McpErrorFactory.internal('A preview cannot run the change.');
      }
      effectiveArgs = confirmResult.effectiveArgs;
    }

    // Read dry_run the way the Dashboard's rest_sanitize_boolean does, so a
    // string "true" forwarded with confirmation off still counts as a dry run.
    const dryRun = effectiveArgs.dry_run;
    writeSent = !(
      dryRun === true ||
      (typeof dryRun === 'number' && dryRun !== 0) ||
      (typeof dryRun === 'string' && !['', '0', 'false'].includes(dryRun.toLowerCase()))
    );
    const run = (input: Record<string, unknown>) =>
      executeAbility(config, ability.name, input, callLogger, ability, options?.signal);
    const approval = options?.approval;
    const originalRedactor = writeOnlyRedactor;
    let approvedInDialog = false;
    const result = approval
      ? await abilityApprovals.run(
          {
            url: `${getAbilitiesApiUrl(config)}/abilities/${abilityName}/run`,
            delivery: approval.delivery,
          },
          async () => {
            try {
              return await run(effectiveArgs);
            } catch (error) {
              const exchange = abilityApprovals.getStore();
              const prompt = exchange?.prompt;
              if (
                prompt === undefined ||
                !writeSent ||
                !isDashboardGatedAbility(ability.name) ||
                !(error instanceof UpstreamHttpError) ||
                error.upstreamCode !== 'agent_approval_required'
              )
                throw error;

              const operationId = error.approval?.operation_id;
              if (typeof operationId !== 'string' || !operationId || operationId.length > 255)
                throw error;
              const approvalUrl = error.approval?.approval_url;
              appApproval = await approval.ask(
                operationId,
                typeof approvalUrl === 'string' ? approvalUrl : undefined,
                prompt,
                exchange?.responseTime
              );
              if (options?.signal?.aborted) throw McpErrorFactory.cancelled();
              if (appApproval.status !== 'approved') throw error;

              dialogApproval = {
                operationId,
                approvalUrl: typeof approvalUrl === 'string' ? approvalUrl : undefined,
              };
              appApproval = undefined;
              effectiveArgs = { operation_id: operationId };
              try {
                const resumedResult = originalRedactor.deep(await run(effectiveArgs));
                approvedInDialog = true;
                return resumedResult;
              } catch (resumeError) {
                throw redactResumeError(resumeError, originalRedactor);
              }
            }
          }
        )
      : await run(effectiveArgs);

    // Check for cancellation after execution
    if (options?.signal?.aborted) {
      throw McpErrorFactory.cancelled();
    }

    // Format the result as JSON for the AI to parse
    const formattedResult = formatJson(
      config,
      isDashboardGatedAbility(abilityName)
        ? describeAgentResponse(
            result,
            config,
            configIdentityHash(config),
            effectiveArgs.task_grant
          )
        : effectiveArgs.dry_run === true
          ? withUpdatePlanSummary(abilityName, result)
          : result
    );

    let responseBytes: number;
    try {
      responseBytes = trackSessionData(formattedResult, config, callLogger, 'for tool response');
    } catch (error) {
      const confirmedRequest = decision === 'needs-confirmation' && args.user_confirmed === true;
      const dashboardGatedRequest = isDashboardGatedAbility(abilityName);
      const resourceExhausted =
        error instanceof McpError && error.code === MCP_ERROR_CODES.RESOURCE_EXHAUSTED;
      if ((confirmedRequest || dashboardGatedRequest) && resourceExhausted) {
        throw McpErrorFactory.resourceExhausted(
          "The confirmed request received a successful upstream response, but its result was omitted because of the session limit. Verify the operation's state before retrying.",
          {
            execution_attempted: true,
            upstream_response_received: true,
            result_omitted: true,
          }
        );
      }
      throw error;
    }

    const content = [{ type: 'text' as const, text: formattedResult }];
    if (approvedInDialog) {
      const text = 'The user approved this MainWP request.';
      const { used, limit } = getSessionDataUsage(config);
      if (used + Buffer.byteLength(text, 'utf8') <= limit) {
        responseBytes += trackSessionData(text, config, callLogger, 'for approval response');
      }
      content.push({ type: 'text', text });
    }

    const durationMs = Math.round(performance.now() - startTime);
    callLogger.info('Tool execution succeeded', {
      toolName,
      success: true,
      durationMs,
      responseBytes,
      sessionDataBytes: getSessionDataUsage(config).used,
    });

    return { content };
  } catch (error) {
    if (
      isDashboardGatedAbility(abilityName) &&
      error instanceof UpstreamHttpError &&
      error.approval
    ) {
      describeAgentResponse(
        { code: error.upstreamCode, data: error.approval },
        config,
        configIdentityHash(config)
      );
      // A write waiting on Dashboard approval has not failed. Nothing ran, and
      // the client gets the link to approve and the operation ID to resume.
      if (error.upstreamCode === 'agent_approval_required') {
        const status = appApproval?.status;
        if (
          status === 'denied' ||
          status === 'changed' ||
          status === 'already_decided' ||
          status === 'expired'
        ) {
          const text = {
            denied: 'The user denied this MainWP request. Nothing ran in this call.',
            changed: 'This MainWP request changed. Ask the user to review it in the Dashboard.',
            already_decided:
              'This MainWP request was already decided. Check its status in the Dashboard.',
            expired: 'This MainWP approval request expired.',
          }[status];
          const link =
            status !== 'denied' && typeof error.approval.approval_url === 'string'
              ? `\nApproval link: ${error.approval.approval_url}`
              : '';
          const operation =
            (status === 'changed' || status === 'already_decided') &&
            typeof error.approval.operation_id === 'string'
              ? `\nOperation ID: ${error.approval.operation_id}`
              : '';
          const response = text + operation + link;
          trackSessionData(response, config, callLogger, 'for approval response');
          return { content: [{ type: 'text', text: response }] };
        }
        const card = appApproval?.status === 'card' ? appApproval.card : undefined;
        const fields = card
          ? {
              ...error.approval,
              instructions:
                'Ask the user to approve or deny in the MainWP card. Give them the Dashboard link as a fallback. ' +
                'Never open or approve the link yourself. ' +
                'Wait for the user to answer in the card or tell you they decided in the Dashboard before calling this tool again. ' +
                'After the user approves, call this tool with only an operation_id. If the user denies, stop.',
            }
          : error.approval;
        const pending = [
          ...(status === 'waiting'
            ? [
                'It looks like the approval dialog was closed or wasn’t shown. Use the Dashboard link.',
              ]
            : []),
          ...(appApproval && 'showDialogTip' in appApproval && appApproval.showDialogTip
            ? [
                'In Codex, enable `mcp_elicitations = true` in the granular approval settings to show dialogs.',
              ]
            : []),
          card
            ? [
                'This request is waiting for approval.',
                `Approval link: ${card.dashboardUrl}`,
                `Operation ID: ${card.operationId}`,
                fields.instructions,
              ].join('\n')
            : approvalPendingText(fields),
          formatJson(config, {
            status: 'approval_required',
            code: error.upstreamCode,
            ...fields,
          }),
        ];
        const responseBytes = trackSessionData(
          pending.join('\n'),
          config,
          callLogger,
          'for approval response'
        );
        callLogger.info('Tool execution awaiting Dashboard approval', {
          toolName,
          durationMs: Math.round(performance.now() - startTime),
          responseBytes,
          sessionDataBytes: getSessionDataUsage(config).used,
        });
        return {
          content: pending.map(text => ({ type: 'text', text })),
          ...(card ? { _meta: { mainwpApproval: card } } : {}),
        };
      }
      if (
        error.upstreamCode === 'agent_approval_decided' &&
        typeof error.approval.operation_id === 'string' &&
        error.approval.operation_id === args.operation_id
      ) {
        const text = formatJson(config, {
          status: 'approval_decided',
          code: error.upstreamCode,
          ...error.approval,
        });
        trackSessionData(text, config, callLogger, 'for approval response');
        return { content: [{ type: 'text', text }] };
      }
    }
    // The Dashboard and the site keep working after this server, or a proxy in
    // front of the Dashboard (504, or 524 from Cloudflare), stops waiting, so the
    // write may have gone through. A failure would invite a blind retry.
    const gatewayTimeout = [504, 524].includes(getHttpStatus(error) ?? 0);
    if (
      isDashboardGatedAbility(abilityName) &&
      (error instanceof RequestTimeoutError || gatewayTimeout)
    ) {
      callLogger.warning('Tool execution timed out; the outcome is unknown', {
        toolName,
        durationMs: Math.round(performance.now() - startTime),
      });
      const text = dialogApproval
        ? [
            AGENT_WRITE_TIMEOUT_TEXT,
            'The user approved this MainWP request. To continue it, call this tool again with only operation_id.',
            `Operation ID: ${dialogApproval.operationId}`,
            ...(dialogApproval.approvalUrl ? [`Approval link: ${dialogApproval.approvalUrl}`] : []),
          ].join('\n')
        : AGENT_WRITE_TIMEOUT_TEXT;
      return { content: [{ type: 'text', text }] };
    }
    // Same unknown outcome for updates, which keep running on the Dashboard
    // after the request is dropped. The error code is unchanged. A dry run
    // keeps the plain timeout message, because it applies nothing.
    if (
      writeSent &&
      isUpdateAbility(abilityName) &&
      annotations?.idempotent !== true &&
      (error instanceof RequestTimeoutError || gatewayTimeout)
    ) {
      callLogger.warning('Tool execution timed out; the outcome is unknown', {
        toolName,
        durationMs: Math.round(performance.now() - startTime),
      });
      return {
        content: [{ type: 'text', text: formatErrorResponse(error, () => UPDATE_TIMEOUT_TEXT) }],
        isError: true,
      };
    }
    // Idempotent no-op: tool already achieved the desired state (e.g. already_active)
    if (annotations?.idempotent && isNoOpError(error)) {
      const code = (error as { code: string }).code;
      const reason = NOOP_DESCRIPTIONS[code] ?? code;
      const noopCtx = { tool: toolName, ability: abilityName ?? toolName };
      const noChangeText = formatJson(config, buildNoChangeResponse(noopCtx, code, reason));
      const responseBytes = trackSessionData(
        noChangeText,
        config,
        callLogger,
        'during no-op response'
      );
      const durationMs = Math.round(performance.now() - startTime);
      callLogger.info('Tool execution no-op (idempotent already-state)', {
        toolName,
        durationMs,
        responseBytes,
        sessionDataBytes: getSessionDataUsage(config).used,
      });
      return { content: [{ type: 'text', text: noChangeText }] };
    }

    const durationMs = Math.round(performance.now() - startTime);
    const redactError = (message: string): string =>
      sanitizeError(writeOnlyRedactor?.text(message) ?? message);
    const errorMessage = redactError(getErrorMessage(error));
    callLogger.error('Tool execution failed', {
      toolName,
      success: false,
      durationMs,
      error: errorMessage,
    });

    // Use standardized error format with code; isError marks the call as
    // failed per the MCP spec while keeping the JSON error body in content
    return {
      content: [
        {
          type: 'text',
          text: formatErrorResponse(error, redactError),
        },
      ],
      isError: true,
    };
  }
}
