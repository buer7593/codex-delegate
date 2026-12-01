import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function mcpDisableArgs(workspace) {
  const configs = new Set([path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'config.toml')]);
  let dir = workspace;
  while (true) {
    configs.add(path.join(dir, '.codex', 'config.toml'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const names = new Set();
  for (const file of configs) {
    let text;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
    // 这里只收集 MCP 表名。配置值、凭据和提供方设置仍交给 Codex 读取。
    for (const match of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:\.|\])/gm)) {
      names.add(match[1] || match[2] || match[3]);
    }
  }
  if ([...names].some(name => !/^[A-Za-z0-9_-]+$/.test(name))) {
    throw Error('Codex 的 MCP 配置含无法按名称隔离的条目。');
  }
  return [...names].flatMap(name => ['-c', 'mcp_servers.' + name + '.enabled=false']);
}

export function routeConfigArgs(provider, workspace) {
  const contextArgs = ['-c', 'model_context_window=800000', '-c', 'model_auto_compact_token_limit=690000'];
  if (provider === 'openai') return ['--ignore-user-config', '-c', 'model_provider="openai"', ...contextArgs];
  if (provider !== 'magpie') throw Error('不支持的派活提供方。');
  return ['-c', 'model_provider="magpie"', ...contextArgs, '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
    ...mcpDisableArgs(workspace)];
}
