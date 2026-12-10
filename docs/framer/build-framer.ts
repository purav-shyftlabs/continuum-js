// Port of docs/framer/build_framer.py: converts docs/index.html into a self-contained Framer code
// component, docs/framer/ContinuumDocs.tsx.
//
// The TSX takes 5 Framer props (image + 4 font files). Logo references are replaced by runtime
// placeholders; the component injects @font-face declarations from the prop URLs at runtime, then
// renders the existing HTML body via dangerouslySetInnerHTML and re-binds the inline JS
// (showSection / scrollToAnchor / copyCode) onto window so the onclick=... attributes still resolve.
//
// Re-run after editing index.html:  pnpm docs:framer  (node docs/framer/build-framer.ts)
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(HERE, "..", "index.html");
const OUT_PATH = join(HERE, "ContinuumDocs.tsx");
// The TSX body lives in a template file so its own backticks and ${} need no escaping here.
const TEMPLATE_PATH = join(HERE, "component.tsx.tpl");

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

// @media max-width breakpoints become classes the component toggles from its measured width.
const BP: Record<number, string> = { 1024: "cn-tablet", 768: "cn-mobile", 480: "cn-small" };

/** Top-level `selector { props }` rules of a block body, with nested braces kept in props. */
function* parseRules(body: string): Generator<[string, string]> {
  let i = 0;
  const n = body.length;
  while (i < n) {
    while (i < n && /\s/.test(body[i] as string)) i++;
    if (i >= n) break;
    const openPos = body.indexOf("{", i);
    if (openPos === -1) break;
    const selector = body.slice(i, openPos).trim();
    let depth = 1;
    let j = openPos + 1;
    while (j < n && depth > 0) {
      if (body[j] === "{") depth++;
      else if (body[j] === "}") depth--;
      j++;
    }
    const props = body.slice(openPos + 1, j - 1).trim();
    if (selector) yield [selector, props];
    i = j;
  }
}

/**
 * In Framer, @media fires against the browser viewport, but the component can sit in a much
 * smaller frame (and @container queries do not fire reliably there). Turns
 * `@media (max-width: N) { rules }` into `.cn-*`-prefixed rules; the component toggles those
 * classes from a ResizeObserver.
 */
export function transformMediaToClasses(css: string): string {
  const pattern = /@media\s*\(\s*max-width:\s*(\d+)px\s*\)\s*\{((?:[^{}]+|\{[^{}]*\})*)\}/g;
  return css.replace(pattern, (_m, size: string, body: string) => {
    const n = Number.parseInt(size, 10);
    const cls = BP[n] ?? `cn-bp${n}`;
    const out: string[] = [];
    for (let [selector, props] of parseRules(body)) {
      // Drop /* … */ comments embedded in selectors and squash whitespace.
      selector = selector.replace(/\/\*[\s\S]*?\*\//g, "");
      selector = selector.replace(/\s+/g, " ").trim();
      if (!selector) continue;
      const parts: string[] = [];
      for (let s of selector.split(",")) {
        s = s.trim();
        if (!s) continue;
        // :root inside an override puts the variables on the class-bearing root element.
        parts.push(s === ":root" ? `.${cls}` : `.${cls} ${s}`);
      }
      props = props.replace(/\s+/g, " ").trim();
      out.push(`${parts.join(", ")} { ${props} }`);
    }
    return `\n      ${out.join("\n      ")}`;
  });
}

/** Escapes text for a JS template literal (`\`, backtick and `${`). */
function raw(s: string): string {
  return s.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
}

/** Replaces the first occurrence only, inserting `to` literally (no `$` patterns). */
function replaceFirst(s: string, from: string, to: string): string {
  return s.replace(from, () => to);
}

/** Builds the component source for one index.html text. */
export function buildFramer(html: string, template: string): string {
  // Hash of the whole source, so "regenerate after any edit" is a rule people can follow.
  const sourceSha256 = createHash("sha256").update(html, "utf8").digest("hex");

  const styleM = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert(styleM, "no <style> block found");
  const css = transformMediaToClasses((styleM[1] as string).trim());

  const bodyM = /<body>([\s\S]*?)<\/body>/.exec(html);
  assert(bodyM, "no <body> block found");
  const bodyRaw = (bodyM[1] as string).trim();

  const scriptM = /<script>([\s\S]*?)<\/script>/.exec(bodyRaw);
  const js = (scriptM ? (scriptM[1] as string).trim() : "").trim();
  let body = bodyRaw.replace(/<script>[\s\S]*?<\/script>/g, "").trim();

  // Runtime placeholders the component substitutes at render.
  body = body.replaceAll('src="assets/logo.jpeg"', 'src="__LOGO__"');
  body = replaceFirst(
    body,
    '<span class="wordmark">Continuum</span>',
    '<span class="wordmark">__WORDMARK__</span>',
  );
  body = replaceFirst(
    body,
    '<span class="byline">by <em>ShyftLabs</em></span>',
    '<span class="byline">__BYLINE__</span>',
  );
  body = replaceFirst(
    body,
    '<span class="nav-badge">v0.2.0</span>',
    '<span class="nav-badge">__VERSION__</span>',
  );

  const delim = "===END===";
  assert(
    !css.includes(delim) && !body.includes(delim) && !js.includes(delim),
    "delimiter collision — pick a different DELIM",
  );

  const values: Record<string, string> = {
    SOURCE_SHA256: sourceSha256,
    CSS: raw(css),
    BODY: raw(body),
    JS: raw(js),
  };
  // One pass over the template only: inserted text is never rescanned for markers.
  return template.replace(/__(SOURCE_SHA256|CSS|BODY|JS)__/g, (_m, k: string) => values[k] ?? "");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tsx = buildFramer(readFileSync(HTML_PATH, "utf8"), readFileSync(TEMPLATE_PATH, "utf8"));
  writeFileSync(OUT_PATH, tsx, "utf8");
  const sizeKb = statSync(OUT_PATH).size / 1024;
  console.log("wrote %s (%s KB)", OUT_PATH, sizeKb.toFixed(1));
}
