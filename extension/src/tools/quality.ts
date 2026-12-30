import { ToolDefinition } from './registry.js';
import { TOOL_RESPONSE_MAX } from '@codebridge/shared';

export interface QualityGateResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const VALID_TYPES = new Set(['text', 'image', 'audio', 'object', 'array', 'boolean', 'number', 'string', 'null']);

export function validateToolResult(tool: ToolDefinition, result: unknown): QualityGateResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (result === undefined || result === null) {
    return { valid: false, errors: ['Tool result must not be null or undefined'], warnings };
  }

  if (typeof result !== 'object') {
    return { valid: false, errors: ['Tool result must be an object or non-null value'], warnings };
  }

  // Check byte budget / size limits strictly
  let jsonStr: string;
  try {
    jsonStr = JSON.stringify(result);
  } catch {
    errors.push('Tool result is not JSON serializable');
    return { valid: false, errors, warnings };
  }

  const byteLen = Buffer.byteLength(jsonStr, 'utf8');
  if (byteLen > 262144) {
    errors.push(`Tool result exceeds maximum allowed inline response size (262144 bytes, got ${byteLen} bytes)`);
  } else if (byteLen > TOOL_RESPONSE_MAX) {
    errors.push(`Tool result size (${byteLen} bytes) exceeds TOOL_RESPONSE_MAX (${TOOL_RESPONSE_MAX} bytes)`);
  }

  // Tool result is either a direct value or { content: [...] } (MCP-style)
  let content: unknown;
  if ('content' in (result as Record<string, unknown>)) {
    const r = result as Record<string, unknown>;
    if (!Array.isArray(r.content)) {
      errors.push('Tool result "content" must be an array');
    } else {
      for (const item of r.content) {
        if (!item || typeof item !== 'object') {
          errors.push('Tool result content items must be objects');
          continue;
        }
        if (!('type' in (item as Record<string, unknown>))) {
          errors.push('Tool result content item missing "type"');
        } else if (!VALID_TYPES.has((item as Record<string, unknown>)['type'] as string)) {
          errors.push(`Unknown content type: ${(item as Record<string, unknown>)['type']}`);
        }
        if ((item as Record<string, unknown>)['type'] === 'text' && !('text' in (item as Record<string, unknown>))) {
          errors.push('Tool result content item of type "text" missing "text" property');
        }
      }
      content = r.content;
    }
  } else {
    content = [result];
  }

  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && typeof item === 'object' && 'text' in item) {
        if (typeof (item as Record<string, unknown>)['text'] !== 'string') {
          errors.push('Text content "text" must be a string');
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function enforceQualityGates(result: unknown, tool: ToolDefinition): QualityGateResult {
  return validateToolResult(tool, result);
}
