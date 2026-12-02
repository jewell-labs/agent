import { defineCatalog, defineSchema } from "@json-render/core";
import { button } from "@ui-sdk/core/button";
import { z } from "zod";
import {
  canContinue,
  progressRows,
  visibleModels,
  type ProgressRow,
  type Role,
} from "./providers.js";

if (typeof button !== "function") {
  throw new Error("button behavior missing");
}

/** The UI SDK button behavior's default type. This page has no document adapter. */
export const buttonType = "button" as const;

const schema = defineSchema((s) => ({
  spec: s.object({
    root: s.string(),
    elements: s.record(
      s.object({
        type: s.string(),
        props: s.record(s.any()),
        children: s.array(s.string()),
      }),
    ),
  }),
  catalog: s.object({
    components: s.map({
      props: s.zod(),
      description: s.string(),
    }),
  }),
}));

export const catalog = defineCatalog(schema, {
  components: {
    Stack: {
      props: z.object({}),
      description: "A column",
    },
    Heading: {
      props: z.object({ text: z.string() }),
      description: "A heading",
    },
    Note: {
      props: z.object({ text: z.string() }),
      description: "A short explanation",
    },
    Choice: {
      props: z.object({
        group: z.enum(["chat", "decision"]),
        modelId: z.string(),
        label: z.string(),
        checked: z.boolean(),
      }),
      description: "One model in a role",
    },
    Button: {
      props: z.object({
        label: z.string(),
        disabled: z.boolean(),
      }),
      description: "Continue and download",
    },
    Progress: {
      props: z.object({
        label: z.string(),
        fraction: z.number(),
        detail: z.string(),
      }),
      description: "Download progress for one model",
    },
  },
});

export type Spec = {
  root: string;
  elements: Record<string, { type: string; props: Record<string, unknown>; children: string[] }>;
};

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    if (char === '"') return "&quot;";
    return "&#39;";
  });
}

export function renderSpec(page: Spec): string {
  const checked = catalog.validate(page);
  if (!checked.success) {
    throw new Error("The provider spec does not match the catalog");
  }
  const walk = (key: string): string => {
    const element = page.elements[key];
    const children = element.children.map((child) => walk(child)).join("");
    if (element.type === "Heading") {
      return `<h2>${escapeText(String(element.props.text))}</h2>${children}`;
    }
    if (element.type === "Note") {
      return `<p>${escapeText(String(element.props.text))}</p>${children}`;
    }
    if (element.type === "Choice") {
      const group = String(element.props.group);
      const modelId = String(element.props.modelId);
      const checkedAttr = element.props.checked === true ? " checked" : "";
      return `<label><input type="radio" name="${escapeText(group)}" value="${escapeText(modelId)}"${checkedAttr}> ${escapeText(String(element.props.label))}</label>${children}`;
    }
    if (element.type === "Button") {
      const disabled = element.props.disabled === true ? " disabled" : "";
      return `<button type="${buttonType}" data-action="download"${disabled}>${escapeText(String(element.props.label))}</button>${children}`;
    }
    if (element.type === "Progress") {
      const fraction = Number(element.props.fraction);
      const label = String(element.props.label);
      return `<label>${escapeText(label)}<progress max="1" value="${fraction}" aria-label="${escapeText(label)}"></progress></label><p>${escapeText(String(element.props.detail))}</p>${children}`;
    }
    return `<div>${children}</div>`;
  };
  return walk(page.root);
}

function element(
  type: string,
  props: Record<string, unknown>,
  children: string[] = [],
): Spec["elements"][string] {
  return { type, props, children };
}

export function renderPicker(input: {
  webgpu: boolean;
  features: readonly string[];
  chatId: string;
  decisionId: string;
}): string {
  const visible = visibleModels(input.features);
  const elements: Spec["elements"] = {
    page: element("Stack", {}, ["title", "note"]),
    title: element("Heading", { text: "Choose a chat model and a decision model" }),
    note: element("Note", {
      text: input.webgpu
        ? "Your choice stays in this browser. The model files stay in the WebLLM cache."
        : "This browser has no WebGPU, so these models cannot load.",
    }),
  };
  const page = elements.page;
  const addGroup = (role: Role, heading: string, models: typeof visible.chat, selected: string) => {
    const headingId = `${role}-heading`;
    page.children.push(headingId);
    elements[headingId] = element("Heading", { text: heading });
    for (const model of models) {
      const id = `${role}-${model.id}`;
      page.children.push(id);
      elements[id] = element("Choice", {
        group: role,
        modelId: model.id,
        label: model.label,
        checked: model.id === selected,
      });
    }
  };
  addGroup("chat", "Chat model", visible.chat, input.chatId);
  addGroup("decision", "Decision model", visible.decision, input.decisionId);
  page.children.push("continue");
  elements.continue = element("Button", {
    label: "Continue and download",
    disabled: !canContinue(input.webgpu, input.chatId, input.decisionId, input.features),
  });
  return renderSpec({ root: "page", elements });
}

export function renderProgress(rows: ProgressRow[]): string {
  const ready = progressRows(rows);
  const elements: Spec["elements"] = {
    page: element("Stack", {}, ["title"]),
    title: element("Heading", { text: "Models" }),
  };
  for (const row of ready) {
    const id = `progress-${row.role}`;
    elements.page.children.push(id);
    elements[id] = element("Progress", {
      label: row.label,
      fraction: row.fraction,
      detail: row.detail,
    });
  }
  return renderSpec({ root: "page", elements });
}
