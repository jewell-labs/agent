import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "@vercel/error";
import { publicText } from "./errors.js";
import {
  assertStateCommit,
  compareConfig,
  parseStatus,
  stateCheck,
  stateRead,
  stateSave,
  type GitView,
  type StateDeps,
  type StateRunner,
} from "./state.js";

const SPEC = "---- MODULE Door ----\nVARIABLE status\n====\n";
const SAFE = "SPECIFICATION Spec\nINVARIANT TypeOK\nCONSTANT N = 2\n";
const HELD = {
  checker: { complete: true },
  rules: [{ name: "TypeOK", outcome: "holds" }],
};

function git(show: GitView["show"], staged: GitView["staged"] = async () => []): GitView {
  return { show, staged };
}

async function fixture(): Promise<{ root: string; deps: StateDeps; ran: { n: number } }> {
  const root = await mkdtemp(join(process.cwd(), "var/state-test-"));
  const ran = { n: 0 };
  const runner: StateRunner = async ({ out }) => {
    ran.n += 1;
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "check-result.json"), JSON.stringify(HELD));
    await writeFile(join(out, "graph.json"), JSON.stringify({ id: "door" }));
    return { exitCode: 0, stderr: "" };
  };
  const deps: StateDeps = {
    root,
    fetch,
    runner,
    studio: { call: async () => ({ machineId: "m1" }) },
    git: git(async () => undefined),
  };
  return { root, deps, ran };
}

describe("state checks", () => {
  test("a dropped invariant or a smaller constant never reaches the checker", async () => {
    expect(() => compareConfig("INVARIANT TypeOK\nINVARIANT Safety\n", "INVARIANT TypeOK\n")).toThrow();
    let dropped: unknown;
    try {
      compareConfig("INVARIANT TypeOK\nINVARIANT Safety\n", "INVARIANT TypeOK\n");
    } catch (error) {
      dropped = error;
    }
    expect(hasCode(dropped, "state_invariant_dropped")).toBe(true);
    expect(publicText(dropped)).toContain("Safety");
    expect(publicText(dropped)).not.toContain("127.0.0.1");

    let shrunk: unknown;
    try {
      compareConfig("INVARIANT TypeOK\nCONSTANT N = 2\n", "INVARIANT TypeOK\nCONSTANT N = 1\n");
    } catch (error) {
      shrunk = error;
    }
    expect(hasCode(shrunk, "state_bounds")).toBe(true);
    expect(publicText(shrunk)).toContain("N");

    compareConfig("INVARIANT TypeOK\nCONSTANT N = 2\n", "INVARIANT TypeOK\nINVARIANT Safety\nCONSTANT N = 3\n");
    let empty: unknown;
    try {
      compareConfig(undefined, "SPECIFICATION Spec\n");
    } catch (error) {
      empty = error;
    }
    expect(hasCode(empty, "state_invariant_missing")).toBe(true);
  });

  test("a finished hold writes a receipt and a timeout does not", async () => {
    const { root, deps, ran } = await fixture();
    try {
      await writeFile(join(root, "Door.tla"), SPEC);
      await writeFile(join(root, "Door.cfg"), SAFE);
      const held = await stateCheck(deps, { spec: "Door.tla" });
      expect(held).toContain('"verdict":"holds"');
      expect(held).toContain("finite check");
      expect(held).toContain("var/state-runs/");
      expect(held).not.toMatch(/127\.0\.0\.1|localhost:\d/);
      expect(ran.n).toBe(1);
      const receipts = await readdir(join(root, "var/state-receipts"));
      expect(receipts).toHaveLength(1);
      expect(await readFile(join(root, "var/state-receipts", receipts[0]), "utf8")).toContain("holds");

      deps.runner = async ({ out }) => {
        ran.n += 1;
        await mkdir(out, { recursive: true });
        await writeFile(
          join(out, "check-result.json"),
          JSON.stringify({
            checker: { complete: false },
            rules: [{ name: "TypeOK", outcome: "not-checked" }],
          }),
        );
        return { exitCode: 0, stderr: "http://127.0.0.1:7358/app" };
      };
      let unfinished: unknown;
      try {
        await stateCheck(deps, { spec: "Door.tla" });
      } catch (error) {
        unfinished = error;
      }
      expect(hasCode(unfinished, "state_not_checked")).toBe(true);
      expect(publicText(unfinished)).not.toContain("127.0.0.1");
      expect(await readdir(join(root, "var/state-receipts"))).toHaveLength(1);

      deps.git = git(async () => "INVARIANT TypeOK\nCONSTANT N = 3\n");
      let weaker: unknown;
      try {
        await stateCheck(deps, { spec: "Door.tla" });
      } catch (error) {
        weaker = error;
      }
      expect(hasCode(weaker, "state_bounds")).toBe(true);
      expect(ran.n).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a broken trace is returned with links removed, and commit requires that receipt", async () => {
    const { root, deps } = await fixture();
    try {
      await writeFile(join(root, "Door.tla"), SPEC);
      await writeFile(join(root, "Door.cfg"), SAFE);
      deps.runner = async ({ out }) => {
        await mkdir(out, { recursive: true });
        await writeFile(
          join(out, "check-result.json"),
          JSON.stringify({
            checker: { complete: true },
            rules: [{ name: "TypeOK", outcome: "broken" }],
            counterexamples: [{ link: "http://127.0.0.1:7358/app", step: "open" }],
          }),
        );
        return { exitCode: 0, stderr: "" };
      };
      const broken = await stateCheck(deps, { spec: "Door.tla" });
      expect(broken).toContain('"verdict":"broken"');
      expect(broken).toContain("open");
      expect(broken).not.toContain("127.0.0.1");

      const files = new Map<string, string>([
        ["HEAD:Door.tla", SPEC],
        ["HEAD:Door.cfg", SAFE],
        ["INDEX:Door.tla", SPEC],
        ["INDEX:Door.cfg", SAFE],
      ]);
      deps.git = git(
        async (rev, path) => files.get(`${rev}:${path}`),
        async () => [{ status: "change", path: "Door.cfg" }],
      );
      await assertStateCommit(deps);

      files.set("INDEX:Door.cfg", "INVARIANT TypeOK\nCONSTANT N = 1\n");
      let commit: unknown;
      try {
        await assertStateCommit(deps);
      } catch (error) {
        commit = error;
      }
      expect(hasCode(commit, "state_bounds")).toBe(true);

      files.set("INDEX:Door.cfg", SAFE);
      deps.git = git(
        async (rev, path) => files.get(`${rev}:${path}`),
        async () => [{ status: "delete", path: "Door.cfg" }],
      );
      let removed: unknown;
      try {
        await assertStateCommit(deps);
      } catch (error) {
        removed = error;
      }
      expect(hasCode(removed, "state_invariant_dropped")).toBe(true);

      expect(parseStatus("R100\tDoor.cfg\tGate.cfg\n")).toEqual([
        { status: "change", path: "Gate.cfg", from: "Door.cfg" },
      ]);
      const renamedFiles = new Map<string, string>([
        ["HEAD:Door.cfg", "INVARIANT TypeOK\nINVARIANT Safety\nCONSTANT N = 2\n"],
        ["HEAD:Door.tla", SPEC],
        ["INDEX:Gate.cfg", "INVARIANT TypeOK\nCONSTANT N = 2\n"],
        ["INDEX:Gate.tla", SPEC],
      ]);
      deps.git = git(
        async (rev, path) => renamedFiles.get(`${rev}:${path}`),
        async () => [
          { status: "change", path: "Gate.cfg", from: "Door.cfg" },
          { status: "change", path: "Gate.tla", from: "Door.tla" },
        ],
      );
      let renamed: unknown;
      try {
        await assertStateCommit(deps);
      } catch (error) {
        renamed = error;
      }
      expect(hasCode(renamed, "state_invariant_dropped")).toBe(true);
      expect(publicText(renamed)).toContain("Safety");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("studio save keeps the agent- name and strips a viewer link", async () => {
    const { root, deps } = await fixture();
    try {
      const run = join(root, "var/state-runs/sample");
      await mkdir(run, { recursive: true });
      await writeFile(join(run, "check-result.json"), JSON.stringify(HELD));
      await writeFile(join(run, "graph.json"), JSON.stringify({ id: "door" }));
      let called = "";
      deps.studio = {
        call: async (name, args) => {
          called = name;
          expect(args).toMatchObject({ name: "agent-door" });
          return { machineId: "m1", url: "http://127.0.0.1:7358/app" };
        },
      };
      const saved = await stateSave(deps, { name: "agent-door", graph: "var/state-runs/sample/graph.json" });
      expect(saved).toBe(JSON.stringify({ name: "agent-door", saved: true }));
      expect(saved).not.toContain("127.0.0.1");
      expect(called).toBe("save_stately_check_result");

      deps.studio = {
        call: async (name, args) => {
          if (name === "list_machines") return { machines: [{ source: { path: "agent-door.json" } }] };
          if (name === "get_machine" && args.path === "agent-door.json") {
            return { graph: { id: "door" }, url: "http://127.0.0.1:7358/app" };
          }
          return {};
        },
      };
      const read = await stateRead(deps, { name: "agent-door" });
      expect(read).toContain("door");
      expect(read).not.toContain("127.0.0.1");
      expect(read).toContain("[local]");

      let refused: unknown;
      try {
        await stateSave(deps, { name: "player", graph: "var/state-runs/sample/graph.json" });
      } catch (error) {
        refused = error;
      }
      expect(hasCode(refused, "state_name")).toBe(true);

      let escaped: unknown;
      try {
        await stateCheck(deps, { spec: "../Door.tla" });
      } catch (error) {
        escaped = error;
      }
      expect(hasCode(escaped, "path_escapes")).toBe(true);
      expect(publicText(escaped)).not.toContain("..");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
