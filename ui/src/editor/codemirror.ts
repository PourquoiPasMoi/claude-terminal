/**
 * The code editor (CodeMirror 6), set up the way the app wants it. Colours
 * come from editor.css, which reads the theme's variables, so highlighting
 * uses class names rather than colours of its own.
 */

import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, LanguageSupport, syntaxHighlighting, type Language } from "@codemirror/language";
import { gotoLine, highlightSelectionMatches, openSearchPanel, search, searchKeymap, searchPanelOpen } from "@codemirror/search";
import { Compartment, EditorState, Prec, type Extension, type Text } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  type ViewUpdate,
} from "@codemirror/view";
import { highlightTree, tags as t } from "@lezer/highlight";
import type { Lang } from "./languages";

export const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.self], class: "tk-keyword" },
  { tag: [t.string, t.character, t.attributeValue, t.special(t.string)], class: "tk-string" },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.literal, t.color], class: "tk-number" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: "tk-comment" },
  { tag: [t.typeName, t.className, t.namespace], class: "tk-type" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)), t.macroName, t.labelName], class: "tk-function" },
  { tag: [t.propertyName, t.attributeName], class: "tk-property" },
  { tag: [t.special(t.variableName), t.constant(t.variableName), t.standard(t.variableName)], class: "tk-special" },
  { tag: [t.tagName, t.angleBracket], class: "tk-tag" },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.derefOperator], class: "tk-punct" },
  { tag: [t.meta, t.annotation, t.processingInstruction, t.documentMeta], class: "tk-meta" },
  { tag: [t.regexp, t.escape], class: "tk-regexp" },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3], class: "tk-heading" },
  { tag: [t.link, t.url], class: "tk-link" },
  { tag: t.emphasis, class: "tk-emphasis" },
  { tag: t.strong, class: "tk-strong" },
  { tag: t.strikethrough, class: "tk-strike" },
  { tag: t.inserted, class: "tk-inserted" },
  { tag: t.deleted, class: "tk-deleted" },
  { tag: t.invalid, class: "tk-invalid" },
]);

export interface Indent {
  tabs: boolean;
  size: number;
}

/** How the file is indented: tabs or spaces, and how many. */
export function detectIndent(text: string, fallback: number): Indent {
  let tabs = 0;
  let spaces = 0;
  let previous = 0;
  const steps = new Map<number, number>();
  for (const line of text.split("\n", 3000)) {
    if (!line.trim()) continue;
    if (line[0] === "\t") {
      tabs++;
      continue;
    }
    const lead = line.length - line.trimStart().length;
    // " *" lines of a block comment sit one space off.
    if (line[lead] === "*") continue;
    if (lead) spaces++;
    const step = lead - previous;
    if (step === 2 || step === 4 || step === 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = lead;
  }
  if (tabs > spaces) return { tabs: true, size: 4 };
  if (!spaces) return fallback ? { tabs: false, size: fallback } : { tabs: true, size: 4 };
  const best = [...steps].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  return { tabs: false, size: best ?? (fallback || 4) };
}

const language = new Compartment();
const wrapping = new Compartment();
const indentation = new Compartment();

const indentExtension = (indent: Indent): Extension => [indentUnit.of(indent.tabs ? "\t" : " ".repeat(indent.size)), EditorState.tabSize.of(indent.size)];

/** Ctrl+H: the search panel, with the cursor in the replace box. */
function openReplace(view: EditorView): boolean {
  openSearchPanel(view);
  view.dom.querySelector<HTMLInputElement>(".cm-search input[name=replace]")?.focus();
  return true;
}

export interface EditorOptions {
  indent: Indent;
  wrap: boolean;
  readOnly: boolean;
  onUpdate(update: ViewUpdate): void;
}

export function createState(doc: string, options: EditorOptions): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter({ openText: "⌄", closedText: "›" }),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      EditorView.clickAddsSelectionRange.of((event) => event.altKey),
      indentOnInput(),
      syntaxHighlighting(highlight),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection({ eventFilter: (event) => event.altKey && event.shiftKey }),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      Prec.high(
        keymap.of([
          { key: "Mod-g", run: gotoLine, preventDefault: true },
          { key: "Mod-h", run: openReplace, preventDefault: true },
        ]),
      ),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
      EditorState.phrases.of({
        Find: "Find",
        next: "Next",
        previous: "Previous",
        all: "Select all",
        "match case": "Match case",
        regexp: "Regular expression",
        "by word": "Whole word",
        replace: "Replace",
        "replace all": "Replace all",
        close: "Close",
        "Go to line": "Go to line",
        go: "Go",
      }),
      EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
      language.of([]),
      wrapping.of(options.wrap ? EditorView.lineWrapping : []),
      indentation.of(indentExtension(options.indent)),
      options.readOnly ? [EditorState.readOnly.of(true)] : [],
      EditorView.updateListener.of(options.onUpdate),
    ],
  });
}

export const setLanguage = (support: Language | LanguageSupport | null) => language.reconfigure(support ?? []);
export const setWrap = (wrap: boolean) => wrapping.reconfigure(wrap ? EditorView.lineWrapping : []);
export const setIndent = (indent: Indent) => indentation.reconfigure(indentExtension(indent));

export { EditorView, gotoLine, openSearchPanel, searchPanelOpen, openReplace };
export type { EditorState, Text };

/** The smallest change that turns the editor's text into `next`, so the cursor stays put. */
export function replacement(doc: Text, next: string): { from: number; to: number; insert: string } {
  const old = doc.toString();
  let head = 0;
  const most = Math.min(old.length, next.length);
  while (head < most && old[head] === next[head]) head++;
  let tail = 0;
  while (tail < most - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  return { from: head, to: old.length - tail, insert: next.slice(head, next.length - tail) };
}

/** `code` as highlighted HTML nodes, for code blocks outside the editor. */
export async function highlighted(code: string, lang: Lang): Promise<DocumentFragment> {
  const out = document.createDocumentFragment();
  const support = await lang.load().catch(() => null);
  if (!support || code.length > 100_000) {
    out.append(code);
    return out;
  }
  const parser = (support instanceof LanguageSupport ? support.language : support).parser;
  let at = 0;
  highlightTree(parser.parse(code), highlight, (from, to, classes) => {
    if (from > at) out.append(code.slice(at, from));
    const span = document.createElement("span");
    span.className = classes;
    span.textContent = code.slice(from, to);
    out.append(span);
    at = to;
  });
  out.append(code.slice(at));
  return out;
}
