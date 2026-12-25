/**
 * Which language a file is written in (from its name, extension or first
 * line) and how to load support for it. Each language is its own chunk,
 * fetched the first time a file of that kind is opened.
 */

import { LanguageSupport, StreamLanguage, type Language, type StreamParser } from "@codemirror/language";

export interface Lang {
  id: string;
  label: string;
  /** Spaces per level when the file itself does not show it; 0 = a tab. */
  indent: number;
  load(): Promise<Language | LanguageSupport | null>;
}

const stream = <T>(parser: StreamParser<T>) => StreamLanguage.define(parser);

/** `#` or `rem` comments, strings, numbers and a list of words: enough for the two small languages below. */
function simple(words: RegExp, comment: RegExp, variable: RegExp): StreamParser<unknown> {
  return {
    token(s) {
      if (s.eatSpace()) return null;
      if (s.match(comment)) {
        s.skipToEnd();
        return "comment";
      }
      if (s.match(/^"(?:[^"\\]|\\.)*"?/) || s.match(/^'(?:[^'\\]|\\.)*'?/)) return "string";
      if (s.match(variable)) return "variableName.special";
      if (s.match(/^\d+(?:\.\d+)?\b/)) return "number";
      if (s.match(words)) return "keyword";
      if (s.match(/^[A-Za-z_]\w*(?=\()/)) return "variableName.function";
      if (s.match(/^@\w+/)) return "meta";
      if (s.match(/^[A-Za-z_]\w*/)) return null;
      s.next();
      return "operator";
    },
  };
}

const gdscript = simple(
  /^(?:and|as|assert|await|break|class|class_name|const|continue|elif|else|enum|extends|false|for|func|if|in|is|match|not|null|or|pass|return|self|signal|static|super|true|var|void|while|preload|load|yield)\b/,
  /^#/,
  /^\$[\w/%]+/,
);

const batch = simple(
  /^(?:call|cd|cls|copy|del|echo|else|endlocal|errorlevel|exist|exit|for|goto|if|in|do|md|mkdir|move|not|pause|popd|pushd|rd|ren|rmdir|set|setlocal|shift|start|title|type|xcopy|equ|neq|lss|leq|gtr|geq|defined)\b/i,
  /^(?:::|rem\b)/i,
  /^(?:%%?~?\w+%?|![\w]+!)/,
);

const lang = (id: string, label: string, indent: number, load: Lang["load"]): Lang => ({ id, label, indent, load });

const js = (jsx: boolean, typescript: boolean) => async () => (await import("@codemirror/lang-javascript")).javascript({ jsx, typescript });
const clike = (name: "kotlin" | "csharp" | "objectiveC" | "dart" | "scala") => async () => stream((await import("@codemirror/legacy-modes/mode/clike"))[name]);

export const PLAIN = lang("text", "Plain text", 2, async () => null);

export const LANGUAGES: Lang[] = [
  PLAIN,
  lang("ts", "TypeScript", 2, js(false, true)),
  lang("tsx", "TSX", 2, js(true, true)),
  lang("js", "JavaScript", 2, js(false, false)),
  lang("jsx", "JSX", 2, js(true, false)),
  lang("json", "JSON", 2, async () => (await import("@codemirror/lang-json")).json()),
  lang("html", "HTML", 2, async () => (await import("@codemirror/lang-html")).html()),
  lang("css", "CSS", 2, async () => (await import("@codemirror/lang-css")).css()),
  lang("scss", "SCSS", 2, async () => stream((await import("@codemirror/legacy-modes/mode/css")).sCSS)),
  lang("less", "Less", 2, async () => stream((await import("@codemirror/legacy-modes/mode/css")).less)),
  lang("md", "Markdown", 2, async () => {
    const { markdown, markdownLanguage } = await import("@codemirror/lang-markdown");
    return markdown({ base: markdownLanguage });
  }),
  lang("rust", "Rust", 4, async () => (await import("@codemirror/lang-rust")).rust()),
  lang("python", "Python", 4, async () => (await import("@codemirror/lang-python")).python()),
  lang("swift", "Swift", 4, async () => stream((await import("@codemirror/legacy-modes/mode/swift")).swift)),
  lang("kotlin", "Kotlin", 4, clike("kotlin")),
  lang("java", "Java", 4, async () => (await import("@codemirror/lang-java")).java()),
  lang("cpp", "C/C++", 4, async () => (await import("@codemirror/lang-cpp")).cpp()),
  lang("objc", "Objective-C", 4, clike("objectiveC")),
  lang("csharp", "C#", 4, clike("csharp")),
  lang("dart", "Dart", 2, clike("dart")),
  lang("scala", "Scala", 2, clike("scala")),
  lang("go", "Go", 0, async () => (await import("@codemirror/lang-go")).go()),
  lang("php", "PHP", 4, async () => (await import("@codemirror/lang-php")).php()),
  lang("ruby", "Ruby", 2, async () => stream((await import("@codemirror/legacy-modes/mode/ruby")).ruby)),
  lang("lua", "Lua", 2, async () => stream((await import("@codemirror/legacy-modes/mode/lua")).lua)),
  lang("shell", "Shell", 2, async () => stream((await import("@codemirror/legacy-modes/mode/shell")).shell)),
  lang("powershell", "PowerShell", 4, async () => stream((await import("@codemirror/legacy-modes/mode/powershell")).powerShell)),
  lang("batch", "Batch", 2, async () => stream(batch)),
  lang("sql", "SQL", 2, async () => (await import("@codemirror/lang-sql")).sql()),
  lang("yaml", "YAML", 2, async () => (await import("@codemirror/lang-yaml")).yaml()),
  lang("toml", "TOML", 2, async () => stream((await import("@codemirror/legacy-modes/mode/toml")).toml)),
  lang("ini", "Settings file", 2, async () => stream((await import("@codemirror/legacy-modes/mode/properties")).properties)),
  lang("xml", "XML", 2, async () => (await import("@codemirror/lang-xml")).xml()),
  lang("docker", "Dockerfile", 2, async () => stream((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile)),
  lang("cmake", "CMake", 2, async () => stream((await import("@codemirror/legacy-modes/mode/cmake")).cmake)),
  lang("diff", "Diff", 2, async () => stream((await import("@codemirror/legacy-modes/mode/diff")).diff)),
  lang("gdscript", "GDScript", 0, async () => stream(gdscript)),
];

const BY_ID = new Map(LANGUAGES.map((l) => [l.id, l]));

const EXTENSIONS: Record<string, string> = {
  ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "jsx",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json", ipynb: "json", map: "json",
  html: "html", htm: "html", vue: "html", svelte: "html", astro: "html",
  css: "css", scss: "scss", less: "less",
  md: "md", markdown: "md", mdx: "md",
  rs: "rust", py: "python", pyw: "python", pyi: "python", swift: "swift", kt: "kotlin", kts: "kotlin", java: "java",
  gradle: "kotlin", c: "cpp", h: "cpp", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", ino: "cpp",
  glsl: "cpp", hlsl: "cpp", gdshader: "cpp", m: "objc", mm: "objc", cs: "csharp", dart: "dart", scala: "scala",
  go: "go", php: "php", rb: "ruby", gemspec: "ruby", podspec: "ruby", lua: "lua",
  sh: "shell", bash: "shell", zsh: "shell", command: "shell", ps1: "powershell", psm1: "powershell", psd1: "powershell",
  bat: "batch", cmd: "batch", sql: "sql", yaml: "yaml", yml: "yaml", toml: "toml",
  ini: "ini", cfg: "ini", conf: "ini", env: "ini", properties: "ini", godot: "ini", tscn: "ini", tres: "ini",
  xml: "xml", svg: "xml", xaml: "xml", csproj: "xml", vcxproj: "xml", plist: "xml", xsd: "xml", xsl: "xml", resx: "xml",
  entitlements: "xml", storyboard: "xml", xib: "xml",
  dockerfile: "docker", cmake: "cmake", diff: "diff", patch: "diff", gd: "gdscript",
};

const NAMES: Record<string, string> = {
  dockerfile: "docker", containerfile: "docker", "cmakelists.txt": "cmake", gemfile: "ruby", rakefile: "ruby", podfile: "ruby",
  fastfile: "ruby", "cargo.lock": "toml", ".bashrc": "shell", ".zshrc": "shell", ".profile": "shell", ".bash_profile": "shell",
  ".gitconfig": "ini", ".editorconfig": "ini", ".npmrc": "ini", ".gitignore": "ini", ".dockerignore": "ini", ".gitattributes": "ini",
  ".prettierrc": "json", ".eslintrc": "json", ".babelrc": "json",
};

const SHEBANGS: [RegExp, string][] = [
  [/\b(python\d?)\b/, "python"],
  [/\b(node|deno|bun)\b/, "js"],
  [/\b(bash|zsh|sh|fish|dash)\b/, "shell"],
  [/\bruby\b/, "ruby"],
  [/\b(pwsh|powershell)\b/, "powershell"],
  [/\bphp\b/, "php"],
  [/\blua\b/, "lua"],
];

export const extensionOf = (name: string) => {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
};

export function languageById(id: string): Lang {
  return BY_ID.get(id) ?? PLAIN;
}

export function languageOf(path: string, firstLine = ""): Lang {
  const base = (path.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
  let id: string | undefined = NAMES[base];
  if (!id && (base.startsWith("dockerfile.") || base.startsWith(".env"))) id = base.startsWith(".env") ? "ini" : "docker";
  id ??= EXTENSIONS[extensionOf(base)];
  if (!id && firstLine.startsWith("#!")) id = SHEBANGS.find(([re]) => re.test(firstLine))?.[1];
  return languageById(id ?? "text");
}

/** The language named after a ``` fence. */
export function languageOfFence(name: string): Lang {
  const lower = name.toLowerCase();
  const alias: Record<string, string> = {
    typescript: "ts", javascript: "js", rust: "rust", python: "python", shell: "shell", console: "shell", "c++": "cpp",
    csharp: "csharp", "c#": "csharp", kotlin: "kotlin", golang: "go", objectivec: "objc", gdscript: "gdscript", powershell: "powershell",
  };
  return languageById(alias[lower] ?? EXTENSIONS[lower] ?? (BY_ID.has(lower) ? lower : "text"));
}
