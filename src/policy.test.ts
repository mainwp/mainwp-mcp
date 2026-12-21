/**
 * Tests for the pure policy-decision gate.
 *
 * decidePolicy is the single policy authority: every ability-resolving
 * surface (CallTool, ListTools, resources, completions, tool-help) routes
 * through it. The table below covers every decision branch.
 */

import { describe, it, expect } from 'vitest';
import {
  decidePolicy,
  classifyDestructive,
  declaresUsableBooleanParam,
  requiresUsableFalseParam,
  declaresNullablePreviewToken,
  resolveConfirmationParam,
  isToolAllowed,
  type PolicyDecision,
} from './policy.js';
import { makeBaseConfig } from '../tests/helpers/config.js';

describe('decidePolicy', () => {
  interface Row {
    name: string;
    blocked: string[] | undefined;
    allowed: string[] | undefined;
    destructive: boolean;
    safeMode: boolean;
    requireUserConfirmation: boolean;
    expected: PolicyDecision;
  }

  const rows: Row[] = [
    {
      name: 'blocked tool, non-destructive',
      blocked: ['t'],
      allowed: [],
      destructive: false,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'blocked-by-policy',
    },
    {
      name: 'block wins over safe mode and confirmation',
      blocked: ['t'],
      allowed: [],
      destructive: true,
      safeMode: true,
      requireUserConfirmation: true,
      expected: 'blocked-by-policy',
    },
    {
      name: 'allowlist excludes tool',
      blocked: [],
      allowed: ['x'],
      destructive: false,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'blocked-by-policy',
    },
    {
      name: 'allowlist includes tool',
      blocked: [],
      allowed: ['t'],
      destructive: false,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'allow',
    },
    {
      name: 'empty lists allow',
      blocked: [],
      allowed: [],
      destructive: false,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'allow',
    },
    {
      name: 'destructive blocked by safe mode',
      blocked: [],
      allowed: [],
      destructive: true,
      safeMode: true,
      requireUserConfirmation: false,
      expected: 'safe-mode-blocked',
    },
    {
      name: 'safe mode wins over confirmation',
      blocked: [],
      allowed: [],
      destructive: true,
      safeMode: true,
      requireUserConfirmation: true,
      expected: 'safe-mode-blocked',
    },
    {
      name: 'destructive needs confirmation',
      blocked: [],
      allowed: [],
      destructive: true,
      safeMode: false,
      requireUserConfirmation: true,
      expected: 'needs-confirmation',
    },
    {
      name: 'allowlisted destructive still needs confirmation',
      blocked: [],
      allowed: ['t'],
      destructive: true,
      safeMode: false,
      requireUserConfirmation: true,
      expected: 'needs-confirmation',
    },
    {
      name: 'destructive with both flags off allows',
      blocked: [],
      allowed: [],
      destructive: true,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'allow',
    },
    {
      name: 'confirmation ignores non-destructive',
      blocked: [],
      allowed: [],
      destructive: false,
      safeMode: false,
      requireUserConfirmation: true,
      expected: 'allow',
    },
    {
      name: 'undefined lists allow',
      blocked: undefined,
      allowed: undefined,
      destructive: true,
      safeMode: false,
      requireUserConfirmation: false,
      expected: 'allow',
    },
  ];

  it.each(rows)('$name', row => {
    const config = makeBaseConfig({
      blockedTools: row.blocked,
      allowedTools: row.allowed,
      safeMode: row.safeMode,
      requireUserConfirmation: row.requireUserConfirmation,
    });
    expect(decidePolicy(config, 't', row.destructive)).toBe(row.expected);
  });

  it('defaults isDestructive to false so listing surfaces never see destructive-only decisions', () => {
    const config = makeBaseConfig({ safeMode: true, requireUserConfirmation: true });
    expect(decidePolicy(config, 't')).toBe('allow');
  });

  it.each([
    { label: 'a non-destructive write', annotations: { readonly: false, destructive: false } },
    { label: 'missing annotations', annotations: undefined },
    { label: 'a missing readonly flag', annotations: { destructive: false } },
    { label: 'a malformed readonly flag', annotations: { readonly: 'true', destructive: false } },
    {
      label: 'a malformed destructive flag',
      annotations: { readonly: true, destructive: 'false' },
    },
  ])('safe mode refuses execution with $label', ({ annotations }) => {
    const config = makeBaseConfig({ safeMode: true });
    expect(decidePolicy(config, 'sync_sites_v1', false, 'mainwp/sync-sites-v1', annotations)).toBe(
      'safe-mode-blocked'
    );
  });

  it('safe mode permits execution when an ability is marked read-only and non-destructive', () => {
    const config = makeBaseConfig({ safeMode: true });
    const annotations = { readonly: true, destructive: false };
    expect(decidePolicy(config, 'list_sites_v1', false, 'mainwp/list-sites-v1', annotations)).toBe(
      'allow'
    );
  });

  it('safe mode permits listing a non-destructive write', () => {
    const config = makeBaseConfig({ safeMode: true });
    const annotations = { readonly: false, destructive: false };
    expect(decidePolicy(config, 'sync_sites_v1', false, undefined, annotations)).toBe('allow');
  });

  it('blockedTools wins over allowedTools when a tool is in both', () => {
    const config = makeBaseConfig({ blockedTools: ['t'], allowedTools: ['t'] });
    expect(decidePolicy(config, 't')).toBe('blocked-by-policy');
  });

  it.each([
    'mainwp/restore-site-file-v1',
    'mainwp/undo-site-change-v1',
    'mainwp/run-many-sites-v1',
  ])('leaves %s approval to the Dashboard instead of asking in chat', abilityName => {
    const config = makeBaseConfig({ requireUserConfirmation: true });
    expect(decidePolicy(config, 't', true, abilityName)).toBe('allow');
    expect(decidePolicy(config, 't', true, 'mainwp/delete-site-v1')).toBe('needs-confirmation');
    expect(decidePolicy({ ...config, safeMode: true }, 't', true, abilityName)).toBe(
      'safe-mode-blocked'
    );
  });
  it('refuses the site ability write tool in safe mode only', () => {
    const write = 'mainwp/run-site-ability-write-v1';
    const config = makeBaseConfig({ requireUserConfirmation: true });
    expect(decidePolicy({ ...config, safeMode: true }, 't', false, write)).toBe(
      'safe-mode-blocked'
    );
    expect(
      decidePolicy({ ...config, safeMode: true }, 't', false, 'mainwp/run-site-ability-read-v1', {
        readonly: true,
        destructive: false,
      })
    ).toBe('allow');
    expect(decidePolicy({ ...config, safeMode: true }, 't')).toBe('allow');
    expect(decidePolicy(config, 't', false, write)).toBe('allow');
    expect(
      decidePolicy({ ...config, blockedTools: ['t'], safeMode: true }, 't', false, write)
    ).toBe('blocked-by-policy');
  });
});

describe('classifyDestructive', () => {
  it.each([
    ['undefined annotations', undefined, true],
    ['empty annotations', {}, true],
    ['explicit destructive: false', { destructive: false }, false],
    ['explicit destructive: true', { destructive: true }, true],
  ] as const)('%s → %s', (_name, annotations, expected) => {
    expect(classifyDestructive(annotations)).toBe(expected);
  });

  it('classifies every non-boolean value as destructive (fail-closed)', () => {
    // Remote annotations are hostile input. Only a literal boolean `false`
    // is trusted as non-destructive; malformed values must not slip through.
    // This supersedes the pre-refactor `?? true` truthiness (which let falsy
    // non-booleans like 0 and '' classify as non-destructive) — deliberate
    // tightening from the 2026-07-17 adversarial review.
    expect(classifyDestructive({ destructive: null as unknown as boolean })).toBe(true);
    expect(classifyDestructive({ destructive: 'yes' as unknown as boolean })).toBe(true);
    expect(classifyDestructive({ destructive: 0 as unknown as boolean })).toBe(true);
    expect(classifyDestructive({ destructive: '' as unknown as boolean })).toBe(true);
  });
});

describe('isToolAllowed (policy wrapper)', () => {
  it('returns true only when decidePolicy allows the listing decision', () => {
    const config = makeBaseConfig({ blockedTools: ['blocked_tool'] });
    expect(isToolAllowed(config, 'blocked_tool')).toBe(false);
    expect(isToolAllowed(config, 'other_tool')).toBe(true);
  });

  it('ignores safeMode and confirmation (listing is never destructive-gated)', () => {
    const config = makeBaseConfig({ safeMode: true, requireUserConfirmation: true });
    expect(isToolAllowed(config, 'delete_site_v1')).toBe(true);
  });
});

describe('declaresUsableBooleanParam', () => {
  it.each([
    ['absent key', { other: {} }, false],
    ['boolean-true subschema', { confirm: true }, true],
    ['boolean-false subschema', { confirm: false }, false],
    ['empty object subschema', { confirm: {} }, true],
    ['description-only subschema', { confirm: { description: 'confirm it' } }, true],
    ['type boolean', { confirm: { type: 'boolean' } }, true],
    ['type string', { confirm: { type: 'string' } }, false],
    ['type union including boolean', { confirm: { type: ['boolean', 'null'] } }, true],
    ['type union excluding boolean', { confirm: { type: ['string', 'null'] } }, false],
    ['enum containing true', { confirm: { type: 'boolean', enum: [true, false] } }, true],
    ['enum without true', { confirm: { type: 'boolean', enum: [false] } }, false],
    ['const true', { confirm: { const: true } }, true],
    ['const false', { confirm: { const: false } }, false],
    ['null subschema', { confirm: null }, false],
    ['numeric subschema', { confirm: 42 }, false],
    ['array subschema', { confirm: [] }, false],
  ] as const)('%s', (_label, properties, expected) => {
    expect(declaresUsableBooleanParam(properties, 'confirm')).toBe(expected);
  });

  it.each([
    ['enum containing only true rejects false', { confirm: { enum: [true] } }, false],
    ['enum containing only false accepts false', { confirm: { enum: [false] } }, true],
    ['const true rejects false', { confirm: { const: true } }, false],
    ['const false accepts false', { confirm: { const: false } }, true],
    ['enum containing both accepts false', { confirm: { enum: [true, false] } }, true],
    ['boolean-true subschema accepts false', { confirm: true }, true],
    ['boolean-false subschema rejects false', { confirm: false }, false],
    ['empty object accepts false', { confirm: {} }, true],
    ['boolean type accepts false', { confirm: { type: 'boolean' } }, true],
    ['string type rejects false', { confirm: { type: 'string' } }, false],
    ['union including boolean accepts false', { confirm: { type: ['boolean', 'null'] } }, true],
    ['union excluding boolean rejects false', { confirm: { type: ['string', 'null'] } }, false],
    [
      'type still rejects false despite enum',
      { confirm: { type: 'string', enum: [false] } },
      false,
    ],
    ['const still rejects false despite enum', { confirm: { enum: [false], const: true } }, false],
    ['enum still rejects false despite const', { confirm: { enum: [true], const: false } }, false],
    ['inherited declaration rejects false', Object.create({ confirm: { type: 'boolean' } }), false],
  ] as const)('%s', (_label, properties, expected) => {
    expect(declaresUsableBooleanParam(properties, 'confirm', false)).toBe(expected);
  });

  it('returns false for non-object property maps', () => {
    expect(declaresUsableBooleanParam(undefined, 'confirm')).toBe(false);
    expect(declaresUsableBooleanParam(null, 'confirm')).toBe(false);
    expect(declaresUsableBooleanParam('confirm', 'confirm')).toBe(false);
    expect(declaresUsableBooleanParam(['confirm'], 'confirm')).toBe(false);
  });

  it('does not read inherited keys as declared parameters', () => {
    expect(declaresUsableBooleanParam({}, 'constructor')).toBe(false);
  });
});

describe('requiresUsableFalseParam', () => {
  const properties = {
    confirm: { type: 'boolean' },
    dry_run: { type: 'boolean' },
  };

  it.each([
    ['required confirm', { properties, required: ['confirm', 'dry_run'] }, 'confirm', true],
    ['required dry_run', { properties, required: ['dry_run'] }, 'dry_run', true],
    [
      'optional confirm next to required dry_run',
      { properties, required: ['dry_run'] },
      'confirm',
      false,
    ],
    [
      'optional dry_run next to required confirm',
      { properties, required: ['confirm'] },
      'dry_run',
      false,
    ],
    ['absent required', { properties }, 'confirm', false],
    ['empty required', { properties, required: [] }, 'confirm', false],
    ['different required key', { properties, required: ['confirm_other'] }, 'confirm', false],
    ['string required', { properties, required: 'confirm' }, 'confirm', false],
    ['object required', { properties, required: { 0: 'confirm' } }, 'confirm', false],
    ['nested required', { properties, required: [['confirm']] }, 'confirm', false],
    ['null required', { properties, required: null }, 'confirm', false],
    [
      'inherited required',
      Object.assign(Object.create({ required: ['confirm'] }), { properties }),
      'confirm',
      false,
    ],
    ['absent declaration', { properties: {}, required: ['confirm'] }, 'confirm', false],
    [
      'inherited declaration',
      { properties: Object.create(properties), required: ['confirm'] },
      'confirm',
      false,
    ],
    [
      'true-only const',
      { properties: { confirm: { const: true } }, required: ['confirm'] },
      'confirm',
      false,
    ],
    [
      'true-only enum',
      { properties: { confirm: { enum: [true] } }, required: ['confirm'] },
      'confirm',
      false,
    ],
    [
      'false-only const',
      { properties: { dry_run: { const: false } }, required: ['dry_run'] },
      'dry_run',
      true,
    ],
    [
      'false-only enum',
      { properties: { dry_run: { enum: [false] } }, required: ['dry_run'] },
      'dry_run',
      true,
    ],
    [
      'boolean-true declaration',
      { properties: { confirm: true }, required: ['confirm'] },
      'confirm',
      true,
    ],
    [
      'boolean-false declaration',
      { properties: { confirm: false }, required: ['confirm'] },
      'confirm',
      false,
    ],
    [
      'string declaration',
      { properties: { confirm: { type: 'string' } }, required: ['confirm'] },
      'confirm',
      false,
    ],
    ['null schema', null, 'confirm', false],
    ['string schema', 'confirm', 'confirm', false],
    ['array schema', [], 'confirm', false],
  ] as const)('%s', (_label, schema, name, expected) => {
    expect(requiresUsableFalseParam(schema, name)).toBe(expected);
  });
});

describe('declaresNullablePreviewToken', () => {
  it.each([
    ['nullable string', { preview_token: { type: ['string', 'null'] } }, true],
    ['reversed types', { preview_token: { type: ['null', 'string'] } }, true],
    ['additional type', { preview_token: { type: ['string', 'null', 'number'] } }, true],
    [
      'null prototype subschema',
      { preview_token: Object.assign(Object.create(null), { type: ['string', 'null'] }) },
      true,
    ],
    ['string only', { preview_token: { type: 'string' } }, false],
    ['string array only', { preview_token: { type: ['string'] } }, false],
    ['null only', { preview_token: { type: ['null'] } }, false],
    ['missing type', { preview_token: { description: 'Preview token' } }, false],
    ['empty subschema', { preview_token: {} }, false],
    ['true schema', { preview_token: true }, false],
    ['false schema', { preview_token: false }, false],
    ['null subschema', { preview_token: null }, false],
    ['array subschema', { preview_token: ['string', 'null'] }, false],
    ['string subschema', { preview_token: 'string' }, false],
    ['number subschema', { preview_token: 1 }, false],
    ['anyOf types', { preview_token: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, false],
    ['oneOf types', { preview_token: { oneOf: [{ type: 'string' }, { type: 'null' }] } }, false],
    ['missing property', {}, false],
    ['null properties', null, false],
    ['undefined properties', undefined, false],
    ['array properties', [], false],
    ['string properties', 'preview_token', false],
    ['number properties', 1, false],
    ['boolean properties', true, false],
    ['inherited property', Object.create({ preview_token: { type: ['string', 'null'] } }), false],
    ['inherited type', { preview_token: Object.create({ type: ['string', 'null'] }) }, false],
  ] as const)('%s', (_label, properties, expected) => {
    expect(declaresNullablePreviewToken(properties)).toBe(expected);
  });
});

describe('resolveConfirmationParam', () => {
  it('resolves the conventional confirm property', () => {
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['confirm_removals'],
        properties: {
          confirm: { type: 'boolean' },
          confirm_removals: { type: 'boolean' },
        },
      })
    ).toBe('confirm');
  });

  it('fails closed when confirm sits next to a pinned confirm_*', () => {
    // A preview strips only the resolved field, so the pinned one would reach
    // upstream as true before any token exists.
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['confirm_lockout_risk'],
        properties: {
          confirm: { type: 'boolean' },
          confirm_lockout_risk: { type: 'boolean', enum: [true] },
          dry_run: { type: 'boolean' },
        },
      })
    ).toBeUndefined();
  });

  it('accepts one required schema-named confirmation field that permits true', () => {
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['site_id', 'confirm_lockout_risk'],
        properties: {
          site_id: { type: 'integer' },
          confirm_lockout_risk: { type: 'boolean', enum: [true] },
        },
      })
    ).toBe('confirm_lockout_risk');
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['confirm_lockout_risk'],
        properties: { confirm_lockout_risk: { type: 'boolean', const: true } },
      })
    ).toBe('confirm_lockout_risk');
  });

  it('does not treat required domain flags that permit false as confirmation', () => {
    for (const property of [{ type: 'boolean' }, { type: 'boolean', enum: [true, false] }]) {
      expect(
        resolveConfirmationParam({
          type: 'object',
          required: ['confirm_removals'],
          properties: { confirm_removals: property },
        })
      ).toBeUndefined();
    }
  });

  it('fails closed for optional, unusable, or ambiguous named fields', () => {
    expect(
      resolveConfirmationParam({
        type: 'object',
        properties: { confirm_lockout_risk: { type: 'boolean', enum: [true] } },
      })
    ).toBeUndefined();
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['confirm_lockout_risk'],
        properties: { confirm_lockout_risk: { type: 'boolean', enum: [false] } },
      })
    ).toBeUndefined();
    expect(
      resolveConfirmationParam({
        type: 'object',
        required: ['confirm_lockout_risk', 'confirm_recovery_action'],
        properties: {
          confirm_lockout_risk: { type: 'boolean', enum: [true] },
          confirm_recovery_action: { type: 'boolean', enum: [true] },
        },
      })
    ).toBeUndefined();
  });
});

describe('read-only policy annotations', () => {
  it.each([undefined, null, 'true', 1, false])(
    'denies readonly=%s even with an allowlist',
    readonly => {
      const config = makeBaseConfig({ readOnly: true, allowedTools: ['t'] });
      expect(decidePolicy(config, 't', false, undefined, { readonly, destructive: false })).toBe(
        'blocked-by-policy'
      );
    }
  );
  it('allows only literal true and still applies the blocklist', () => {
    const readOnlyAbility = { readonly: true, destructive: false };
    expect(
      decidePolicy(makeBaseConfig({ readOnly: true }), 't', false, undefined, readOnlyAbility)
    ).toBe('allow');
    expect(
      decidePolicy(
        makeBaseConfig({ readOnly: true, blockedTools: ['t'] }),
        't',
        false,
        undefined,
        readOnlyAbility
      )
    ).toBe('blocked-by-policy');
  });
  it.each([undefined, null, true, 'false', 0])(
    'denies readonly=true with destructive=%s',
    destructive => {
      expect(
        decidePolicy(makeBaseConfig({ readOnly: true }), 't', false, undefined, {
          readonly: true,
          destructive,
        })
      ).toBe('blocked-by-policy');
    }
  );
});
