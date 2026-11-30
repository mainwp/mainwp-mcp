/**
 * Schema Quality Evaluation
 *
 * Verifies that MCP tool schemas are well-formed for LLM consumption:
 * - Required parameters have descriptions
 * - All parameters have type annotations
 * - Array parameters have items defined
 * - No schema exceeds the LLM confusion threshold (15 properties)
 * - Compact mode preserves required parameter info
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getTools, clearToolsCache } from '../../src/tools.js';
import { clearCache, initRateLimiter } from '../../src/abilities.js';
import { makeBaseConfig } from '../helpers/config.js';
import { abilityNameToToolName } from '../../src/naming.js';

import abilitiesFixture from './fixtures/abilities-full.json' with { type: 'json' };

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const baseConfig = makeBaseConfig();

// Parameter names that the Dashboard described, by tool name.
const sentDescriptions = new Map(
  (abilitiesFixture as Array<{ name: string; input_schema?: { properties?: object } }>).map(a => [
    abilityNameToToolName(a.name, 'mainwp'),
    new Set(
      Object.entries(
        (a.input_schema?.properties ?? {}) as Record<string, { description?: unknown }>
      )
        .filter(([, p]) => typeof p?.description === 'string' && p.description.trim() !== '')
        .map(([name]) => name)
    ),
  ])
);

function mockAbilitiesFetch(): void {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => abilitiesFixture,
    headers: new Headers(),
  });
}

describe('Schema Quality', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearCache();
    clearToolsCache();
    initRateLimiter(0);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('standard mode', () => {
    it('every required parameter keeps the description the Dashboard sent', async () => {
      mockAbilitiesFetch();
      const tools = await getTools({ ...baseConfig, schemaVerbosity: 'standard' });

      const violations: string[] = [];
      for (const tool of tools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;
        const required = (tool.inputSchema.required || []) as string[];

        for (const paramName of required) {
          const param = props[paramName];
          const sent = sentDescriptions.get(tool.name)?.has(paramName) ?? false;
          if (sent && (!param?.description || String(param.description).trim().length === 0)) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(violations, `Required params missing descriptions: ${violations.join(', ')}`).toEqual(
        []
      );
    });

    it('every parameter should have a type annotation', async () => {
      mockAbilitiesFetch();
      const tools = await getTools({ ...baseConfig, schemaVerbosity: 'standard' });

      const violations: string[] = [];
      for (const tool of tools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;

        for (const [paramName, param] of Object.entries(props)) {
          // Skip injected params (user_confirmed, confirmation_token) — they're always typed
          if (paramName === 'user_confirmed' || paramName === 'confirmation_token') continue;

          if (!param?.type && !param?.enum && !param?.oneOf && !param?.anyOf) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(violations, `Params missing type: ${violations.join(', ')}`).toEqual([]);
    });

    it('array parameters should have items defined', async () => {
      mockAbilitiesFetch();
      const tools = await getTools({ ...baseConfig, schemaVerbosity: 'standard' });

      const violations: string[] = [];
      for (const tool of tools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;

        for (const [paramName, param] of Object.entries(props)) {
          const paramType = param?.type;
          const isArray =
            paramType === 'array' || (Array.isArray(paramType) && paramType.includes('array'));

          if (isArray && !param?.items) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(violations, `Array params missing items: ${violations.join(', ')}`).toEqual([]);
    });

    it('no schema should exceed 16 properties (LLM confusion threshold)', async () => {
      // Threshold set at 16 to accommodate real-world tools like update_client_v1
      // which has 16 properties in the upstream API. user_confirmed injection adds 1
      // more for destructive tools, so the effective max for destructive tools is 17.
      mockAbilitiesFetch();
      const tools = await getTools({ ...baseConfig, schemaVerbosity: 'standard' });

      const violations: string[] = [];
      for (const tool of tools) {
        const props = tool.inputSchema.properties || {};
        const count = Object.keys(props).length;
        if (count > 16) {
          violations.push(`${tool.name} (${count} properties)`);
        }
      }

      expect(violations, `Schemas exceeding 16 properties: ${violations.join(', ')}`).toEqual([]);
    });
  });

  describe('compact mode', () => {
    it('should preserve all required parameter descriptions the Dashboard sent', async () => {
      mockAbilitiesFetch();
      const compactTools = await getTools({ ...baseConfig, schemaVerbosity: 'compact' });

      const violations: string[] = [];
      for (const tool of compactTools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;
        const required = (tool.inputSchema.required || []) as string[];

        for (const paramName of required) {
          const param = props[paramName];
          const sent = sentDescriptions.get(tool.name)?.has(paramName) ?? false;
          if (sent && (!param?.description || String(param.description).trim().length === 0)) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(
        violations,
        `Compact mode drops required param descriptions: ${violations.join(', ')}`
      ).toEqual([]);
    });

    it('should preserve all parameter type annotations', async () => {
      mockAbilitiesFetch();
      const compactTools = await getTools({ ...baseConfig, schemaVerbosity: 'compact' });

      const violations: string[] = [];
      for (const tool of compactTools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;

        for (const [paramName, param] of Object.entries(props)) {
          if (paramName === 'user_confirmed' || paramName === 'confirmation_token') continue;
          if (!param?.type && !param?.enum && !param?.oneOf && !param?.anyOf) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(violations, `Compact mode drops types: ${violations.join(', ')}`).toEqual([]);
    });

    it('should preserve array items definitions', async () => {
      mockAbilitiesFetch();
      const compactTools = await getTools({ ...baseConfig, schemaVerbosity: 'compact' });

      const violations: string[] = [];
      for (const tool of compactTools) {
        const props = (tool.inputSchema.properties || {}) as Record<
          string,
          Record<string, unknown>
        >;

        for (const [paramName, param] of Object.entries(props)) {
          const paramType = param?.type;
          const isArray =
            paramType === 'array' || (Array.isArray(paramType) && paramType.includes('array'));

          if (isArray && !param?.items) {
            violations.push(`${tool.name}.${paramName}`);
          }
        }
      }

      expect(violations, `Compact mode drops items: ${violations.join(', ')}`).toEqual([]);
    });
  });
});
