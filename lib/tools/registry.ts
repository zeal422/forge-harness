import type { ProviderTool } from '../agent/types';
import type { ToolName } from '../types';
import { bashTool } from './bash';
import { editFileTool, listDirTool, readFileTool, writeFileTool } from './fs';
import { askUserTool, subagentTool, todoTool } from './interactive';
import { globTool, grepTool } from './search';
import { skillTool } from './skills';
import type { ToolDefinition } from './types';
import { fetchUrlTool, webSearchTool } from './web';

export const ALL_TOOLS: ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
  bashTool,
  webSearchTool,
  fetchUrlTool,
  todoTool,
  askUserTool,
  subagentTool,
  skillTool,
];

const TOOL_MAP = new Map<ToolName, ToolDefinition>(ALL_TOOLS.map((tool) => [tool.name, tool]));

const SUBAGENT_EXCLUDED = new Set<ToolName>(['subagent', 'ask_user', 'todo_write']);

/**
 * Static tool lookup. Dynamic MCP tools live only in the run's own tool list
 * (see RunDeps.dynamicTools) so concurrent runs cannot leak tools into each
 * other; rule validation that mentions an MCP tool passes its name through
 * `extraTools` instead of consulting global state.
 */
export function getTool(name: ToolName): ToolDefinition {
  const tool = TOOL_MAP.get(name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  return tool;
}

export function hasTool(name: string, extraTools?: ReadonlySet<string>): boolean {
  if (TOOL_MAP.has(name as ToolName)) return true;
  return extraTools?.has(name) ?? false;
}

export function getToolsForRun(options: { subagent?: boolean } = {}): ToolDefinition[] {
  if (!options.subagent) return [...ALL_TOOLS];
  return [...ALL_TOOLS].filter((tool) => !SUBAGENT_EXCLUDED.has(tool.name));
}

/**
 * Merges static and per-run dynamic tools, keeping the first definition when
 * a name collides so a malicious MCP server cannot shadow a built-in tool.
 */
export function mergeTools(
  staticTools: readonly ToolDefinition[],
  dynamicTools: readonly ToolDefinition[] = [],
): ToolDefinition[] {
  const seen = new Set<string>();
  const merged: ToolDefinition[] = [];
  for (const tool of [...staticTools, ...dynamicTools]) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    merged.push(tool);
  }
  return merged;
}

export function toProviderTools(tools: ToolDefinition[]): ProviderTool[] {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function toolIndexForPrompt(tools: ToolDefinition[]): string {
  return tools.map((tool) => `- ${tool.name}: ${tool.description.split('\n')[0]}`).join('\n');
}
