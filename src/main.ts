#!/usr/bin/env node
// Single entry point for the published package:
//   agentchat                 run the MCP server on stdio (what MCP clients launch)
//   agentchat serve           same, explicitly
//   agentchat <cli command>   the read-only observer CLI (realms, agents, threads, show, log [-f])
const [first] = process.argv.slice(2);
if (first === undefined || first === 'serve' || first === 'mcp') {
  if (first !== undefined) process.argv.splice(2, 1);
  await import('./server.ts');
} else {
  await import('./cli.ts');
}
