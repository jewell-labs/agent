import { defineCatalog, defineSchema } from "@json-render/core";
import { z } from "zod";
import specJson from "./spec.json";

export const schema = defineSchema((s) => ({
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
    Heading: {
      props: z.object({ text: z.string() }),
      description: "Page heading",
    },
    Button: {
      props: z.object({ label: z.string() }),
      description: "Button",
    },
    Status: {
      props: z.object({ text: z.string() }),
      description: "Status line",
    },
  },
});

export type TinySpec = {
  root: string;
  elements: Record<string, { type: string; props: Record<string, string>; children: string[] }>;
};

export const spec = specJson as TinySpec;

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    if (char === '"') return "&quot;";
    return "&#39;";
  });
}

/** Render a validated spec. The button type is the UI SDK button behavior's default. */
export function renderPage(page: TinySpec, buttonType: "button"): string {
  const checked = catalog.validate(page);
  if (!checked.success) {
    throw new Error("The tiny spec does not match the catalog");
  }
  const walk = (key: string): string => {
    const element = page.elements[key];
    const children = element.children.map((child) => walk(child)).join("");
    if (element.type === "Heading") {
      return `<h1 id="heading">${escapeText(element.props.text)}</h1>${children}`;
    }
    if (element.type === "Button") {
      return `<button type="${buttonType}">${escapeText(element.props.label)}</button>${children}`;
    }
    if (element.type === "Status") {
      return `<p id="status">${escapeText(element.props.text)}</p>${children}`;
    }
    return children;
  };
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeText(page.elements.heading.props.text)}</title></head><body><main>${walk(page.root)}</main></body></html>`;
}
