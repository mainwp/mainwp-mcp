/**
 * Pure policy-decision gate — the single policy authority.
 *
 * Every surface that resolves or executes an ability (CallTool, ListTools,
 * resources, completions, tool-help) routes its allow/deny decision through
 * this module. No I/O, no logging, no SDK imports: input is config + tool
 * name and resolved annotations, output
 * is a decision value. Error translation, response formatting, audit logging,
 * and the stateful confirmation token machinery stay with the callers.
 */

import type { Config } from './config.js';

/**
 * The config fields the gate reads. Typed as a subset so setup mode, which
 * has validated policy but no connection identity, passes through the same
 * gate instead of carrying a second copy of the allow/block rules.
 */
export type PolicyGateConfig = Pick<
  Config,
  'allowedTools' | 'blockedTools' | 'safeMode' | 'readOnly' | 'requireUserConfirmation'
>;

/**
 * Outcome of the policy gate, in precedence order:
 * 1. `blocked-by-policy` — allow/block lists or read-only access exclude the tool. List rules run
 *    before ability resolution so a blocked tool is indistinguishable from a
 *    nonexistent one; wins over safe mode and confirmation.
 * 2. `safe-mode-blocked` — destructive tool, or the site ability write tool,
 *    while `safeMode` is on. Wins
 *    over confirmation: a valid confirmation token never bypasses safe mode.
 * 3. `needs-confirmation` — destructive tool while `requireUserConfirmation`
 *    is on; the caller runs the stateful confirmation flow.
 * 4. `allow`
 */
export type PolicyDecision =
  'allow' | 'blocked-by-policy' | 'safe-mode-blocked' | 'needs-confirmation';

/**
 * Decide what the policy permits for a tool.
 *
 * Listing surfaces pass annotations with `isDestructive` left false and observe
 * 'allow' | 'blocked-by-policy' — destructive tools stay listed in safe mode
 * and are blocked at execution instead. Read-only access requires literal
 * `readonly: true` on every resolved ability. The executor passes the resolved
 * destructiveness and can observe all four decisions.
 */
export function decidePolicy(
  config: PolicyGateConfig,
  toolName: string,
  isDestructive = false,
  abilityName?: string,
  annotations?: { readonly?: unknown; destructive?: unknown }
): PolicyDecision {
  if (config.blockedTools?.includes(toolName)) return 'blocked-by-policy';
  if (config.allowedTools?.length && !config.allowedTools.includes(toolName)) {
    return 'blocked-by-policy';
  }
  if (config.readOnly) {
    const markedReadOnly = annotations?.readonly === true;
    // An ability claiming readonly while marked destructive, or with no
    // destructive flag, is destructive under the fail-closed rule, so read-only
    // access hides it too.
    const markedNonDestructive = annotations?.destructive === false;
    if (!markedReadOnly) return 'blocked-by-policy';
    if (!markedNonDestructive) return 'blocked-by-policy';
  }
  // Safe mode also refuses the site ability write tool, since it changes the site.
  if (config.safeMode && (isDestructive || abilityName === 'mainwp/run-site-ability-write-v1')) {
    return 'safe-mode-blocked';
  }
  if (isDestructive && config.requireUserConfirmation && !isDashboardGatedAbility(abilityName)) {
    return 'needs-confirmation';
  }
  return 'allow';
}

/**
 * Fail-closed destructive classification: only a literal boolean `false` is
 * non-destructive. Missing annotations, null, and malformed non-boolean
 * values (a hostile or sloppy Dashboard emitting `0`, `''`, `'yes'`) all
 * classify as destructive. This is strictly tighter than the pre-refactor
 * `?? true` truthiness (2026-07-17 adversarial-review decision): falsy
 * non-boolean values used to slip through as non-destructive. The
 * malformed-annotation warning stays with the executor — this function only
 * classifies.
 *
 * The parameter is typed structurally so this module stays free of
 * abilities.ts (and transitively SDK) imports.
 */
export function classifyDestructive(annotations: { destructive?: boolean } | undefined): boolean {
  return annotations?.destructive !== false;
}

export function isDashboardGatedAbility(abilityName: string | undefined): boolean {
  return [
    'mainwp/run-site-php-v1',
    'mainwp/run-site-wpcli-v1',
    'mainwp/run-many-sites-v1',
    'mainwp/write-site-files-v1',
    'mainwp/restore-site-file-v1',
    'mainwp/undo-site-change-v1',
    'mainwp/run-site-ability-write-v1',
    'mainwp/run-site-ability-destructive-v1',
  ].includes(abilityName ?? '');
}

/**
 * The Dashboard update abilities. Dashboard 6.5 marks each one destructive
 * and not idempotent. Each returns a plan for dry_run: true without contacting
 * a child site, rejects dry_run together with confirm, and applies the
 * declared input defaults when an argument is omitted.
 */
export function isUpdateAbility(abilityName: string | undefined): boolean {
  return [
    'mainwp/run-updates-v1',
    'mainwp/update-all-v1',
    'mainwp/update-site-core-v1',
    'mainwp/update-site-plugins-v1',
    'mainwp/update-site-themes-v1',
    'mainwp/update-site-translations-v1',
  ].includes(abilityName ?? '');
}

/**
 * Return whether a tool is permitted by the configured allow/block lists.
 * This runs before the ability is resolved, when no annotations exist yet, so
 * read-only access is checked separately once the ability is looked up.
 */
export function isToolAllowed(config: PolicyGateConfig, toolName: string): boolean {
  return decidePolicy({ ...config, readOnly: false }, toolName) === 'allow';
}

/**
 * Whether an ability's input-schema properties declare a parameter that can
 * accept the requested boolean literal (true by default). Presence alone is
 * not capability: a `false` boolean subschema or `{type: "string"}` rejects
 * both literals, so the declared channel is unusable and callers must treat it
 * exactly like an absent key (fail closed for confirm, reject fabricated
 * dry_run). Deliberately permissive otherwise: `{}`, a description-only
 * subschema, or a missing `type` accept either literal, and rejecting those
 * would break abilities with loosely written schemas.
 *
 * Takes the RAW fetched properties, not a presentation-coerced copy: tool
 * conversion rewrites non-object property values to `{}`, which would make an
 * unusable channel look usable and split discovery from execution.
 */
export function declaresUsableBooleanParam(
  properties: unknown,
  name: string,
  value: boolean = true
): boolean {
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return false;
  }
  if (!Object.hasOwn(properties, name)) return false;
  const sub: unknown = (properties as Record<string, unknown>)[name];
  if (sub === true) return true; // boolean schema: accepts any instance
  if (sub === false) return false; // boolean schema: accepts nothing
  if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) return false;
  const schema = sub as Record<string, unknown>;
  const type: unknown = schema.type;
  if (typeof type === 'string' && type !== 'boolean') return false;
  if (Array.isArray(type) && !type.includes('boolean')) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (Object.hasOwn(schema, 'const') && schema.const !== value) return false;
  return true;
}

/**
 * Whether the confirmation flow should send an explicit `false` for this key.
 * Only required keys qualify: an ability that requires the key already rejects
 * a call without it, so sending `false` cannot break a call that worked before.
 * Optional keys stay absent because GET and DELETE abilities take query-string
 * input, where a boolean travels as a string (`0` or `false`, depending on the
 * schema) and WordPress versions before 7.1 pass that string to the ability
 * without converting it back to a boolean.
 */
export function requiresUsableFalseParam(schema: unknown, name: string): boolean {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false;
  if (!Object.hasOwn(schema, 'required')) return false;
  const record = schema as Record<string, unknown>;
  return (
    Array.isArray(record.required) &&
    record.required.includes(name) &&
    declaresUsableBooleanParam(record.properties, name, false)
  );
}

/**
 * Whether an ability declares `preview_token` as a string that may also be
 * null. That shape marks an ability whose own dry run issues the token: null
 * on the dry run, the issued string on the confirmed call. Only an explicit
 * type list with both members qualifies. A plain `string` declaration takes
 * its token from a separate preview ability, and a missing or looser type
 * says nothing about the contract, so both keep the caller's value untouched.
 */
export function declaresNullablePreviewToken(properties: unknown): boolean {
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return false;
  }
  if (!Object.hasOwn(properties, 'preview_token')) return false;
  const sub = (properties as Record<string, unknown>).preview_token;
  if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) return false;
  if (!Object.hasOwn(sub, 'type')) return false;
  const type = (sub as Record<string, unknown>).type;
  return Array.isArray(type) && type.includes('string') && type.includes('null');
}

/**
 * List the required `confirm_*` properties whose schema pins them to literal
 * true with `const: true` or `enum: [true]`. Requiring both the naming
 * convention and membership in `required` avoids treating an optional domain
 * boolean as an execution-control channel; pinning it excludes domain flags
 * that also accept false.
 */
export function pinnedConfirmationParams(schema: unknown): string[] {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const record = schema as Record<string, unknown>;
  const properties = record.properties;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return [];
  }
  const required = Array.isArray(record.required) ? record.required : [];
  return required.filter((name): name is string => {
    if (
      typeof name !== 'string' ||
      !/^confirm_[a-z0-9_]+$/.test(name) ||
      !declaresUsableBooleanParam(properties, name)
    ) {
      return false;
    }
    const property = (properties as Record<string, Record<string, unknown>>)[name];
    return (
      property.const === true ||
      (Array.isArray(property.enum) && property.enum.length === 1 && property.enum[0] === true)
    );
  });
}

/**
 * Resolve the one input property that carries trusted confirmation: the
 * conventional `confirm`, or else exactly one pinned `confirm_*` (see
 * pinnedConfirmationParams). Ambiguity fails closed, including `confirm`
 * next to a pinned `confirm_*`: removing only `confirm` from a preview
 * would still send the pinned field as true.
 */
export function resolveConfirmationParam(schema: unknown): string | undefined {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const pinned = pinnedConfirmationParams(schema);
  if (declaresUsableBooleanParam((schema as Record<string, unknown>).properties, 'confirm')) {
    return pinned.length === 0 ? 'confirm' : undefined;
  }
  return pinned.length === 1 ? pinned[0] : undefined;
}
