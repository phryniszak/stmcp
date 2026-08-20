import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseMiLine, parseMiValue } from "../src/process/miParser.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureLines = readFileSync(join(here, "fixtures", "mi-lines.txt"), "utf8")
  .split("\n")
  .filter((l) => l.length > 0 && !l.startsWith("#"));

describe("parseMiLine — real captured fixtures", () => {
  it("parses the gdb startup banner as a console stream record", () => {
    const rec = parseMiLine(fixtureLines[0]!);
    expect(rec).toEqual({
      kind: "stream",
      streamKind: "console",
      text: "GNU gdb (GNU Tools for STM32 14.3.rel1.20251027-0700) 15.2.90.20241229-git\n",
    });
  });

  it("parses a log-stream record", () => {
    const rec = parseMiLine(fixtureLines[1]!);
    expect(rec).toEqual({ kind: "stream", streamKind: "log", text: "/dev/null: Invalid argument.\n" });
  });

  it("parses a notify async record", () => {
    const rec = parseMiLine(fixtureLines[2]!);
    expect(rec).toEqual({ kind: "async", asyncKind: "notify", token: null, cls: "thread-group-added", results: { id: "i1" } });
  });

  it("parses a bare ^done with no results (gdb-version sentinel)", () => {
    const rec = parseMiLine(fixtureLines[3]!);
    expect(rec).toEqual({ kind: "result", token: 1, cls: "done", results: {} });
  });

  it("parses ^done,value=\"2\" (data-evaluate-expression 1+1)", () => {
    const rec = parseMiLine(fixtureLines[4]!);
    expect(rec).toEqual({ kind: "result", token: 2, cls: "done", results: { value: "2" } });
  });

  it("parses ^error with an escaped-quote message", () => {
    const rec = parseMiLine(fixtureLines[5]!);
    expect(rec).toEqual({
      kind: "result",
      token: 3,
      cls: "error",
      results: { msg: 'No symbol table is loaded.  Use the "file" command.' },
    });
  });

  it("parses ^exit", () => {
    const rec = parseMiLine(fixtureLines[6]!);
    expect(rec).toEqual({ kind: "result", token: 4, cls: "exit", results: {} });
  });

  it("parses the bare (gdb) prompt", () => {
    const rec = parseMiLine(fixtureLines[7]!);
    expect(rec).toEqual({ kind: "prompt" });
  });
});

describe("parseMiLine — synthetic grammar coverage", () => {
  it("parses a *stopped exec-async record with a nested tuple (breakpoint-hit)", () => {
    const line =
      '*stopped,reason="breakpoint-hit",disp="keep",bkptno="1",frame={addr="0x08000200",func="main",args=[]},thread-id="1",stopped-threads="all"';
    const rec = parseMiLine(line);
    expect(rec.kind).toBe("async");
    if (rec.kind !== "async") throw new Error("unreachable");
    expect(rec.asyncKind).toBe("exec");
    expect(rec.cls).toBe("stopped");
    expect(rec.results.reason).toBe("breakpoint-hit");
    expect(rec.results.bkptno).toBe("1");
    expect(rec.results.frame).toEqual({ addr: "0x08000200", func: "main", args: [] });
  });

  it("parses ^done with a breakpoint tuple (break-insert)", () => {
    const line =
      '^done,bkpt={number="1",type="breakpoint",disp="keep",enabled="y",addr="0x08000200",func="main",file="main.c",line="42",times="0"}';
    const rec = parseMiLine(line);
    expect(rec.kind).toBe("result");
    if (rec.kind !== "result") throw new Error("unreachable");
    expect(rec.cls).toBe("done");
    const bkpt = rec.results.bkpt as Record<string, unknown>;
    expect(bkpt.number).toBe("1");
    expect(bkpt.func).toBe("main");
    expect(bkpt.line).toBe("42");
  });

  it("parses a list of tuples (stack-list-frames-like)", () => {
    const line = '^done,stack=[frame={level="0",addr="0x1"},frame={level="1",addr="0x2"}]';
    const rec = parseMiLine(line);
    if (rec.kind !== "result") throw new Error("unreachable");
    expect(rec.results.stack).toEqual([
      { level: "0", addr: "0x1" },
      { level: "1", addr: "0x2" },
    ]);
  });

  it("parses an empty tuple and empty list", () => {
    const line = "^done,a={},b=[]";
    const rec = parseMiLine(line);
    if (rec.kind !== "result") throw new Error("unreachable");
    expect(rec.results).toEqual({ a: {}, b: [] });
  });

  it("returns 'other' for unparseable garbage instead of throwing", () => {
    const rec = parseMiLine("this is not an MI line at all {{{");
    expect(rec.kind).toBe("other");
  });

  it("never throws on malformed/truncated tuples", () => {
    expect(() => parseMiLine('^done,a={foo="bar"')).not.toThrow();
    expect(parseMiLine('^done,a={foo="bar"').kind).toBe("other");
  });
});

describe("parseMiValue", () => {
  it("parses a quoted const with escaped characters", () => {
    const [val, end] = parseMiValue('"line1\\nline2"', 0);
    expect(val).toBe("line1\nline2");
    expect(end).toBe('"line1\\nline2"'.length);
  });
});
