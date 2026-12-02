import { CreateWebWorkerMLCEngine, type InitProgressReport, type MLCEngineInterface } from "@mlc-ai/web-llm";
import { createLocalStorage } from "@ui-sdk/core";
import type { Experimental_CompositionEvaluator } from "@json-render/core";
import { renderPicker, renderProgress, renderSpec } from "./catalog.js";
import { answerChoice, choiceMessages, fallbackChoice } from "./choose.js";
import {
  DEFAULT_PREFERENCES,
  joinDocument,
  normalizePreferenceText,
  PREFERENCES_KEY,
  preferenceFlags,
  splitDocument,
} from "./preferences.js";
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
  welcomePrompt,
  type Decision,
  type ProgressRow,
  type Role,
  type Selection,
  type TurnGate,
} from "./providers.js";
import { composePage, fallbackSpec } from "./surface.js";

const dialog = document.querySelector<HTMLDialogElement>("#providers");
const progress = document.querySelector<HTMLElement>("#progress");
const surface = document.querySelector<HTMLElement>("#surface");
const form = document.querySelector<HTMLFormElement>("#chat");
const input = document.querySelector<HTMLInputElement>("#message");
const sendButton = document.querySelector<HTMLButtonElement>("#send");
const transcript = document.querySelector<HTMLElement>("#transcript");

if (!dialog || !progress || !surface || !form || !input || !sendButton || !transcript) {
  throw new Error("chat page is missing a control");
}

const preferences = createLocalStorage(PREFERENCES_KEY);

let features: string[] = [];
let webgpu = false;
let chatId = "";
let decisionId = "";
let gate: TurnGate = { chatReady: false, decisionReady: false, pending: null };
let running = false;
let welcomeDone = false;
let surfaceDone = false;
let preferenceText = DEFAULT_PREFERENCES;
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

function paintSurface(page: Parameters<typeof renderSpec>[0]) {
  const flags = preferenceFlags(preferenceText);
  surface.dataset.density = flags.density;
  surface.dataset.tone = flags.tone;
  try {
    surface.innerHTML = renderSpec(page);
  } catch {
    surface.textContent = "The page could not be drawn.";
  }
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

async function streamChat(
  engine: MLCEngineInterface,
  prompt: { system: string; user: string },
  onDelta: (delta: string) => void,
) {
  await engine.resetChat();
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

const evaluateChoices: Experimental_CompositionEvaluator = async (request) => {
  if (!decisionEngine) throw new Error("The decision model is not ready");
  const userRequest = typeof request.state.user_request === "string" ? request.state.user_request : preferenceText;
  const answers: Record<string, { choice: string; confidence: number }> = {};
  for (const [name, question] of Object.entries(request.questions)) {
    request.signal.throwIfAborted();
    await decisionEngine.resetChat();
    const completion = await decisionEngine.chat.completions.create({
      messages: choiceMessages(question, userRequest),
      temperature: 0,
      max_tokens: 16,
      logprobs: true,
      top_logprobs: 5,
    });
    const first = completion.choices[0];
    const entries = first?.logprobs?.content?.[0]?.top_logprobs ?? [];
    const picked = answerChoice(first?.message?.content ?? "", entries, question.criteria);
    answers[name] = {
      choice: picked ?? fallbackChoice(question.criteria, preferenceText),
      confidence: picked ? 1 : 0,
    };
  }
  return { answers };
};

async function speak(
  engine: MLCEngineInterface,
  message: string,
  decision: Decision,
  onDelta: (delta: string) => void,
) {
  await streamChat(engine, chatPrompt(message, decision), onDelta);
}

function finishOpening() {
  if (!welcomeDone || !surfaceDone) return;
  const released = releaseDecision({ ...gate, decisionReady: true });
  gate = released.gate;
  if (released.run) {
    void runTurn(released.run);
    return;
  }
  running = false;
  setChatEnabled(gate.chatReady);
}

async function welcome() {
  const line = appendLine("");
  try {
    if (!chatEngine) return;
    await streamChat(chatEngine, welcomePrompt(preferenceText), (delta) => {
      line.textContent += delta;
      transcript.scrollTop = transcript.scrollHeight;
    });
    if (!line.textContent) line.textContent = "The page is ready.";
  } catch (error) {
    line.textContent = publicError(error);
  } finally {
    welcomeDone = true;
    finishOpening();
  }
}

async function decideSurface() {
  try {
    const page = decisionEngine ? await composePage(preferenceText, evaluateChoices) : fallbackSpec(preferenceText);
    paintSurface(page);
  } catch (error) {
    paintSurface(fallbackSpec(preferenceText));
    appendLine(publicError(error));
  } finally {
    surfaceDone = true;
    finishOpening();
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

/** The worker sits next to this page's client script, including on a project-site path. */
function engineWorker(): Worker {
  const script = document.querySelector<HTMLScriptElement>("script[src*='client.js']");
  const base = script?.src || new URL("assets/client.js", document.baseURI).href;
  return new Worker(new URL("worker.js", base), { type: "module" });
}

async function load(selection: Selection) {
  running = true;
  welcomeDone = false;
  surfaceDone = false;
  rows.chat = { role: "chat", label: modelLabel(selection.chat.modelId), fraction: 0, detail: "Waiting" };
  rows.decision = {
    role: "decision",
    label: modelLabel(selection.decision.modelId),
    fraction: 0,
    detail: "Waiting",
  };
  paintProgress();
  paintSurface(fallbackSpec(preferenceText));
  setChatEnabled(false);
  const chatWorker = engineWorker();
  const decisionWorker = engineWorker();
  const chatReady = CreateWebWorkerMLCEngine(chatWorker, selection.chat.modelId, {
    initProgressCallback: onProgress("chat"),
  })
    .then((engine) => {
      chatEngine = engine;
      rows.chat.fraction = 1;
      rows.chat.detail = "Ready";
      gate = { ...gate, chatReady: true };
      paintProgress();
      return welcome();
    })
    .catch((error) => {
      rows.chat.detail = publicError(error);
      paintProgress();
      welcomeDone = true;
      finishOpening();
    });
  const decisionReady = CreateWebWorkerMLCEngine(decisionWorker, selection.decision.modelId, {
    initProgressCallback: onProgress("decision"),
  })
    .then((engine) => {
      decisionEngine = engine;
      rows.decision.fraction = 1;
      rows.decision.detail = "Ready";
      paintProgress();
      return decideSurface();
    })
    .catch((error) => {
      rows.decision.detail = publicError(error);
      paintProgress();
      paintSurface(fallbackSpec(preferenceText));
      surfaceDone = true;
      finishOpening();
    });
  await Promise.all([chatReady, decisionReady]);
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

async function pullPreferences(): Promise<boolean> {
  const localRaw = preferences.get();
  const local = localRaw ? splitDocument(localRaw) : { revision: 0, text: "" };
  let remote = { revision: 0, text: DEFAULT_PREFERENCES };
  try {
    const response = await fetch("/api/preferences");
    if (response.ok) {
      const body = await response.json();
      if (body && typeof body.text === "string" && Number.isInteger(body.revision)) {
        remote = { revision: body.revision, text: body.text };
      }
    }
  } catch {
    // The browser copy stands when the sync is unreachable.
  }
  let next = local.text.trim() ? local : { revision: 0, text: "" };
  if (
    remote.revision > next.revision ||
    (remote.revision === next.revision && remote.revision > 0 && remote.text !== next.text)
  ) {
    next = remote;
  } else if (!next.text.trim()) {
    next = { revision: 1, text: DEFAULT_PREFERENCES };
  } else if (next.revision < 1) {
    next = { revision: 1, text: next.text };
  }
  try {
    next = { revision: next.revision, text: normalizePreferenceText(next.text) };
  } catch {
    next = { revision: Math.max(next.revision, 1), text: DEFAULT_PREFERENCES };
  }
  if (next.revision > remote.revision) {
    await fetch("/api/preferences", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: next.revision, text: next.text }),
    }).catch(() => undefined);
  }
  preferences.set(joinDocument(next.revision, next.text));
  const changed = next.text !== preferenceText;
  preferenceText = next.text;
  return changed;
}

async function refreshPreferences() {
  if (running) return;
  const changed = await pullPreferences();
  if (!changed || running) return;
  if (!decisionEngine) {
    paintSurface(fallbackSpec(preferenceText));
    return;
  }
  running = true;
  setChatEnabled(false);
  try {
    paintSurface(await composePage(preferenceText, evaluateChoices));
  } catch (error) {
    paintSurface(fallbackSpec(preferenceText));
    appendLine(publicError(error));
  } finally {
    running = false;
    setChatEnabled(gate.chatReady);
  }
}

const detected = await detect();
webgpu = detected.webgpu;
features = detected.features;
await pullPreferences();
setChatEnabled(false);
const saved = parseSelection(localStorage.getItem(STORAGE_KEY), features);
if (saved && webgpu) {
  void load(saved);
} else {
  paintSurface(fallbackSpec(preferenceText));
  paintPicker();
  dialog.showModal();
}

window.addEventListener("focus", () => {
  void refreshPreferences();
});
