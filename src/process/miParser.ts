/** Pure, dependency-free parser for GDB/MI (--interpreter=mi2) output lines.
 *
 * Grammar (simplified from the GDB manual, "GDB/MI Output Syntax"):
 *   result-record       ::= [token] "^" result-class ("," result)*
 *   exec-async-output    ::= [token] "*" async-class ("," result)*
 *   status-async-output  ::= [token] "+" async-class ("," result)*
 *   notify-async-output  ::= [token] "=" async-class ("," result)*
 *   stream-output        ::= ("~"|"@"|"&") c-string
 *   result               ::= variable "=" value
 *   value                ::= const | tuple | list
 *   const                ::= c-string
 *   tuple                ::= "{}" | "{" result ("," result)* "}"
 *   list                 ::= "[]" | "[" value ("," value)* "]" | "[" result ("," result)* "]"
 *
 * Never throws: malformed/unrecognized lines become { kind: "other", raw }.
 */
import type { MiRecord, MiResultClass } from "../types.js";

function unescapeCString(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "\\" && i + 1 < inner.length) {
      const next: string = inner[i + 1]!;
      switch (next) {
        case "n":
          out += "\n";
          i++;
          break;
        case "t":
          out += "\t";
          i++;
          break;
        case "r":
          out += "\r";
          i++;
          break;
        case "\\":
          out += "\\";
          i++;
          break;
        case '"':
          out += '"';
          i++;
          break;
        case "a":
          out += "\x07";
          i++;
          break;
        case "b":
          out += "\b";
          i++;
          break;
        case "f":
          out += "\f";
          i++;
          break;
        case "v":
          out += "\v";
          i++;
          break;
        default: {
          if (next >= "0" && next <= "7") {
            let j = i + 1;
            let oct = "";
            while (j < inner.length && oct.length < 3 && inner[j]! >= "0" && inner[j]! <= "7") {
              oct += inner[j];
              j++;
            }
            out += String.fromCharCode(parseInt(oct, 8));
            i = j - 1;
          } else {
            out += next;
            i++;
          }
        }
      }
    } else {
      out += c;
    }
  }
  return out;
}

/** Parses a C-string starting at str[pos] === '"'. Returns [unescaped value, index after closing quote]. */
function parseCStringAt(str: string, pos: number): [string, number] {
  let i = pos + 1;
  let raw = "";
  while (i < str.length) {
    if (str[i] === "\\" && i + 1 < str.length) {
      raw += str[i]! + str[i + 1]!;
      i += 2;
      continue;
    }
    if (str[i] === '"') {
      i++;
      break;
    }
    raw += str[i];
    i++;
  }
  return [unescapeCString(raw), i];
}

function parseVariableName(str: string, pos: number): [string, number] {
  const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(str.slice(pos));
  if (!m) throw new Error(`expected variable name at ${pos} in: ${str}`);
  return [m[0], pos + m[0].length];
}

export function parseMiValue(str: string, pos: number): [unknown, number] {
  const c = str[pos];
  if (c === '"') return parseCStringAt(str, pos);

  if (c === "{") {
    let i = pos + 1;
    const obj: Record<string, unknown> = {};
    if (str[i] === "}") return [obj, i + 1];
    for (;;) {
      const [key, kEnd] = parseVariableName(str, i);
      i = kEnd;
      if (str[i] !== "=") throw new Error(`expected '=' at ${i} in: ${str}`);
      i++;
      const [val, vEnd] = parseMiValue(str, i);
      obj[key] = val;
      i = vEnd;
      if (str[i] === ",") {
        i++;
        continue;
      }
      if (str[i] === "}") {
        i++;
        break;
      }
      throw new Error(`unexpected char '${str[i]}' at ${i} in tuple: ${str}`);
    }
    return [obj, i];
  }

  if (c === "[") {
    let i = pos + 1;
    if (str[i] === "]") return [[], i + 1];
    const values: unknown[] = [];
    for (;;) {
      // A list element is either a bare value, or a "key=value" result (common for e.g. [frame={...},frame={...}]).
      const m = /^[A-Za-z_][A-Za-z0-9_-]*=/.exec(str.slice(i));
      if (m) {
        i += m[0].length;
        const [val, vEnd] = parseMiValue(str, i);
        values.push(val);
        i = vEnd;
      } else {
        const [val, vEnd] = parseMiValue(str, i);
        values.push(val);
        i = vEnd;
      }
      if (str[i] === ",") {
        i++;
        continue;
      }
      if (str[i] === "]") {
        i++;
        break;
      }
      throw new Error(`unexpected char '${str[i]}' at ${i} in list: ${str}`);
    }
    return [values, i];
  }

  throw new Error(`unexpected value start '${c}' at ${pos} in: ${str}`);
}

function parseResultList(str: string, pos: number): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  let i = pos;
  if (i >= str.length) return obj;
  for (;;) {
    const [key, kEnd] = parseVariableName(str, i);
    i = kEnd;
    if (str[i] !== "=") throw new Error(`expected '=' at ${i} in: ${str}`);
    i++;
    const [val, vEnd] = parseMiValue(str, i);
    obj[key] = val;
    i = vEnd;
    if (str[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  return obj;
}

const RESULT_OR_ASYNC_RE = /^(\d*)([\^*+=])(.*)$/;
const STREAM_RE = /^([~@&])"/;

export function parseMiLine(rawLine: string): MiRecord {
  const line = rawLine.replace(/\r$/, "");

  if (line === "(gdb)" || line === "(gdb) " || line === "") return { kind: "prompt" };

  try {
    const m = RESULT_OR_ASYNC_RE.exec(line);
    if (m) {
      const token = m[1] ? parseInt(m[1], 10) : null;
      const marker = m[2];
      const rest = m[3] ?? "";
      const commaIdx = rest.indexOf(",");
      const cls = commaIdx === -1 ? rest : rest.slice(0, commaIdx);
      const resultsStr = commaIdx === -1 ? "" : rest.slice(commaIdx + 1);
      const results = resultsStr ? parseResultList(resultsStr, 0) : {};

      if (marker === "^") {
        return { kind: "result", token, cls: cls as MiResultClass, results };
      }
      const asyncKind = marker === "*" ? "exec" : marker === "+" ? "status" : "notify";
      return { kind: "async", asyncKind, token, cls, results };
    }

    const sm = STREAM_RE.exec(line);
    if (sm) {
      const marker = sm[1];
      const quoteIdx = line.indexOf('"');
      const [text] = parseCStringAt(line, quoteIdx);
      const streamKind = marker === "~" ? "console" : marker === "@" ? "target" : "log";
      return { kind: "stream", streamKind, text };
    }
  } catch {
    // fall through to "other" below — never throw out of the parser
  }

  return { kind: "other", raw: line };
}
