import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
export const core = new Set([
  "list_pages",
  "select_page",
  "take_snapshot",
  "take_screenshot",
  "click",
  "drag",
  "fill",
  "fill_form",
  "type_text",
  "hover",
  "press_key",
  "wait_for",
  "evaluate_script",
  "navigate_page",
  "list_network_requests",
  "get_network_request",
  "list_console_messages",
  "get_console_message",
  "handle_dialog",
]);

export function catalog(result: Awaited<ReturnType<Client["listTools"]>>) {
  const page = { pageId: { type: "integer", minimum: 1 } };
  return {
    ...result,
    tools: [
      ...result.tools
        .filter((tool) => core.has(tool.name))
        .map((tool) =>
          tool.name !== "type_text"
            ? tool
            : {
                ...tool,
                inputSchema: {
                  ...tool.inputSchema,
                  properties: {
                    ...tool.inputSchema.properties,
                    includeSnapshot: {
                      type: "boolean",
                      description:
                        "Also return a snapshot after typing and submitting.",
                    },
                  },
                },
              },
        ),
      {
        name: "extension_set_headers",
        description:
          "Set non-secret custom HTTP headers on one approved tab until cleared or released. Use exact hostnames or *.example.com. Applies to future requests only.",
        inputSchema: {
          type: "object" as const,
          properties: {
            ...page,
            domains: { type: "array", minItems: 1, items: { type: "string" } },
            headers: {
              type: "object",
              minProperties: 1,
              additionalProperties: { type: "string" },
            },
          },
          required: ["pageId", "domains", "headers"],
          additionalProperties: false,
        },
      },
      {
        name: "extension_clear_headers",
        description:
          "Stop header interception on this claimed page without releasing it.",
        inputSchema: {
          type: "object" as const,
          properties: page,
          required: ["pageId"],
          additionalProperties: false,
        },
      },
      {
        name: "extension_release_page",
        description:
          "Release this MCP client's page claim without closing the daily tab.",
        inputSchema: {
          type: "object" as const,
          properties: { pageId: { type: "integer" } },
          required: ["pageId"],
        },
      },
    ],
  };
}
