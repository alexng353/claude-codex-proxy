// The literal-reading oracle for the pjzn args-json replay and property tests.
const BS = String.fromCharCode(92);

/**
 * Almost-JSON read the way a model typing raw text meant it. A backslash is itself,
 * except before a quote, where it is the only way the text can hold a quote without
 * ending the string. Raw control characters are themselves. Built separately from the
 * repair so the property tests compare two readings, not one with itself.
 */
export function literalRead(text: string): unknown {
  let i = 0;
  const fail = (): never => { throw new Error(`literal read failed at ${i}`); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i]!)) i++; };
  const take = (ch: string) => { if (text[i] !== ch) fail(); i++; };
  const str = (): string => {
    take('"');
    let out = "";
    for (;;) {
      if (i >= text.length) fail();
      const ch = text[i]!;
      if (ch === '"') { i++; return out; }
      if (ch === BS && text[i + 1] === '"') { out += '"'; i += 2; continue; }
      out += ch;
      i++;
    }
  };
  const value = (): unknown => {
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const object: Record<string, unknown> = {};
      ws();
      if (text[i] === "}") { i++; return object; }
      for (;;) {
        ws();
        const key = str();
        ws();
        take(":");
        object[key] = value();
        ws();
        if (text[i] === ",") { i++; continue; }
        take("}");
        return object;
      }
    }
    if (ch === "[") {
      i++;
      const array: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; return array; }
      for (;;) {
        array.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        take("]");
        return array;
      }
    }
    if (ch === '"') return str();
    const atom = /^(?:-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/.exec(text.slice(i));
    if (!atom) fail();
    i += atom![0].length;
    return JSON.parse(atom![0]);
  };
  const result = value();
  ws();
  if (i !== text.length) fail();
  return result;
}
