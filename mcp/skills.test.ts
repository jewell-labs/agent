import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "@vercel/error";
import { publicText } from "./errors.js";
import { listSkills, readSkill, type SkillDeps } from "./skills.js";

const REMOTE_MD = `---
name: demo
description: A remote demo skill.
---

# Demo

## Keep

Keep this sentence in the section.

## Drop

UNIQUE_BODY_TOKEN must stay out of the light read.
`;

function fakeFetch(calls: string[]): SkillDeps["fetch"] {
  return async (input) => {
    const url = String(input);
    calls.push(url);
    const host = new URL(url).host;
    if (host !== "raw.githubusercontent.com") {
      return new Response("no", { status: 404 });
    }
    if (url.endsWith("/SKILL.md")) return new Response(REMOTE_MD);
    if (url.endsWith("/skills/demo/references/rules.md")) return new Response("rule body");
    return new Response("missing", { status: 404 });
  };
}

describe("hybrid skills", () => {
  test("light read hides section bodies and a section read returns one body", async () => {
    const root = await mkdtemp(join(process.cwd(), "var/skill-test-"));
    const calls: string[] = [];
    try {
      await mkdir(join(root, "skills/local"), { recursive: true });
      await writeFile(
        join(root, "skills/local/SKILL.md"),
        `---
name: local
description: A server skill.
---

# Local

## First

FIRST_BODY stays in its section.

## Second

SECOND_BODY stays in its section.
`,
      );
      await writeFile(
        join(root, "skills/remote.json"),
        JSON.stringify({
          demo: { repo: "vercel-labs/agent-skills", path: "skills/demo", ref: "main" },
        }),
      );
      const deps: SkillDeps = { root, fetch: fakeFetch(calls) };
      const listed = await listSkills(deps);
      expect(listed).toContainEqual({ name: "local", source: "server", description: "A server skill." });
      expect(listed).toContainEqual({ name: "demo", source: "remote", description: "A remote demo skill." });

      const light = await readSkill(deps, "demo");
      expect(light).toContain("A remote demo skill.");
      expect(light).toContain("## Drop");
      expect(light).not.toContain("UNIQUE_BODY_TOKEN");
      expect(Buffer.byteLength(light, "utf8")).toBeLessThanOrEqual(2048);

      const section = await readSkill(deps, "demo", { section: "Keep" });
      expect(section).toContain("Keep this sentence");
      expect(section).not.toContain("UNIQUE_BODY_TOKEN");
      expect(section).not.toContain("A remote demo skill.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a parent path and a non-vercel-labs host fail before fetch", async () => {
    const root = await mkdtemp(join(process.cwd(), "var/skill-test-"));
    const calls: string[] = [];
    try {
      await mkdir(join(root, "skills"), { recursive: true });
      await writeFile(
        join(root, "skills/remote.json"),
        JSON.stringify({
          demo: { repo: "vercel-labs/agent-skills", path: "skills/demo", ref: "main" },
          evil: { repo: "evil.example/skills", path: "skills/evil", ref: "main" },
        }),
      );
      const deps: SkillDeps = { root, fetch: fakeFetch(calls) };
      let escaped: unknown;
      try {
        await readSkill(deps, "demo", { path: "../secret" });
      } catch (error) {
        escaped = error;
      }
      expect(hasCode(escaped, "path_escapes")).toBe(true);
      expect(publicText(escaped)).not.toContain("..");

      calls.length = 0;
      let foreign: unknown;
      try {
        await readSkill(deps, "evil");
      } catch (error) {
        foreign = error;
      }
      expect(hasCode(foreign, "path_escapes")).toBe(true);
      expect(publicText(foreign)).not.toContain("evil.example");
      expect(calls).toHaveLength(0);

      await writeFile(
        join(root, "skills/remote.json"),
        JSON.stringify({
          stately: { repo: "statelyai/skills", path: "skills/stately", ref: "main" },
        }),
      );
      calls.length = 0;
      const allowed = await readSkill(deps, "stately");
      expect(allowed).toContain("A remote demo skill.");
      expect(calls).toHaveLength(1);
      await writeFile(
        join(root, "skills/remote.json"),
        JSON.stringify({
          other: { repo: "statelyai/other", path: "skills/other", ref: "main" },
        }),
      );
      let other: unknown;
      try {
        await readSkill(deps, "other");
      } catch (error) {
        other = error;
      }
      expect(hasCode(other, "path_escapes")).toBe(true);
      expect(publicText(other)).not.toContain("statelyai");
      expect(calls).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an unknown section repeats the outline", async () => {
    const root = await mkdtemp(join(process.cwd(), "var/skill-test-"));
    try {
      await mkdir(join(root, "skills/local"), { recursive: true });
      await writeFile(
        join(root, "skills/local/SKILL.md"),
        `---
name: local
description: A server skill.
---

# Local

## Present

Present body.
`,
      );
      let missing: unknown;
      try {
        await readSkill({ root, fetch: fakeFetch([]) }, "local", { section: "Absent" });
      } catch (error) {
        missing = error;
      }
      expect(hasCode(missing, "skill_section_unknown")).toBe(true);
      expect(publicText(missing)).toContain("## Present");
      expect(publicText(missing)).not.toContain("Present body");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a dead remote ref still lists server skills", async () => {
    const root = await mkdtemp(join(process.cwd(), "var/skill-test-"));
    try {
      await mkdir(join(root, "skills/local"), { recursive: true });
      await writeFile(
        join(root, "skills/local/SKILL.md"),
        `---
name: local
description: A server skill.
---

# Local

## Present

Present body.
`,
      );
      await writeFile(
        join(root, "skills/remote.json"),
        JSON.stringify({
          demo: { repo: "vercel-labs/agent-skills", path: "skills/demo", ref: "main" },
          gone: { repo: "vercel-labs/agent-skills", path: "skills/gone", ref: "main" },
        }),
      );
      const listed = await listSkills({
        root,
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("/skills/gone/")) return new Response("missing", { status: 404 });
          if (url.endsWith("/SKILL.md")) return new Response(REMOTE_MD);
          return new Response("missing", { status: 404 });
        },
      });
      expect(listed.map((item) => item.name)).toEqual(["local", "demo"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
