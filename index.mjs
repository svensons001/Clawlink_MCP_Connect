import { Type } from "typebox";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";

const loopbackUrl = "http://127.0.0.1:4317";

export default defineToolPlugin({
  id: "clawlink-mcp-connect",
  name: "ClawLink MCP Connect",
  description: "Checks the local ClawClip Core and contributes its MCP tools.",
  configSchema: Type.Object({}),
  tools: (tool) => [
    tool({
      name: "clawlink_mcp_connect_status",
      label: "ClawClip connection status",
      description: "Check whether the local ClawClip Core endpoint used by the MCP connector is healthy.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => {
        try {
          const response = await fetch(new URL("/healthz", loopbackUrl), {
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          const body = await response.json();
          if (!response.ok || body?.status !== "ok") {
            return { status: "unhealthy" };
          }
          return { status: "ok", message: "ClawClip Core is healthy at the local loopback endpoint." };
        } catch {
          return { status: "unavailable" };
        }
      },
    }),
  ],
});
