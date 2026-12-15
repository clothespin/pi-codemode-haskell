import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const SCRIPT_TOOLS = new Set(["codemode_haskell", "codemode"]);

export function bridgeFor(ctx: ExtensionToolContext, guidelines: (name: string) => readonly string[]) {
  const callable = new Map(ctx.tools.filter(tool => !SCRIPT_TOOLS.has(tool.name)).map(tool => [tool.name, tool]));
  return async (request: Record<string, unknown>, signal: AbortSignal) => {
    if (request.op === "list") {
      return { value: Array.from(callable.values(), ({ name, description }) => ({ name, description })) };
    }
    const tool = typeof request.name === "string" ? callable.get(request.name) : undefined;
    if (request.op === "describe") {
      return { value: tool ? {
        name: tool.name, description: tool.description, guidelines: guidelines(tool.name),
        inputSchema: tool.parameters, outputSchema: tool.outputSchema ?? { type: "string" },
      } : null };
    }
    if (request.op !== "call") return { error: "Unknown Haskell bridge operation" };
    if (!tool) return { error: "Tool is not callable; use listTools to discover tools" };
    if (!request.args || typeof request.args !== "object" || Array.isArray(request.args)) {
      return { error: "Tool arguments must be a JSON object" };
    }
    signal.throwIfAborted();
    const { result, isError } = await ctx.executeTool(tool.name, request.args, { signal });
    const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (tool.outputSchema && result.structuredContent !== undefined) return { value: result.structuredContent };
    if (isError) return { error: text || `${tool.name} failed` };
    return { value: text };
  };
}
