import { experimental_composeSpec, type Experimental_CompositionEvaluator } from "@json-render/core";
import { catalog, type Spec } from "./catalog.js";
import { noteText, shownItems } from "./preferences.js";

type Candidate = {
  id: string;
  description: string;
  element: { type: string; props: Record<string, unknown> };
  root?: boolean;
};

export function surfaceCandidates(preferences: string): Candidate[] {
  return [
    {
      id: "stack",
      description: "A column for the page",
      root: true,
      element: { type: "Stack", props: {} },
    },
    {
      id: "heading",
      description: "The page heading",
      root: false,
      element: { type: "Heading", props: { text: "Agent" } },
    },
    {
      id: "note",
      description: "A short note from the UI preferences",
      root: false,
      element: { type: "Note", props: { text: noteText(preferences) } },
    },
  ];
}

function surfaceCatalog() {
  const components = catalog.data.components as Record<string, { props: unknown; slots?: readonly string[] }>;
  return {
    data: {
      components: {
        Stack: { ...components.Stack, slots: ["default"] },
        Heading: { ...components.Heading, slots: [] },
        Note: { ...components.Note, slots: [] },
      },
    },
    validate(spec: unknown) {
      if (!spec || typeof spec !== "object") return { success: false as const };
      const { state: _state, ...rest } = spec as { state?: unknown };
      return catalog.validate(rest);
    },
  };
}

export function fallbackSpec(preferences: string): Spec {
  const show = shownItems(preferences);
  const heading = show.size === 0 || show.has("Heading");
  const note = show.size === 0 || show.has("Note");
  const children: string[] = [];
  const elements: Spec["elements"] = {
    page: { type: "Stack", props: {}, children },
  };
  if (heading) {
    children.push("heading");
    elements.heading = { type: "Heading", props: { text: "Agent" }, children: [] };
  }
  if (note) {
    children.push("note");
    elements.note = { type: "Note", props: { text: noteText(preferences) }, children: [] };
  }
  return { root: "page", elements };
}

function visible(spec: Spec): boolean {
  return Object.values(spec.elements).some((element) => element.type === "Heading" || element.type === "Note");
}

function asSpec(value: {
  root: string;
  elements: Record<string, { type: string; props?: Record<string, unknown>; children?: string[] }>;
}): Spec {
  const elements: Spec["elements"] = {};
  for (const [key, element] of Object.entries(value.elements)) {
    elements[key] = {
      type: element.type,
      props: { ...(element.props ?? {}) },
      children: [...(element.children ?? [])],
    };
  }
  return { root: value.root, elements };
}

export function composePrompt(preferences: string): string {
  return `USER_PREFERENCES.md:\n${preferences.trim().slice(0, 800)}\nInclude Heading when the preferences show a heading. Include Note when the preferences show a note. Omit an item the preferences do not show.`;
}

/** The decision model picks catalog items. A spec with nothing to show uses the document. */
export async function composePage(
  preferences: string,
  evaluate: Experimental_CompositionEvaluator,
): Promise<Spec> {
  let latest: Spec | null = null;
  try {
    for await (const event of experimental_composeSpec({
      catalog: surfaceCatalog(),
      candidates: surfaceCandidates(preferences),
      prompt: composePrompt(preferences),
      evaluate,
      maxSteps: 2,
      maxElements: 4,
    })) {
      if (event.type === "complete" && event.stopReason === "unavailable") {
        latest = null;
        continue;
      }
      if (event.spec?.root) latest = asSpec(event.spec);
    }
  } catch {
    return fallbackSpec(preferences);
  }
  if (!latest || !visible(latest)) return fallbackSpec(preferences);
  return latest;
}
