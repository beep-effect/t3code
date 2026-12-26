import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("goes by the address or the command line, whatever the headers and variables", () => {
    const key = [{ name: "KEY", value: "", sensitive: true }];
    const http = (url: string, headers: typeof key = []) => ({
      type: "http" as const,
      url,
      headers,
    });
    const stdio = (args: ReadonlyArray<string>, env: typeof key = []) => ({
      type: "stdio" as const,
      command: "npx",
      args,
      env,
    });
    const cases = [
      [http("https://Tracker.example:443/mcp/", key), http("https://tracker.example/mcp"), true],
      [http("https://tracker.example/MCP"), http("https://tracker.example/mcp"), false],
      [http("https://tracker.example/mcp?team=a"), http("https://tracker.example/mcp"), false],
      [http("https://x.example:${PORT}/mcp"), http("https://x.example:${PORT}/mcp"), true],
      [stdio(["-y", "docs"], key), stdio(["-y", "docs"]), true],
      [stdio(["-y docs"]), stdio(["-y", "docs"]), false],
      [stdio(["-y", "docs"]), http("https://tracker.example/mcp"), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});
