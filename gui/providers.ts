/**
 * Provider registry for the chat page.
 * `web-llm` is the only kind with models. `api` is the later door for a hosted
 * model or an OAuth login. `harness` is the later door for a local server or a
 * local coding CLI. A kind is listed only once it has models.
 */

export const STORAGE_KEY = "agent.providers";

export const ACTIONS = ["reply", "read", "edit", "check", "handoff"] as const;

export type Role = "chat" | "decision";
export type ProviderKind = "web-llm" | "api" | "harness";
export type Action = (typeof ACTIONS)[number];

export type ProviderModel = {
  id: string;
  label: string;
  role: Role;
  vramMb: number;
  requiredFeatures: string[];
};

export type Provider = {
  id: string;
  kind: ProviderKind;
  label: string;
  models: ProviderModel[];
};

export type ListedModel = ProviderModel & { provider: string };

export type Selection = {
  chat: { provider: string; modelId: string };
  decision: { provider: string; modelId: string };
};

export type Decision = {
  choice: Action;
  probabilities: Record<Action, number>;
  confidence: number;
};

export type ProgressRow = {
  role: Role;
  label: string;
  fraction: number;
  detail: string;
};

export type TurnGate = {
  chatReady: boolean;
  decisionReady: boolean;
  pending: string | null;
};

const MODEL_ID = /^[A-Za-z0-9._-]+$/;
const PROVIDER_ID = /^[a-z0-9.-]+$/;

export const providers: Provider[] = [
  {
    id: "web-llm",
    kind: "web-llm",
    label: "WebLLM",
    models: [
      {
        id: "SmolLM2-360M-Instruct-q4f32_1-MLC",
        label: "SmolLM2 360M q4f32 · 580 MB",
        role: "chat",
        vramMb: 580,
        requiredFeatures: [],
      },
      {
        id: "SmolLM2-360M-Instruct-q4f16_1-MLC",
        label: "SmolLM2 360M q4f16 · 376 MB",
        role: "chat",
        vramMb: 376,
        requiredFeatures: ["shader-f16"],
      },
      {
        id: "Qwen2.5-0.5B-Instruct-q4f16_1-MLC",
        label: "Qwen2.5 0.5B q4f16 · 945 MB",
        role: "chat",
        vramMb: 945,
        requiredFeatures: [],
      },
      {
        id: "SmolLM2-135M-Instruct-q0f32-MLC",
        label: "SmolLM2 135M q0f32 · 719 MB",
        role: "decision",
        vramMb: 719,
        requiredFeatures: [],
      },
      {
        id: "SmolLM2-135M-Instruct-q0f16-MLC",
        label: "SmolLM2 135M q0f16 · 360 MB",
        role: "decision",
        vramMb: 360,
        requiredFeatures: ["shader-f16"],
      },
    ],
  },
];

export function visibleModels(features: readonly string[]): { chat: ListedModel[]; decision: ListedModel[] } {
  const have = new Set(features);
  const listed: ListedModel[] = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      if (model.requiredFeatures.every((feature) => have.has(feature))) {
        listed.push({ ...model, provider: provider.id });
      }
    }
  }
  return {
    chat: listed.filter((model) => model.role === "chat"),
    decision: listed.filter((model) => model.role === "decision"),
  };
}

export function selectionFromIds(
  chatId: string,
  decisionId: string,
  features: readonly string[],
): Selection | undefined {
  const visible = visibleModels(features);
  const chat = visible.chat.find((model) => model.id === chatId);
  const decision = visible.decision.find((model) => model.id === decisionId);
  if (!chat || !decision) return undefined;
  return {
    chat: { provider: chat.provider, modelId: chat.id },
    decision: { provider: decision.provider, modelId: decision.id },
  };
}

export function canContinue(
  webgpu: boolean,
  chatId: string,
  decisionId: string,
  features: readonly string[],
): boolean {
  return webgpu && selectionFromIds(chatId, decisionId, features) !== undefined;
}

function slot(value: unknown): { provider: string; modelId: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const provider = (value as { provider?: unknown }).provider;
  const modelId = (value as { modelId?: unknown }).modelId;
  if (typeof provider !== "string" || typeof modelId !== "string") return undefined;
  if (!PROVIDER_ID.test(provider) || !MODEL_ID.test(modelId)) return undefined;
  return { provider, modelId };
}

/** A saved choice is kept only when both ids are still offered for this browser. */
export function parseSelection(raw: string | null, features: readonly string[]): Selection | undefined {
  if (!raw) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object") return undefined;
  const chat = slot((data as { chat?: unknown }).chat);
  const decision = slot((data as { decision?: unknown }).decision);
  if (!chat || !decision) return undefined;
  const selection = selectionFromIds(chat.modelId, decision.modelId, features);
  if (!selection) return undefined;
  if (selection.chat.provider !== chat.provider || selection.decision.provider !== decision.provider) {
    return undefined;
  }
  return selection;
}

export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function progressRows(rows: ProgressRow[]): ProgressRow[] {
  return rows.map((row) => ({
    role: row.role,
    label: row.label,
    fraction: clampFraction(row.fraction),
    detail: row.detail.replace(/[\r\n\0]/g, " ").slice(0, 240),
  }));
}

export function modelLabel(modelId: string): string {
  for (const provider of providers) {
    const found = provider.models.find((model) => model.id === modelId);
    if (found) return found.label;
  }
  return modelId;
}

function matchLabel(token: string): Action | undefined {
  const text = token.trim().toLowerCase();
  if (!text) return undefined;
  if ((ACTIONS as readonly string[]).includes(text)) return text as Action;
  const prefixed = ACTIONS.filter((label) => label.startsWith(text) || text.startsWith(label));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

function even(): Record<Action, number> {
  const share = 1 / ACTIONS.length;
  return {
    reply: share,
    read: share,
    edit: share,
    check: share,
    handoff: share,
  };
}

/** Renormalize first-token logprobs over the closed action labels. */
export function decisionFromLogprobs(
  entries: { token: string; logprob: number }[],
): Decision {
  const mass = new Map<Action, number>();
  for (const entry of entries) {
    const label = matchLabel(entry.token);
    if (!label || !Number.isFinite(entry.logprob)) continue;
    mass.set(label, (mass.get(label) ?? 0) + Math.exp(entry.logprob));
  }
  if (mass.size === 0) {
    return { choice: "reply", probabilities: even(), confidence: 0 };
  }
  let sum = 0;
  for (const value of mass.values()) sum += value;
  const probabilities = even();
  for (const label of ACTIONS) probabilities[label] = 0;
  let choice: Action = "reply";
  let confidence = -1;
  for (const label of ACTIONS) {
    const probability = (mass.get(label) ?? 0) / sum;
    probabilities[label] = probability;
    if (probability > confidence) {
      confidence = probability;
      choice = label;
    }
  }
  return { choice, probabilities, confidence };
}

export function decisionFromText(text: string): Decision {
  const lower = text.toLowerCase();
  let found: { label: Action; index: number } | undefined;
  for (const label of ACTIONS) {
    const index = lower.search(new RegExp(`(?:^|[^a-z])${label}(?![a-z])`));
    if (index >= 0 && (!found || index < found.index)) found = { label, index };
  }
  if (!found) return { choice: "reply", probabilities: even(), confidence: 0 };
  const probabilities = even();
  for (const action of ACTIONS) probabilities[action] = action === found.label ? 1 : 0;
  return { choice: found.label, probabilities, confidence: 1 };
}

export function decide(entries: { token: string; logprob: number }[], text: string): Decision {
  const fromLogs = decisionFromLogprobs(entries);
  if (fromLogs.confidence > 0) return fromLogs;
  return decisionFromText(text);
}

/** The speaking model receives this record. A later executor can run a tool first. */
export function toolResult(decision: Decision): Decision {
  return decision;
}

export function decisionPrompt(message: string): { system: string; user: string } {
  return {
    system: `Reply with one of these labels and no other text: ${ACTIONS.join(", ")}.`,
    user: message.trim().slice(0, 500),
  };
}

/** A short labeled exchange, so a small model continues with one label. */
export function decisionMessages(message: string): { role: "system" | "user" | "assistant"; content: string }[] {
  const prompt = decisionPrompt(message);
  return [
    { role: "system", content: prompt.system },
    { role: "user", content: "hello" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "change the page" },
    { role: "assistant", content: "edit" },
    { role: "user", content: prompt.user },
  ];
}

export function welcomePrompt(preferences: string): { system: string; user: string } {
  return {
    system:
      "Say one sentence about this page. Mention Heading when the preferences show a heading, and Note when they show a note. Do not claim that a file changed.",
    user: preferences.trim().slice(0, 500),
  };
}

export function chatPrompt(message: string, decision: Decision): { system: string; user: string } {
  return {
    system: "Answer the person in one sentence. Mention the action and the confidence. Do not claim that a file changed.",
    user: `The person said: ${message.trim().slice(0, 500)}. The decision is ${decision.choice}, with confidence ${Math.round(decision.confidence * 100)} percent.`,
  };
}

export function acceptMessage(gate: TurnGate, message: string): { gate: TurnGate; run: string | null } {
  const text = message.trim();
  if (!text || !gate.chatReady) return { gate, run: null };
  if (!gate.decisionReady) {
    if (gate.pending) return { gate, run: null };
    return { gate: { ...gate, pending: text }, run: null };
  }
  return { gate, run: text };
}

export function releaseDecision(gate: TurnGate): { gate: TurnGate; run: string | null } {
  const next = { ...gate, decisionReady: true };
  if (!next.pending || !next.chatReady) return { gate: next, run: null };
  const run = next.pending;
  return { gate: { ...next, pending: null }, run };
}
