/**
 * DeepSeek Flash with local fallback.
 *
 * Registers `deepseek/deepseek-flash-fb`, a virtual model that routes every request to
 * remote deepseek-flash and falls back to the best local chat model
 * (Qwen3-Coder-30B-A3B-Instruct) when deepseek-flash fails (network, rate limit, overload).
 *
 * This mirrors the global Pi setup so the repo's spawned Pi runtime uses the same
 * model-with-fallback behavior. Thinking level high is passed through.
 */

import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const VIRTUAL_PROVIDER = "deepseek";
const VIRTUAL_ID = "deepseek-flash-fb";
const PRIMARY_PROVIDER = "deepseek";
const PRIMARY_ID = "deepseek-flash";
const FALLBACK_PROVIDER = "local";
const FALLBACK_ID = "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M";

function routeTo(request: ModelRouteRequest, ctx: ExtensionContext, provider: string, id: string): ModelRoute {
  const model = ctx.modelRegistry.find(provider, id);
  if (!model) throw new Error(`Fallback model ${provider}/${id} is not in the catalog`);
  return { model, thinkingLevel: request.thinkingLevel };
}

export default function (pi: ExtensionAPI) {
  pi.registerVirtualModel({
    provider: VIRTUAL_PROVIDER,
    id: VIRTUAL_ID,
    name: "DeepSeek Flash (local fallback)",
    thinkingLevels: ["off", "minimal", "low", "medium", "high"],
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    route(request, ctx) {
      if (request.reason === "retry" && request.failed) {
        return routeTo(request, ctx, FALLBACK_PROVIDER, FALLBACK_ID);
      }
      const sticky = request.failed ?? request.previous;
      if (request.reason !== "user" && sticky) {
        return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel };
      }
      return routeTo(request, ctx, PRIMARY_PROVIDER, PRIMARY_ID);
    },
  });
};
