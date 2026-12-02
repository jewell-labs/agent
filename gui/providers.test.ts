import { describe, expect, test } from "bun:test";
import { renderPicker, renderProgress } from "./catalog.js";
import {
  acceptMessage,
  canContinue,
  chatPrompt,
  decide,
  decisionMessages,
  decisionFromLogprobs,
  parseSelection,
  progressRows,
  providers,
  releaseDecision,
  STORAGE_KEY,
  visibleModels,
  type TurnGate,
} from "./providers.js";

const CHAT = "SmolLM2-360M-Instruct-q4f32_1-MLC";
const DECISION = "SmolLM2-135M-Instruct-q0f32-MLC";
const CHAT_F16 = "SmolLM2-360M-Instruct-q4f16_1-MLC";
const DECISION_F16 = "SmolLM2-135M-Instruct-q0f16-MLC";

const idle: TurnGate = { chatReady: false, decisionReady: false, pending: null };

describe("provider registry", () => {
  test("only lists providers that have models", () => {
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(provider.models.length).toBeGreaterThan(0);
    }
    expect(providers.some((provider) => provider.kind === "web-llm")).toBe(true);
  });

  test("hides shader-f16 rows when the feature is absent", () => {
    const plain = visibleModels([]);
    const ids = [...plain.chat, ...plain.decision].map((model) => model.id);
    expect(ids).toContain(CHAT);
    expect(ids).toContain(DECISION);
    expect(ids).not.toContain(CHAT_F16);
    expect(ids).not.toContain(DECISION_F16);
    const featured = visibleModels(["shader-f16"]);
    const featuredIds = [...featured.chat, ...featured.decision].map((model) => model.id);
    expect(featuredIds).toContain(CHAT_F16);
    expect(featuredIds).toContain(DECISION_F16);
  });

  test("requires one chat model and one decision model", () => {
    expect(canContinue(true, CHAT, "", [])).toBe(false);
    expect(canContinue(true, "", DECISION, [])).toBe(false);
    expect(canContinue(false, CHAT, DECISION, [])).toBe(false);
    expect(canContinue(true, CHAT, DECISION, [])).toBe(true);
    expect(canContinue(true, "missing", DECISION, [])).toBe(false);
  });

  test("round-trips a saved choice and rejects an unknown id", () => {
    const raw = JSON.stringify({
      chat: { provider: "web-llm", modelId: CHAT },
      decision: { provider: "web-llm", modelId: DECISION },
    });
    const saved = parseSelection(raw, []);
    expect(saved?.chat.modelId).toBe(CHAT);
    expect(saved?.decision.modelId).toBe(DECISION);
    expect(parseSelection(raw, [])).toEqual(parseSelection(JSON.stringify(saved), []));
    expect(STORAGE_KEY).toBe("agent.providers");
    const unknown = JSON.stringify({
      chat: { provider: "web-llm", modelId: "nope" },
      decision: { provider: "web-llm", modelId: DECISION },
    });
    expect(parseSelection(unknown, [])).toBeUndefined();
    expect(parseSelection("{", [])).toBeUndefined();
  });
});

describe("download progress", () => {
  test("clamps the fraction and keeps the detail on one line", () => {
    const rows = progressRows([
      { role: "chat", label: "Chat", fraction: 2, detail: "line\n<script>" },
      { role: "decision", label: "Decision", fraction: Number.NaN, detail: "wait" },
    ]);
    expect(rows[0].fraction).toBe(1);
    expect(rows[0].detail).toBe("line <script>");
    expect(rows[1].fraction).toBe(0);
    const html = renderProgress(rows);
    expect(html).toContain("line &lt;script&gt;");
    expect(html).toContain('value="1"');
  });

  test("draws both roles and keeps Continue disabled until both are chosen", () => {
    const empty = renderPicker({ webgpu: true, features: [], chatId: "", decisionId: "" });
    expect(empty).toContain("Choose a chat model and a decision model");
    expect(empty).toContain(`value="${CHAT}"`);
    expect(empty).toContain(`value="${DECISION}"`);
    expect(empty).not.toContain(CHAT_F16);
    expect(empty).toContain("disabled");
    const ready = renderPicker({ webgpu: true, features: [], chatId: CHAT, decisionId: DECISION });
    expect(ready).not.toContain("disabled");
    const blocked = renderPicker({ webgpu: false, features: [], chatId: CHAT, decisionId: DECISION });
    expect(blocked).toContain("no WebGPU");
    expect(blocked).toContain("disabled");
  });
});

describe("decision and chat gate", () => {
  test("renormalizes logprobs and falls back to the reply text", () => {
    const scored = decisionFromLogprobs([
      { token: " reply", logprob: 0 },
      { token: "read", logprob: -1 },
      { token: "re", logprob: 2 },
    ]);
    expect(scored.choice).toBe("reply");
    expect(scored.confidence).toBeGreaterThan(scored.probabilities.read);
    expect(scored.probabilities.reply + scored.probabilities.read).toBeCloseTo(1);
    expect(decide([], "edit").choice).toBe("edit");
    expect(decide([], "please handoff this").choice).toBe("handoff");
    expect(decide([], "already ready").confidence).toBe(0);
    expect(decide([], "nope").confidence).toBe(0);
    const messages = decisionMessages("add a status line");
    expect(messages.at(-1)?.content).toBe("add a status line");
    expect(messages.some((message) => message.role === "assistant" && message.content === "edit")).toBe(true);
    const prompt = chatPrompt("add a status line", scored);
    expect(prompt.user).toContain("reply");
    expect(prompt.system.length).toBeGreaterThan(0);
  });

  test("keeps a message until the decision model is ready", () => {
    const chatting: TurnGate = { chatReady: true, decisionReady: false, pending: null };
    const blocked = acceptMessage(idle, "hello");
    expect(blocked.run).toBeNull();
    expect(blocked.gate.pending).toBeNull();
    const queued = acceptMessage(chatting, "hello");
    expect(queued.run).toBeNull();
    expect(queued.gate.pending).toBe("hello");
    expect(acceptMessage(queued.gate, "second").gate.pending).toBe("hello");
    const released = releaseDecision(queued.gate);
    expect(released.run).toBe("hello");
    expect(released.gate.pending).toBeNull();
    expect(released.gate.decisionReady).toBe(true);
    const immediate = acceptMessage(released.gate, "again");
    expect(immediate.run).toBe("again");
  });
});
