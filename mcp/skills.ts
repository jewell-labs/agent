import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { agentError, type AgentCode } from "./errors.js";

const LIGHT_CAP = 2 * 1024;
const FILE_CAP = 256 * 1024;
const RAW_HOST = "raw.githubusercontent.com";

export type SkillSource = "server" | "remote";

export type ListedSkill = {
  name: string;
  source: SkillSource;
  description: string;
};

export type SkillDeps = {
  root: string;
  fetch: typeof fetch;
};

type RemoteRef = { repo: string; path: string; ref: string };

type Heading = { title: string; body: string };

type SkillDoc = {
  name: string;
  description: string;
  headings: Heading[];
};

type Dig = { section?: string; path?: string };

function insideRoot(root: string, input: string): string {
  const abs = resolve(root, input);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw agentError("path_escapes");
  }
  return abs;
}

function assertSkillName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) {
    throw agentError("skill_unknown");
  }
}

/** A repo-relative path with no parent segments and no other host. */
function assertRelative(input: string, code: AgentCode = "path_escapes"): void {
  if (
    input.length === 0 ||
    input.startsWith("/") ||
    input.includes("\\") ||
    input.includes("://") ||
    input.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw agentError(code);
  }
}

function assertRepo(repo: string): void {
  if (!/^(?:vercel-labs\/[A-Za-z0-9._-]+|statelyai\/skills)$/.test(repo)) {
    throw agentError("path_escapes", "That skill source is not allowed.");
  }
}

function rawUrl(repo: string, ref: string, filePath: string): string {
  assertRepo(repo);
  assertRelative(ref);
  assertRelative(filePath);
  const url = new URL(`https://${RAW_HOST}/${repo}/${ref}/${filePath}`);
  if (url.host !== RAW_HOST || !url.pathname.startsWith(`/${repo}/${ref}/`)) {
    throw agentError("path_escapes", "That skill source is not allowed.");
  }
  return url.toString();
}

function field(yaml: string, key: string): string {
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(new RegExp(`^${key}:\\s*(.*)$`));
    if (!match) continue;
    const rest = match[1].trim();
    if (rest === "" || rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const chunks: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === "") {
          chunks.push("");
          continue;
        }
        if (!/^\s/.test(lines[j])) break;
        chunks.push(lines[j].trim());
      }
      const joiner = rest.startsWith("|") ? "\n" : " ";
      return chunks.join(joiner).trim();
    }
    return rest.replace(/^["']|["']$/g, "");
  }
  return "";
}

/** Frontmatter plus headings. Section bodies stay on the headings, not in the light form. */
export function parseSkill(markdown: string): SkillDoc {
  if (!markdown.startsWith("---\n")) {
    throw agentError("skill_unknown");
  }
  const end = markdown.indexOf("\n---\n", 4);
  if (end < 0) throw agentError("skill_unknown");
  const yaml = markdown.slice(4, end);
  const body = markdown.slice(end + 5);
  const name = field(yaml, "name");
  const description = field(yaml, "description");
  if (!name || !description) throw agentError("skill_unknown");

  const headings: Heading[] = [];
  let current: Heading | undefined;
  let fence = false;
  const chunks: string[] = [];
  const flush = () => {
    if (!current) return;
    current.body = chunks.join("\n").trim();
    chunks.length = 0;
  };
  for (const line of body.split("\n")) {
    if (line.startsWith("```")) {
      fence = !fence;
      if (current) chunks.push(line);
      continue;
    }
    const heading = fence ? null : line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      flush();
      current = { title: heading[2], body: "" };
      headings.push(current);
      continue;
    }
    if (current) chunks.push(line);
  }
  flush();
  return { name, description, headings };
}

function outline(doc: SkillDoc): string[] {
  return doc.headings.map((heading) => {
    const level = 1;
    return `${"#".repeat(level)} ${heading.title}`;
  });
}

function outlineWithLevels(markdown: string, doc: SkillDoc): string[] {
  const lines: string[] = [];
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      fence = !fence;
      continue;
    }
    const heading = fence ? null : line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading && doc.headings.some((item) => item.title === heading[2])) {
      lines.push(`${heading[1]} ${heading[2]}`);
    }
  }
  return lines.length > 0 ? lines : outline(doc);
}

function lightText(name: string, source: SkillSource, doc: SkillDoc, headings: string[]): string {
  let kept = headings.slice();
  let description = doc.description;
  const pack = () =>
    JSON.stringify({ name, source, description, outline: kept });
  let text = pack();
  while (Buffer.byteLength(text, "utf8") > LIGHT_CAP && kept.length > 0) {
    kept = kept.slice(0, -1);
    text = pack();
  }
  while (Buffer.byteLength(text, "utf8") > LIGHT_CAP && description.length > 0) {
    description = description.slice(0, -40);
    text = pack();
  }
  return text;
}

function sectionTitle(section: string): string {
  return section.replace(/^#{1,6}\s+/, "").trim();
}

async function readRemote(deps: SkillDeps, ref: RemoteRef, file: string): Promise<string> {
  const url = rawUrl(ref.repo, ref.ref, `${ref.path}/${file}`);
  const response = await deps.fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    if (file === "SKILL.md") throw agentError("skill_unknown");
    throw agentError("path_escapes", "That file is not in the skill.");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > FILE_CAP) {
    throw agentError("path_escapes", "That skill file is larger than 256 KiB.");
  }
  return new TextDecoder().decode(bytes);
}

async function loadRemoteRefs(root: string): Promise<Record<string, RemoteRef>> {
  let raw: string;
  try {
    raw = await readFile(resolve(root, "skills/remote.json"), "utf8");
  } catch {
    return {};
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const refs: Record<string, RemoteRef> = {};
  for (const [name, value] of Object.entries(parsed)) {
    assertSkillName(name);
    if (!value || typeof value !== "object") {
      throw agentError("path_escapes", "That skill ref is invalid.");
    }
    const ref = value as Partial<RemoteRef>;
    if (typeof ref.repo !== "string" || typeof ref.path !== "string" || typeof ref.ref !== "string") {
      throw agentError("path_escapes", "That skill ref is invalid.");
    }
    assertRepo(ref.repo);
    assertRelative(ref.path);
    assertRelative(ref.ref);
    refs[name] = { repo: ref.repo, path: ref.path, ref: ref.ref };
  }
  return refs;
}

async function serverSkillNames(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(resolve(root, "skills"), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

async function readServerMarkdown(root: string, name: string, file: string): Promise<string> {
  assertSkillName(name);
  assertRelative(file);
  const abs = insideRoot(root, `skills/${name}/${file}`);
  const skillRoot = resolve(root, "skills", name);
  const rel = relative(skillRoot, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw agentError("path_escapes", "That path leaves the skill directory.");
  }
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch {
    if (file === "SKILL.md") throw agentError("skill_unknown");
    throw agentError("path_escapes", "That file is not in the skill.");
  }
  if (Buffer.byteLength(text, "utf8") > FILE_CAP) {
    throw agentError("path_escapes", "That skill file is larger than 256 KiB.");
  }
  return text;
}

function render(name: string, source: SkillSource, markdown: string, dig: Dig): string {
  const doc = parseSkill(markdown);
  if (source === "server" && doc.name !== name) throw agentError("skill_unknown");
  if (dig.section === undefined) {
    return lightText(name, source, doc, outlineWithLevels(markdown, doc));
  }
  const title = sectionTitle(dig.section);
  const heading = doc.headings.find((item) => item.title === title);
  if (!heading) {
    const lines = outlineWithLevels(markdown, doc);
    throw agentError("skill_section_unknown", `That section is not in the outline.\n${lines.join("\n")}`);
  }
  return heading.body;
}

export async function listSkills(deps: SkillDeps): Promise<ListedSkill[]> {
  const listed: ListedSkill[] = [];
  for (const name of await serverSkillNames(deps.root)) {
    const markdown = await readServerMarkdown(deps.root, name, "SKILL.md");
    const doc = parseSkill(markdown);
    if (doc.name !== name) continue;
    listed.push({ name, source: "server", description: doc.description });
  }
  const refs = await loadRemoteRefs(deps.root);
  for (const name of Object.keys(refs).sort()) {
    if (listed.some((item) => item.name === name)) continue;
    try {
      const markdown = await readRemote(deps, refs[name], "SKILL.md");
      const doc = parseSkill(markdown);
      listed.push({ name, source: "remote", description: doc.description });
    } catch {
      // One dead remote ref must not hide the server skills.
    }
  }
  return listed;
}

export async function readSkill(deps: SkillDeps, name: string, dig: Dig = {}): Promise<string> {
  assertSkillName(name);
  if (dig.section !== undefined && dig.path !== undefined) {
    throw agentError("skill_section_unknown", "Pass a section or a path, not both.");
  }
  if (dig.path !== undefined) {
    assertRelative(dig.path);
    const serverNames = await serverSkillNames(deps.root);
    if (serverNames.includes(name)) {
      return readServerMarkdown(deps.root, name, dig.path);
    }
    const refs = await loadRemoteRefs(deps.root);
    const ref = refs[name];
    if (!ref) throw agentError("skill_unknown");
    const filePath = `${ref.path}/${dig.path}`;
    if (!filePath.startsWith(`${ref.path}/`)) throw agentError("path_escapes");
    return readRemote(deps, ref, dig.path);
  }
  const serverNames = await serverSkillNames(deps.root);
  if (serverNames.includes(name)) {
    const markdown = await readServerMarkdown(deps.root, name, "SKILL.md");
    return render(name, "server", markdown, dig);
  }
  const refs = await loadRemoteRefs(deps.root);
  const ref = refs[name];
  if (!ref) throw agentError("skill_unknown");
  const markdown = await readRemote(deps, ref, "SKILL.md");
  return render(name, "remote", markdown, dig);
}
