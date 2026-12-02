import { CreateWebWorkerMLCEngine, type InitProgressReport, type MLCEngineInterface } from "@mlc-ai/web-llm";
import { renderPicker, renderProgress } from "./catalog.js";
import {
  acceptMessage,
  chatPrompt,
  decide,
  decisionMessages,
  modelLabel,
  parseSelection,
  progressRows,
  releaseDecision,
  selectionFromIds,
  STORAGE_KEY,
  toolResult,
  type Decision,
  type ProgressRow,
  type Role,
  type Selection,
  type TurnGate,
} from "./providers.js";

const dialog = document.querySelector<HTMLDialogElement>("#providers");
const progress = document.querySelector<HTMLElement>("#progress");
const form = document.querySelector<HTMLFormElement>("#chat");
const input = document.querySelector<HTMLInputElement>("#message");
const sendButton = document.querySelector<HTMLButtonElement>("#send");
const transcript = document.querySelector<HTMLElement>("#transcript");

if (!dialog || !progress || !form || !input || !sendButton || !transcript) {
  throw new Error("chat page is missing a control");
}

let features: string[] = [];
let webgpu = false;
let chatId = "";
let decisionId = "";
let gate: TurnGate = { chatReady: false, decisionReady: false, pending: null };
let running = false;
let chatEngine: MLCEngineInterface | undefined;
let decisionEngine: MLCEngineInterface | undefined;
const rows: Record<Role, ProgressRow> = {
  chat: { role: "chat", label: "Chat model", fraction: 0, detail: "Waiting" },
  decision: { role: "decision", label: "Decision model", fraction: 0, detail: "Waiting" },
};

function setChatEnabled(on: boolean) {
  input.disabled = !on;
  sendButton.disabled = !on || running;
}

function paintProgress() {
  progress.innerHTML = renderProgress(progressRows([rows.chat, rows.decision]));
}

function paintPicker() {
  dialog.innerHTML = renderPicker({ webgpu, features, chatId, decisionId });
}

function appendUser(text: string) {
  const node = document.createElement("div");
  node.className = "user";
  node.textContent = "> " + text;
  transcript.appendChild(node);
  transcript.scrollTop = transcript.scrollHeight;
}

function appendLine(text: string): HTMLDivElement {
  const node = document.createElement("div");
  node.textContent = text;
  transcript.appendChild(node);
  transcript.scrollTop = transcript.scrollHeight;
  return node;
}

function publicError(error: unknown): string {
  const text = error instanceof Error ? error.message : "The model did not load";
  if (/127\.0\.0\.1|localhost:\d+/.test(text)) return "The model did not load";
  return text.replace(/[\r\n\0]/g, " ").slice(0, 240);
}

async function detect(): Promise<{ webgpu: boolean; features: string[] }> {
  const gpu = navigator.gpu;
  if (!gpu) return { webgpu: false, features: [] };
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) return { webgpu: false, features: [] };
    return { webgpu: true, features: adapter.features.has("shader-f16") ? ["shader-f16"] : [] };
  } catch {
    return { webgpu: false, features: [] };
  }
}

function onProgress(role: Role) {
  return (report: InitProgressReport) => {
    rows[role].fraction = report.progress;
    rows[role].detail = report.text;
    paintProgress();
  };
}

async function score(engine: MLCEngineInterface, message: string): Promise<Decision> {
  await engine.resetChat();
  const completion = await engine.chat.completions.create({
    messages: decisionMessages(message),
    temperature: 0,
    max_tokens: 8,
    logprobs: true,
    top_logprobs: 5,
  });
  const choice = completion.choices[0];
  const entries = choice?.logprobs?.content?.[0]?.top_logprobs ?? [];
  return decide(entries, choice?.message?.content ?? "");
}

async function speak(
  engine: MLCEngineInterface,
  message: string,
  decision: Decision,
  onDelta: (delta: string) => void,
) {
  await engine.resetChat();
  const prompt = chatPrompt(message, decision);
  const stream = await engine.chat.completions.create({
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    temperature: 0.2,
    max_tokens: 80,
    stream: true,
  });
  for await (const chunk of stream) {
    onDelta(chunk.choices[0]?.delta?.content ?? "");
  }
}

async function runTurn(message: string) {
  if (!chatEngine || !decisionEngine) return;
  running = true;
  setChatEnabled(gate.chatReady);
  const line = appendLine("");
  try {
    const decision = toolResult(await score(decisionEngine, message));
    await speak(chatEngine, message, decision, (delta) => {
      line.textContent += delta;
      transcript.scrollTop = transcript.scrollHeight;
    });
    if (!line.textContent) line.textContent = `${decision.choice} (${decision.confidence.toFixed(2)})`;
  } catch (error) {
    line.textContent = publicError(error);
  } finally {
    running = false;
    setChatEnabled(gate.chatReady);
  }
}

async function load(selection: Selection) {
  rows.chat = { role: "chat", label: modelLabel(selection.chat.modelId), fraction: 0, detail: "Waiting" };
  rows.decision = {
    role: "decision",
    label: modelLabel(selection.decision.modelId),
    fraction: 0,
    detail: "Waiting",
  };
  paintProgress();
  setChatEnabled(false);
  const chatWorker = new Worker("/assets/worker.js", { type: "module" });
  const decisionWorker = new Worker("/assets/worker.js", { type: "module" });
  const chatReady = CreateWebWorkerMLCEngine(chatWorker, selection.chat.modelId, {
    initProgressCallback: onProgress("chat"),
  }).then((engine) => {
    chatEngine = engine;
    rows.chat.fraction = 1;
    rows.chat.detail = "Ready";
    gate = { ...gate, chatReady: true };
    paintProgress();
    setChatEnabled(true);
  });
  const decisionReady = CreateWebWorkerMLCEngine(decisionWorker, selection.decision.modelId, {
    initProgressCallback: onProgress("decision"),
  }).then((engine) => {
    decisionEngine = engine;
    rows.decision.fraction = 1;
    rows.decision.detail = "Ready";
    const released = releaseDecision(gate);
    gate = released.gate;
    paintProgress();
    if (released.run) void runTurn(released.run);
  });
  try {
    await Promise.all([chatReady, decisionReady]);
  } catch (error) {
    const message = publicError(error);
    if (!gate.chatReady) rows.chat.detail = message;
    if (!gate.decisionReady) rows.decision.detail = message;
    paintProgress();
  }
}

dialog.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.name === "chat") chatId = target.value;
  if (target.name === "decision") decisionId = target.value;
  const button = dialog.querySelector<HTMLButtonElement>("button[data-action=download]");
  if (!button) return;
  const ready = selectionFromIds(chatId, decisionId, features) !== undefined && webgpu;
  button.toggleAttribute("disabled", !ready);
});

dialog.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLButtonElement) || target.dataset.action !== "download") return;
  if (target.disabled) return;
  const selection = selectionFromIds(chatId, decisionId, features);
  if (!selection) return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(selection));
  dialog.close();
  void load(selection);
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = input.value.trim();
  if (!message || running) return;
  const accepted = acceptMessage(gate, message);
  gate = accepted.gate;
  if (!accepted.run && gate.pending !== message) return;
  input.value = "";
  appendUser(message);
  if (accepted.run) {
    void runTurn(accepted.run);
    return;
  }
  appendLine("Waiting for the decision model.");
});

const detected = await detect();
webgpu = detected.webgpu;
features = detected.features;
setChatEnabled(false);
const saved = parseSelection(localStorage.getItem(STORAGE_KEY), features);
if (saved && webgpu) {
  void load(saved);
} else {
  paintPicker();
  dialog.showModal();
}
