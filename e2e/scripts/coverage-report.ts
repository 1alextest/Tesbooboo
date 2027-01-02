/*
 * Coverage report — replaces the shell one-liners in docs/e2e-coverage-waves.md §1.
 *
 * Two counters, both machine-checkable:
 *
 *   API static references — distinguish path patterns from explicit method + path references
 *   UI static references — Tesbo-Frontend/app/**\/page.tsx route patterns mentioned by specs
 *
 * Why a script rather than the one-liners: the one-liners have been wrong twice. Once because the
 * `:` was missing from a character class, which truncated every spec URL at its first interpolated
 * id so nothing matched a `:param` declaration; and once because a spec that builds its URL from a
 * base variable (`${base}/definitions/${id}/options`) is invisible to a grep anchored at `/api`.
 * This resolves both: it walks the controllers for the real declarations, and it resolves
 * single-level string constants inside a spec before matching.
 *
 * Usage:
 *   cd e2e && npx tsx scripts/coverage-report.ts            # the summary tables
 *   npx tsx scripts/coverage-report.ts --uncovered          # every uncovered path/page, grouped
 *   npx tsx scripts/coverage-report.ts --min-api 90 --min-ui 90   # non-zero exit below threshold
 *   npx tsx scripts/coverage-report.ts --audit              # every route + the specs that cover it
 *   npx tsx scripts/coverage-report.ts --json               # machine-readable, for CI
 *
 * There is no tsx or ts-node in devDependencies, and none is needed — Node strips the types:
 *   node --experimental-strip-types scripts/coverage-report.ts        (Node 22+)
 * `npm run coverage` in e2e/ wraps that.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/*
 * The repo root is found by walking up from the cwd rather than from __dirname, because this file
 * has to run under both module systems: tsconfig.json compiles the suite as commonjs (so `tsc
 * --noEmit` typechecks it that way), while Node's type-stripping sees the `import` statements and
 * loads it as ESM — where __dirname does not exist. Looking for the backend directory is true under
 * either, and from any subdirectory.
 */
function findRepoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, "Tesbo-Backend-Nest"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Could not find the repo root above ${process.cwd()} — run this from inside the repository.`,
  );
}

const repoRoot = findRepoRoot();
const backendSrc = path.join(repoRoot, "Tesbo-Backend-Nest/src");
const frontendApp = path.join(repoRoot, "Tesbo-Frontend/app");
const e2eRoot = path.join(repoRoot, "e2e");

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function walk(dir: string, match: (f: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(full, match, out);
    } else if (match(full)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Normalises a path so a declaration and a spec URL can be compared.
 *
 * Every parameter segment — `:id`, `:projectId`, or an interpolated `${projectId}` — collapses to
 * `:x`, because which name a route gives its parameter is not a coverage fact.
 */
function normalizePath(p: string): string {
  // Interpolations are collapsed FIRST, and the order is load-bearing: a nullish-coalescing default
  // inside one (`${projectId ?? tenant!.mainProjectId}`) contains a literal `?`, so stripping the
  // query string first truncates the path at the interpolation and silently merges every route in
  // the file into one bucket. That is exactly how a 107-test Knowledge Base suite measured as six
  // covered paths.
  let out = p.replace(/\$\{[^}]*\}/g, ":x");
  out = out.split("?")[0].split("#")[0];
  out = out.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ":x"); // :id, :projectId
  out = out.replace(/\/+/g, "/");
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

// ---------------------------------------------------------------------------
// API side — what the controllers declare
// ---------------------------------------------------------------------------

export interface RouteDecl {
  method: string;
  route: string; // normalised, e.g. GET /api/projects/:x/suites
  file: string;
  area: string;
}

const METHODS = ["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All"];

/**
 * The area a route belongs to, used only for grouping the gap table. Derived from the first
 * meaningful path segment, with the sub-resource kept where the first segment is a generic
 * container (`/api/projects/:x/knowledge-base/...` is Knowledge Base, not Projects).
 */
function areaOf(route: string): string {
  const p = route.replace(/^[A-Z]+ /, "");
  const segs = p.split("/").filter((s) => s && s !== "api");
  const named = segs.filter((s) => s !== ":x");
  const joined = named.join("/");

  if (/^knowledge-base|^kb\b/.test(joined) || joined.includes("knowledge-base")) return "Knowledge Base";
  if (/zyra|agent|ai-|rag|embedding|mcp|chat/.test(joined)) return "Zyra / AI / MCP";
  if (/integration|jira|linear/.test(joined)) return "Integrations";
  if (/billing|subscription|checkout|plan/.test(joined)) return "Billing & plans";
  if (/report|analytic|dashboard|insight|trend/.test(joined)) return "Reports & analytics";
  if (/attachment|upload|file/.test(joined)) return "Attachments & storage";
  if (/import|export|template/.test(joined)) return "Import / export";
  if (/custom-field/.test(joined)) return "Custom fields";
  if (/auth|login|signup|otp|password|verify|session/.test(joined)) return "Auth";
  if (/invitation|invite|member|project-access|role/.test(joined)) return "Members & access";
  if (/notification|activity|audit/.test(joined)) return "Notifications & activity";
  if (/apikey|api-token|token/.test(joined)) return "API keys";
  if (/admin|setup|health/.test(joined)) return "Admin & health";
  if (/execution|cycle|run|schedule|share/.test(joined)) return "Execution & runs";
  if (/testcase|suite|component|requirement|bug|defect/.test(joined)) return "Repository";
  if (/workspace|onboarding|organization/.test(joined)) return "Workspace";
  if (/project/.test(joined)) return "Projects";
  return "Other";
}

export function declaredRoutes(): RouteDecl[] {
  const files = walk(backendSrc, (f) => f.endsWith(".controller.ts"));
  const seen = new Map<string, RouteDecl>();

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");

    // A @Controller("prefix") contributes its prefix to every route in the class. Most of this
    // codebase declares full paths on the method and leaves @Controller() bare, but auth, billing,
    // setup and admin do use a prefix — miss it and those routes look uncovered forever.
    const prefixMatch = src.match(/@Controller\(\s*["'`]([^"'`]*)["'`]\s*\)/);
    const prefix = prefixMatch ? prefixMatch[1] : "";

    const re = new RegExp(`@(${METHODS.join("|")})\\(\\s*(?:["'\`]([^"'\`]*)["'\`])?\\s*\\)`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const method = m[1].toUpperCase();
      const declared = m[2] ?? "";
      const joined = declared.startsWith("/api") ? declared : `${prefix}/${declared}`;
      const route = normalizePath(joined);
      if (!route.startsWith("/api")) continue; // not an HTTP surface we count
      const key = `${method} ${route}`;
      if (!seen.has(key)) {
        seen.set(key, {
          method,
          route,
          file: path.relative(repoRoot, file),
          area: areaOf(route),
        });
      }
    }
  }
  return [...seen.values()].sort((a, b) => (a.route + a.method).localeCompare(b.route + b.method));
}

// ---------------------------------------------------------------------------
// API side — what the specs reference
// ---------------------------------------------------------------------------

/**
 * Every `/api/...` path a spec or util mentions, with URL-builder indirection resolved.
 *
 * The indirection is the whole difficulty. Almost no spec writes a full path at the call site;
 * they write a helper once and a suffix everywhere:
 *
 *     function kbUrl(suffix: string, projectId?: string): string {
 *       return `/api/projects/${projectId ?? tenant!.mainProjectId}/knowledge-base${suffix}`;
 *     }
 *     await api.get(kbUrl("/folders/tree"));
 *
 * A scan that only looks at string literals sees `"/folders/tree"`, which starts with no `/api`, and
 * concludes the route is uncovered — so a file of a hundred passing tests can measure as zero. Two
 * earlier revisions of the shell one-liner had a version of this bug, each undercounting in a
 * direction nobody checked.
 *
 * Three forms are resolved here, to a fixed point so helpers may be built out of other helpers:
 *
 *   1. a constant  — `const base = `/api/projects/${id}/custom-fields``
 *   2. a builder   — a function whose body returns a template starting with /api and ending with
 *                    its own first parameter, so `NAME("/suffix")` is prefix + suffix
 *   3. a re-wrapper — a builder whose body returns a CALL to another builder, e.g.
 *                    `commentsUrl(id) => kbUrl(`/documents/${id}/comments`)`
 *
 * Anything more indirect than that stays invisible, so the figure remains a floor rather than an
 * estimate. --uncovered prints what is missing, and a route that specs really do exercise showing up
 * there means this resolver needs another form, not that the tests are absent.
 */
export interface PathReference {
  /** HTTP verbs seen on this path; "ANY" when the verb could not be read off the call site. */
  methods: Set<string>;
  /** Spec files that reference it, so a coverage claim can be traced back to a test. */
  files: Set<string>;
  /** Preserve verb-to-file association rather than a cross-product of separate sets. */
  methodFiles: Map<string, Set<string>>;
}

function staticSourceContext(file: string, src: string) {
  const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? source : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const declaration = (id: ts.Identifier) => {
    const declarations = checker.getSymbolAtLocation(id)?.declarations;
    return declarations?.length === 1 ? declarations[0] : undefined;
  };
  return { source, declaration };
}

// Expand only actual references to one exact const for-of binding with a complete
// literal array. A same-named binding, comment, string example or mixed/computed
// array is not evidence of a concrete loop value. Keep other interpolations unknown.
function finiteLoopReferences({ source, declaration }: ReturnType<typeof staticSourceContext>) {
  const literalValues = (id: ts.Identifier) => {
    const d = declaration(id);
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) ||
        !ts.isVariableDeclarationList(d.parent) || (d.parent.flags & ts.NodeFlags.Const) === 0 ||
        d.parent.declarations.length !== 1 || !ts.isForOfStatement(d.parent.parent) ||
        d.parent.parent.initializer !== d.parent || !ts.isArrayLiteralExpression(d.parent.parent.expression)) return;
    const elements = d.parent.parent.expression.elements;
    if (!elements.every(e => ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))) return;
    return { declaration: d, values: elements.map(e => (e as ts.StringLiteralLike).text) };
  };
  const templates: Array<{ raw: string; expanded: string; index: number }> = [];
  const calls: Array<{ name: string; index: number; values: string[] }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)) {
      const groups = new Map<ts.Declaration, { values: string[]; spans: Array<{ start: number; end: number }> }>();
      const index = node.getStart(source);
      const raw = node.getText(source).slice(1, -1);
      let previous: ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail = node.head;
      for (const span of node.templateSpans) {
        const bound = ts.isIdentifier(span.expression) ? literalValues(span.expression) : undefined;
        if (bound) {
          const start = previous.end - 2 - (index + 1);
          const end = span.literal.getStart(source) + 1 - (index + 1);
          // Bind replacement to parsed interpolation boundaries, not a textual
          // occurrence (which may be escaped or part of another expression).
          if (start >= 0 && end > start && end <= raw.length &&
              raw.slice(start, start + 2) === "${" && raw[end - 1] === "}") {
            const group = groups.get(bound.declaration) ?? { values: bound.values, spans: [] };
            group.spans.push({ start, end });
            groups.set(bound.declaration, group);
          }
        }
        previous = span.literal;
      }
      for (const { values, spans } of groups.values()) {
        for (const value of values) {
          let expanded = raw;
          for (const { start, end } of [...spans].reverse()) {
            expanded = expanded.slice(0, start) + value + expanded.slice(end);
          }
          templates.push({ raw, expanded, index });
        }
      }
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.arguments[0] && ts.isIdentifier(node.arguments[0])) {
      const bound = literalValues(node.arguments[0]);
      if (bound) calls.push({ name: node.expression.text, index: node.getStart(source), values: bound.values });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { templates, calls };
}

// Use the same existing TypeScript context for method attribution and finite loop bindings.
function explicitHttpReferences({ source, declaration }: ReturnType<typeof staticSourceContext>) {
  const playwrightImport = (id: ts.Identifier, imported: string) => {
    const d = declaration(id);
    if (!d || !ts.isImportSpecifier(d)) return false;
    const statement = d.parent.parent.parent;
    return ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text === "@playwright/test"
      && (d.propertyName ?? d.name).text === imported;
  };
  const requestReceiver = (id: ts.Identifier): boolean => {
    const d = declaration(id);
    if (!d) return false;
    if (ts.isVariableDeclaration(d) || ts.isParameter(d)) {
      const type = d.type;
      return !!type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)
        && playwrightImport(type.typeName, "APIRequestContext");
    }
    // Playwright's direct test callback request fixture (including a local binding alias).
    if (!ts.isBindingElement(d) || !ts.isObjectBindingPattern(d.parent)
      || (d.propertyName ?? d.name).getText(source) !== "request") return false;
    const parameter = d.parent.parent;
    if (!ts.isParameter(parameter)) return false;
    const callback = parameter.parent;
    if ((!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))
      || callback.parameters[0] !== parameter || !ts.isCallExpression(callback.parent)) return false;
    const callee = callback.parent.expression;
    if (ts.isIdentifier(callee)) return playwrightImport(callee, "test");
    return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      && ["only", "skip", "fixme", "beforeEach", "afterEach", "beforeAll", "afterAll"].includes(callee.name.text)
      && playwrightImport(callee.expression, "test");
  };
  const methods = new Map<number, { path: string; raw: string; method: string }>();
  const boundSources = new Map<number, { path: string; raw: string }>();
  const boundLiterals: Array<{ path: string; method: string }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: receiver, name } = node.expression;
      const verb = name.text;
      const arg = node.arguments[0];
      if (arg && ts.isIdentifier(receiver) && requestReceiver(receiver)
        && ["get", "post", "put", "patch", "delete", "head", "options"].includes(verb)) {
        const method = verb.toUpperCase();
        // A literal or template beginning with /api is an actual first-argument syntax node,
        // unlike a comment, string containing code, or a nested arbitrary function argument.
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          // Use the parsed JavaScript value, not its spelling. Do not URI-decode or
          // re-interpret a literal backslash. Keep the raw spelling for lexical deduplication.
          if (/^\/api(?:\/|$)/.test(arg.text)) {
            methods.set(arg.getStart(source), { path: arg.text, raw: arg.getText(source).slice(1, -1), method });
          }
        } else if (ts.isTemplateExpression(arg)
          && /^\/api(?:\/|$)/.test(arg.head.text)) {
          // Preserve existing interpolation handling; no claim to evaluate dynamic expressions.
          const raw = arg.getText(source).slice(1, -1);
          if (/^\/api(?:\/|$)/.test(raw)) methods.set(arg.getStart(source), { path: raw, raw, method });
        } else if (ts.isIdentifier(arg)) {
          const d = declaration(arg);
          if (d && ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent)
            && (d.parent.flags & ts.NodeFlags.Const) !== 0 && d.initializer
            && (ts.isStringLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer))
            && /^\/api(?:\/|$)/.test(d.initializer.text)) {
            boundLiterals.push({ path: d.initializer.text, method });
            boundSources.set(d.initializer.getStart(source), {
              path: d.initializer.text, raw: d.initializer.getText(source).slice(1, -1),
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { methods, boundLiterals, boundSources };
}

export function referencedPaths(): Map<string, PathReference> {
  const files = [
    ...walk(path.join(e2eRoot, "api"), (f) => f.endsWith(".ts")),
    ...walk(path.join(e2eRoot, "ui"), (f) => f.endsWith(".ts")),
    ...walk(path.join(e2eRoot, "utils"), (f) => f.endsWith(".ts")),
    path.join(e2eRoot, "global-setup.ts"),
  ].filter((f) => fs.existsSync(f));

  /** normalised path -> what references it */
  const hits = new Map<string, PathReference>();
  let currentFile = "";
  const add = (p: string, method: string) => {
    const route = normalizePath(p);
    if (!route.startsWith("/api")) return;
    if (!hits.has(route)) hits.set(route, { methods: new Set(), files: new Set(), methodFiles: new Map() });
    const entry = hits.get(route)!;
    entry.methods.add(method);
    entry.files.add(currentFile);
    if (!entry.methodFiles.has(method)) entry.methodFiles.set(method, new Set());
    entry.methodFiles.get(method)!.add(currentFile);
  };

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    currentFile = path.relative(e2eRoot, file);

    /*
     * Two maps, because a URL builder is used in two different ways and only one of them appends.
     *
     *   builders    — what `${name(…)}` resolves to. Always the whole path the builder produces.
     *   appendable  — the subset whose template ENDS with its own first parameter, so a call site's
     *                 string argument is a suffix: `kbUrl("/folders/tree")`.
     *
     * Conflating them is what produced `…/custom-field-valuesnot-a-uuid` (appending an id to a builder
     * whose parameter sits mid-template) and, when that was fixed too bluntly, what broke
     * `${definitionsUrl()}/reorder` (a mid-template-parameter builder still resolves fine under an
     * interpolation). Both uses are legitimate; they just have different rules.
     */
    const builders = new Map<string, string>();
    const appendable = new Map<string, string>();
    /** Templates that are already whole paths, recorded directly. */
    const completePaths = new Set<string>();

    // Form 1: a constant holding an /api path. `${base}/x` expands against it.
    const constRe = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*[`"']((?:\/api)[^`"']*)[`"']/g;
    let cm: RegExpExecArray | null;
    while ((cm = constRe.exec(src))) {
      builders.set(cm[1], cm[2]);
      appendable.set(cm[1], cm[2]);
    }

    // Form 2: a builder returning a template that starts with /api. The trailing `${suffix}` — the
    // interpolation of its own first parameter — is stripped, since the call site supplies it.
    const builderRe =
      /(?:function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)[^{]*\{\s*return\s+`(\/api[^`]*)`|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\(([^)]*)\)[^=]*=>\s*`(\/api[^`]*)`)/g;
    let bm: RegExpExecArray | null;
    while ((bm = builderRe.exec(src))) {
      const name = bm[1] ?? bm[4];
      const params = bm[2] ?? bm[5] ?? "";
      const template = bm[3] ?? bm[6];
      if (!name || !template) continue;
      const prefix = stripTrailingParam(template, firstParamName(params));
      if (prefix !== template) {
        // The template ended with `${suffix}`: a call site's string argument is a suffix.
        builders.set(name, prefix);
        appendable.set(name, prefix);
      } else {
        /*
         * The parameter sits INSIDE the template — `valuesUrl(id) =>
         * `/api/projects/${p}/testcases/${id}/custom-field-values``. The builder still resolves under an
         * interpolation (`${definitionsUrl()}/reorder` is exactly this shape), but a call-site argument
         * is an ID substituted inside it, NOT a suffix — appending it would invent
         * `…/custom-field-valuesnot-a-uuid`.
         */
        builders.set(name, template);
        completePaths.add(template);
      }
    }

    // Form 3: a builder whose body is a call to another builder with a template argument.
    // Resolved to a fixed point, because one may be defined above the other in the file.
    const wrapperRe =
      /(?:function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)[^{]*\{\s*return\s+([A-Za-z_$][\w$]*)\(\s*`([^`]*)`|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\(([^)]*)\)[^=]*=>\s*([A-Za-z_$][\w$]*)\(\s*`([^`]*)`)/g;
    const wrappers: Array<{ name: string; target: string; arg: string; param: string }> = [];
    let wm: RegExpExecArray | null;
    while ((wm = wrapperRe.exec(src))) {
      const name = wm[1] ?? wm[5];
      const params = wm[2] ?? wm[6] ?? "";
      const target = wm[3] ?? wm[7];
      const arg = wm[4] ?? wm[8];
      if (!name || !target || builders.has(name)) continue;
      wrappers.push({ name, target, arg, param: firstParamName(params) });
    }
    /*
     * Form 4: a builder whose template BEGINS with an interpolation of another builder, rather than
     * with /api — `definitionUrl(id) => `${definitionsUrl(projectId)}/${id}``.
     *
     * Form 2 misses it because the template does not start with /api, and Form 3 misses it because the
     * body is a template rather than a bare call. It is the shape every "…Url(id)" helper in the suite
     * takes, so missing it hid the whole custom-field option surface.
     */
    const nestedRe =
      /(?:function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)[^{]*\{\s*return\s+`\$\{([A-Za-z_$][\w$]*)\([^)]*\)\}([^`]*)`|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\(([^)]*)\)[^=]*=>\s*`\$\{([A-Za-z_$][\w$]*)\([^)]*\)\}([^`]*)`)/g;
    let nm: RegExpExecArray | null;
    while ((nm = nestedRe.exec(src))) {
      const name = nm[1] ?? nm[5];
      const params = nm[2] ?? nm[6] ?? "";
      const target = nm[3] ?? nm[7];
      const rest = nm[4] ?? nm[8] ?? "";
      if (!name || !target || builders.has(name)) continue;
      wrappers.push({ name, target, arg: rest, param: firstParamName(params) });
    }

    for (let pass = 0; pass < 5; pass++) {
      for (const w of wrappers) {
        if (builders.has(w.name) || !builders.has(w.target)) continue;
        const resolved = builders.get(w.target)! + stripTrailingParam(w.arg, w.param);
        builders.set(w.name, resolved);
        appendable.set(w.name, resolved);
      }
    }

    // Exact lexical binding is established by the shared parser, not by a file-wide name map.
    const context = staticSourceContext(file, src);
    const { templates: loopTemplates, calls: loopCalls } = finiteLoopReferences(context);

    /*
     * Matches are ANCHORED on what is being looked for, never on quote pairing.
     *
     * Scanning "every quoted string" pairwise is what the first version of this did, and it is
     * silently wrong on this suite: an apostrophe in prose ("a qa_engineer may edit what they
     * created, but not someone else's") is an unbalanced quote character, so it pairs with the next
     * real one and every string after it in the file is mis-parsed. A file of 56 passing tests
     * measured as six covered routes that way. Anchoring on `/api`, on a builder's name, or on an
     * interpolation means an unbalanced quote elsewhere cannot shift the parse.
     */
    const { methods, boundLiterals, boundSources } = explicitHttpReferences(context);
    const record = (candidate: string, index: number) => {
      const exact = methods.get(index);
      // The explicit call is added below; do not emit its raw spelling as another route.
      // Only the exact source position AND spelling may use the parsed value.
      if (exact?.raw === candidate) return;
      const bound = boundSources.get(index);
      // A lexical expansion is not proof that this exact path is the call's first argument.
      add(bound?.raw === candidate ? bound.path : candidate, "ANY");
    };
    for (const ref of methods.values()) add(ref.path, ref.method);
    for (const ref of boundLiterals) add(ref.path, ref.method);

    for (const template of completePaths) record(template, 0);

    // A literal path, in any kind of quote. `/api` must be a whole segment: without the `(?=/|["'`])`
    // lookahead, the suffix string "/apikeys" reads as an /api path and three imaginary routes appear.
    const literalRe = /["'`](\/api(?=\/|["'`])[^"'`\n]*)/g;
    let litMatch: RegExpExecArray | null;
    while ((litMatch = literalRe.exec(src))) record(litMatch[1], litMatch.index);

    // `${base}/definitions` — an interpolation of a known builder at the head of the string.
    const interpRe = /["'`]\$\{([A-Za-z_$][\w$]*)(?:\([^)]*\))?\}([^"'`\n]*)/g;
    let im: RegExpExecArray | null;
    while ((im = interpRe.exec(src))) {
      // isPathSuffix, for the same reason as the call-site form: `${url} should refuse an anonymous
      // upload` is an assertion message whose first token happens to be a path variable, and appending
      // its prose to a real prefix invents a route. A name can be both a const holding a path and a
      // loop variable in the same file, so the shape of the remainder is the only reliable signal.
      if (builders.has(im[1]) && isPathSuffix(im[2])) record(builders.get(im[1])! + im[2], im.index);
    }

    // `kbUrl("/folders/tree")` — the string is a known builder's first argument.
    for (const [name, prefix] of appendable) {
      const callRe = new RegExp(`\\b${name}\\(\\s*["'\`]([^"'\`\\n]*)`, "g");
      let km: RegExpExecArray | null;
      // The argument must look like a path suffix. Without this check, any same-named helper called
      // with a message ("should refuse an anonymous upload") stitches that message onto the prefix and
      // invents a path — which the dangling-reference guard below then reports, correctly.
      while ((km = callRe.exec(src))) if (isPathSuffix(km[1])) record(prefix + km[1], km.index);

      // Only an actual call with this exact loop argument may supply a finite value.
      // Builder name resolution itself remains a conservative lexical hint (ANY).
      for (const call of loopCalls) {
        if (call.name !== name) continue;
        for (const value of call.values) {
          if (isPathSuffix(value)) record(prefix + value, call.index);
        }
      }
    }

    // Expand only a parsed interpolation's actual bound values; no cross-scope union.
    for (const { raw, expanded, index } of loopTemplates) {
      if (!raw.startsWith("/api") && !raw.startsWith("${")) continue;
      const lead = expanded.match(/^\$\{([A-Za-z_$][\w$]*)(?:\([^)]*\))?\}(.*)$/);
      const base = lead
        ? builders.has(lead[1]) && isPathSuffix(lead[2])
          ? builders.get(lead[1])! + lead[2]
          : null
        : expanded.startsWith("/api") ? expanded : null;
      if (base) record(base, index);
    }
  }
  return hits;
}

/**
 * Whether a call-site argument can be appended to a builder's prefix.
 *
 * A path suffix is empty or starts with `/` (or with an interpolation that will resolve to a segment).
 * Anything else — an assertion message, a bare id, a label — is a different kind of argument, and
 * appending it fabricates a route that exists nowhere.
 */
function isPathSuffix(value: string): boolean {
  return value === "" || value.startsWith("/") || value.startsWith("?");
}

/** The first parameter's name, ignoring its type annotation and default. */
function firstParamName(params: string): string {
  const first = params.split(",")[0] ?? "";
  return (first.split(":")[0] ?? "").replace(/[?=].*$/, "").trim();
}

/**
 * A builder's template with its own trailing `${suffix}` removed, and every other interpolation
 * collapsed to `:x`.
 *
 * The trailing interpolation is the caller's argument, which the call site supplies; leaving it in
 * would turn every route into `.../knowledge-base/:x` and merge two dozen distinct paths into one.
 */
function stripTrailingParam(template: string, paramName: string): string {
  let out = template;
  if (paramName) {
    const trailing = new RegExp("\\$\\{" + paramName + "\\}$");
    out = out.replace(trailing, "");
  }
  return out;
}

// ---------------------------------------------------------------------------
// UI side
// ---------------------------------------------------------------------------

export interface PageDecl {
  route: string; // normalised, e.g. /projects/:x/knowledge-base
  file: string;
}

/** Next.js app-router pages, with route groups and dynamic segments resolved. */
export function declaredPages(): PageDecl[] {
  const files = walk(frontendApp, (f) => /\/page\.tsx$/.test(f));
  const pages: PageDecl[] = [];
  for (const file of files) {
    const rel = path.relative(frontendApp, path.dirname(file));
    const segs = rel
      .split(path.sep)
      .filter((s) => s && s !== ".")
      .filter((s) => !(s.startsWith("(") && s.endsWith(")"))) // route groups don't appear in URLs
      .map((s) => (/^\[.*\]$/.test(s) ? ":x" : s));
    const route = "/" + segs.join("/");
    pages.push({ route: route === "/" ? "/" : route.replace(/\/$/, ""), file: path.relative(repoRoot, file) });
  }
  return pages.sort((a, b) => a.route.localeCompare(b.route));
}

/** Static web-path hints with their contributing spec/util files. */
export function referencedPages(): Map<string, Set<string>> {
  const files = walk(path.join(e2eRoot, "ui"), (f) => f.endsWith(".ts")).concat(
    walk(path.join(e2eRoot, "utils"), (f) => f.endsWith(".ts")),
  );
  const visited = new Map<string, Set<string>>();

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const relativeFile = path.relative(e2eRoot, file);
    const add = (raw: string) => {
      const normalized = normalizePath(raw);
      if (!visited.has(normalized)) visited.set(normalized, new Set());
      visited.get(normalized)!.add(relativeFile);
    };

    // Anchored on the leading `/`, not on quote pairing — an apostrophe in prose would otherwise shift
    // every subsequent match, which is the bug that made the API counter read six covered paths (§0).
    const pathRe = /["'`](\/[^"'`\n]*)/g;
    let pm: RegExpExecArray | null;
    while ((pm = pathRe.exec(src))) {
      const raw = pm[1];
      if (raw.startsWith("/api")) continue; // the other counter's business
      add(raw);
    }

    // Reuse the same exact loop binding and interpolation boundaries as the API side.
    for (const { raw, expanded } of finiteLoopReferences(staticSourceContext(file, src)).templates) {
      if (raw.startsWith("/") && !raw.startsWith("/api")) add(expanded);
    }

    // Regex literals in toHaveURL assertions: /\/projects\/[^/]+\/testcases/
    const reRe = /toHaveURL\(\s*\/([^/\n]*(?:\\\/[^/\n]*)*)\//g;
    let rm: RegExpExecArray | null;
    while ((rm = reRe.exec(src))) {
      const body = rm[1]
        .replace(/\\\//g, "/")
        .replace(/\[\^\/\]\+|\[\^\/\]\*|\.\+|\.\*|\\w\+|\[a-f0-9-\]\+/g, ":x")
        .replace(/[$^]/g, "");
      if (body.startsWith("/")) add(body);
    }
  }
  return visited;
}

/** Compatibility view of the same static hints without source attribution. */
export function visitedPages(): Set<string> {
  return new Set(referencedPages().keys());
}

/**
 * Pages that are deliberately not counted, from docs/e2e-coverage-waves.md §1.
 *
 * Declared here rather than left implicit so "out of scope" is a decision in version control
 * instead of an accident of what nobody got to.
 */
const OUT_OF_SCOPE_PAGES = [
  "/privacy-policy",
  "/terms-and-conditions",
  "/setup",
  "/integrations/callback",
];


// ---------------------------------------------------------------------------
// Matching a referenced URL to a declared route
// ---------------------------------------------------------------------------

/** Use the same conservative route-pattern decision for both static counters. */
export function coveredRoutePatterns(declared: string[], referenced: Iterable<string>): Set<string> {
  const covered = new Set<string>();
  for (const reference of referenced) {
    const resolution = resolveApiReference(declared, reference);
    if (resolution.status === "matched") covered.add(resolution.routes[0]);
  }
  return covered;
}

/** Static pattern evidence only: never resolve an unknown interpolated segment to
 * a literal sibling. Equally specific concrete matches are ambiguous, not
 * declaration-order evidence. Exact parameter-pattern references remain static
 * evidence, not a guarantee of runtime routing or assertion execution. */
export function resolveApiReference(declared: readonly string[], reference: string) {
  const ref = reference.split("/");
  const certain: string[] = [], possible: string[] = [];
  let best = Infinity;
  for (const candidate of new Set(declared)) {
    const parts = candidate.split("/");
    if (parts.length !== ref.length) continue;
    let uncertain = false, compatible = true, specificity = 0;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === ref[i]) continue;
      if (parts[i] === ":x") specificity++;
      else if (ref[i] === ":x") uncertain = true;
      else { compatible = false; break; }
    }
    if (!compatible) continue;
    if (uncertain) { possible.push(candidate); continue; }
    if (specificity < best) { certain.length = 0; best = specificity; }
    if (specificity === best) certain.push(candidate);
  }
  if (certain.length === 1) return { status: "matched" as const, routes: certain };
  if (certain.length || possible.length) return { status: "unresolved" as const, routes: [...new Set([...certain, ...possible])].sort() };
  return { status: "dangling" as const, routes: [] };
}

/** UI uses the existing route-pattern resolver; preserve diagnostic source files. */
export function collectPageReferenceEvidence(declared: readonly string[], references: ReadonlyMap<string, Set<string>>) {
  const pageFiles = new Map<string, Set<string>>();
  const dangling: Array<{ reference: string; files: string[] }> = [];
  const unresolved: Array<{ reference: string; candidates: string[]; files: string[] }> = [];
  for (const [reference, files] of references) {
    const resolution = resolveApiReference(declared, reference);
    if (resolution.status === "matched") {
      const route = resolution.routes[0];
      const attributed = pageFiles.get(route) ?? new Set<string>();
      for (const file of files) attributed.add(file);
      pageFiles.set(route, attributed);
    } else if (resolution.status === "unresolved") {
      unresolved.push({ reference, candidates: resolution.routes, files: [...files].sort() });
    } else {
      dangling.push({ reference, files: [...files].sort() });
    }
  }
  return { pageFiles, dangling, unresolved };
}

export function collectApiReferenceEvidence(routes: readonly RouteDecl[], hits: Map<string, PathReference>) {
  const paths = new Set<string>();
  const routeFiles = new Map<string, Set<string>>();
  const dangling: Array<{ reference: string; files: string[] }> = [];
  const unresolved: Array<{ reference: string; method: string | null; reason: string; candidates: string[]; files: string[] }> = [];
  const declared = routes.map(r => r.route);
  for (const [reference, hit] of hits) {
    const resolution = resolveApiReference(declared, reference);
    if (resolution.status === "matched") paths.add(resolution.routes[0]);
    else if (resolution.status === "dangling") dangling.push({ reference, files: [...hit.files].sort() });
    else unresolved.push({ reference, method: null, reason: "ambiguous_or_unknown_path", candidates: resolution.routes, files: [...hit.files].sort() });
    for (const [method, files] of hit.methodFiles) {
      if (method === "ANY") {
        unresolved.push({ reference, method, reason: "method_unknown", candidates: resolution.routes, files: [...files].sort() });
        continue;
      }
      const sameMethod = routes.filter(r => r.method === method).map(r => r.route);
      const match = resolveApiReference(sameMethod, reference);
      if (match.status !== "matched") {
        unresolved.push({ reference, method, reason: match.status === "dangling" ? "no_exact_method_match" : "ambiguous_or_unknown_path",
          candidates: match.routes, files: [...files].sort() });
        continue;
      }
      const route = match.routes[0];
      paths.add(route);
      const identity = method + " " + route;
      if (!routeFiles.has(identity)) routeFiles.set(identity, new Set());
      for (const file of files) routeFiles.get(identity)!.add(file);
    }
  }
  return { paths, routeFiles, dangling, unresolved };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

interface Args {
  uncovered: boolean;
  json: boolean;
  minApi: number | null;
  minUi: number | null;
  area: string | null;
  /** Print every declared route with the spec files that reference it. */
  audit: boolean;
}

function parseThreshold(flag: string, raw: string | undefined): number {
  const value = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`${flag} requires a finite percentage from 0 to 100`);
  }
  return value;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { uncovered: false, json: false, minApi: null, minUi: null, area: null, audit: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--uncovered") args.uncovered = true;
    else if (a === "--audit") args.audit = true;
    else if (a === "--json") args.json = true;
    else if (a === "--min-api") args.minApi = parseThreshold(a, argv[++i]);
    else if (a === "--min-ui") args.minUi = parseThreshold(a, argv[++i]);
    else if (a === "--area") {
      const area = argv[i + 1];
      if (area === undefined || !area.trim() || area.startsWith("-")) {
        throw new Error("--area requires a nonblank area name, not another option");
      }
      args.area = area;
      i++;
    }
  }
  return args;
}

function pct(n: number, d: number): string {
  return d === 0 ? "—" : `${Math.round((n / d) * 100)}%`;
}

// An empty inventory is diagnostic information, not evidence of satisfying a requested gate.
function thresholdFailure(label: string, covered: number, total: number, minimum: number | null): string | null {
  if (minimum === null) return null;
  if (total === 0) return `${label} coverage threshold cannot be evaluated: no declared inventory`;
  const p = (covered / total) * 100;
  return p < minimum ? `${label} coverage ${p.toFixed(1)}% is below the ${minimum}% threshold` : null;
}

function main(): void {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const routes = declaredRoutes();
  const hits = referencedPaths();

  const evidence = collectApiReferenceEvidence(routes, hits);
  const covered = routes.filter(r => evidence.routeFiles.has(r.method + " " + r.route));
  const uncoveredRoutes = routes.filter(r => !evidence.routeFiles.has(r.method + " " + r.route));

  const pages = declaredPages().filter((p) => !OUT_OF_SCOPE_PAGES.includes(p.route));
  const uiEvidence = collectPageReferenceEvidence(pages.map(p => p.route), referencedPages());
  const coveredPages = pages.filter(p => uiEvidence.pageFiles.has(p.route));
  const uncoveredPages = pages.filter(p => !uiEvidence.pageFiles.has(p.route));

  // Distinct paths, which is the counter the tracker doc quotes, alongside method-level routes.
  const declaredPathSet = new Set(routes.map((r) => r.route));
  const coveredPathSet = evidence.paths;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          api: {
            basis: "static_references_not_execution_or_assertion_coverage",
            paths: { covered: coveredPathSet.size, total: declaredPathSet.size },
            routes: { covered: covered.length, total: routes.length },
            uncovered: uncoveredRoutes.map((r) => `${r.method} ${r.route}`),
            dangling: evidence.dangling,
            unresolved: evidence.unresolved,
            routeReferences: routes.map(r => ({ method: r.method, route: r.route,
              files: [...(evidence.routeFiles.get(r.method + " " + r.route) ?? [])].sort() })),
          },
          ui: {
            basis: "static_references_not_execution_or_assertion_coverage",
            pages: { covered: coveredPages.length, total: pages.length },
            uncovered: uncoveredPages.map((p) => p.route),
            dangling: uiEvidence.dangling,
            unresolved: uiEvidence.unresolved,
            pageReferences: pages.map(p => ({ route: p.route,
              files: [...(uiEvidence.pageFiles.get(p.route) ?? [])].sort() })),
          },
        },
        null,
        2,
      ),
    );
  } else {
    console.log("\nE2E static reference inventory (not execution or assertion coverage)\n==============================\n");
    console.log(
      `API paths   ${coveredPathSet.size} / ${declaredPathSet.size}  (${pct(coveredPathSet.size, declaredPathSet.size)})`,
    );
    console.log(
      `API routes  ${covered.length} / ${routes.length}  (${pct(covered.length, routes.length)})   [explicit method + path]`,
    );
    console.log(`UI pages    ${coveredPages.length} / ${pages.length}  (${pct(coveredPages.length, pages.length)})`);

    // The gap, by area, so a wave can be picked by size rather than by guess.
    const byArea = new Map<string, { covered: number; total: number }>();
    for (const r of routes) {
      const e = byArea.get(r.area) ?? { covered: 0, total: 0 };
      e.total++;
      if (evidence.routeFiles.has(r.method + " " + r.route)) e.covered++;
      byArea.set(r.area, e);
    }
    console.log("\nBy area (method + path)\n");
    const rows = [...byArea.entries()].sort((a, b) => b[1].total - b[1].covered - (a[1].total - a[1].covered));
    const width = Math.max(0, ...rows.map(([a]) => a.length));
    for (const [area, e] of rows) {
      const gap = e.total - e.covered;
      const bar = "█".repeat(Math.round((e.covered / e.total) * 20)).padEnd(20, "·");
      console.log(
        `  ${area.padEnd(width)}  ${bar}  ${String(e.covered).padStart(3)}/${String(e.total).padEnd(3)}  ${pct(e.covered, e.total).padStart(4)}  gap ${gap}`,
      );
    }

    if (args.uncovered) {
      console.log("\nUncovered API routes\n");
      const grouped = new Map<string, RouteDecl[]>();
      for (const r of uncoveredRoutes) {
        if (args.area && r.area !== args.area) continue;
        if (!grouped.has(r.area)) grouped.set(r.area, []);
        grouped.get(r.area)!.push(r);
      }
      for (const [area, list] of [...grouped.entries()].sort((a, b) => b[1].length - a[1].length)) {
        console.log(`  ${area} (${list.length})`);
        for (const r of list) console.log(`    ${r.method.padEnd(6)} ${r.route}`);
        console.log("");
      }
      console.log(`Uncovered UI pages (${uncoveredPages.length})\n`);
      for (const p of uncoveredPages) console.log(`    ${p.route}`);
      console.log("");
    }
  }

  if (!args.json) {
    console.log("\nDangling API path references: " + evidence.dangling.length);
    for (const entry of evidence.dangling) console.log("    " + entry.reference + " ← " + entry.files.join(", "));
    console.log("\nUnresolved API references: " + evidence.unresolved.length);
    for (const entry of evidence.unresolved) console.log("    " + (entry.method ?? "PATH") + " " + entry.reference +
      " [" + entry.reason + "] ← " + entry.files.join(", ") + (entry.candidates.length ? " ; candidates: " + entry.candidates.join(", ") : ""));
    console.log("\nDangling UI path references (in-scope inventory): " + uiEvidence.dangling.length);
    for (const entry of uiEvidence.dangling) console.log("    " + entry.reference + " ← " + entry.files.join(", "));
    console.log("\nUnresolved UI references: " + uiEvidence.unresolved.length);
    for (const entry of uiEvidence.unresolved) console.log("    " + entry.reference +
      " ← " + entry.files.join(", ") + " ; candidates: " + entry.candidates.join(", "));
    if (args.audit) {
      console.log("\nUI page → files with static references\n");
      for (const page of pages) {
        const files = uiEvidence.pageFiles.get(page.route);
        console.log("  " + (files ? "✓" : "✗") + " " + page.route);
        if (files) console.log("      " + [...files].sort().join(", "));
      }
      console.log("\nMethod + route → files with explicit static references\n");
      for (const route of routes) {
        const identity = route.method + " " + route.route;
        const files = evidence.routeFiles.get(identity);
        console.log("  " + (files ? "✓" : "✗") + " " + identity);
        if (files) console.log("      " + [...files].sort().join(", "));
      }
    }
  }

  const failures = [
    thresholdFailure("API path", coveredPathSet.size, declaredPathSet.size, args.minApi),
    thresholdFailure("UI page", coveredPages.length, pages.length, args.minUi),
  ].filter((message): message is string => message !== null);
  for (const failure of failures) console.error(failure);
  if (failures.length > 0) process.exitCode = 1;
}

main();
