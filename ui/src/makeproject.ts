/**
 * "Make a project": the dialog that turns a chat into a project. It asks
 * where (a folder the chat already made, a new one, or one picked), and
 * what to take along; the move itself is done by the app.
 */
import type { Backend, ChatProjectMade, ChatProjectPlan } from "./backend";
import { Dialog } from "./dialog";
import "./makeproject.css";

export interface MakeProjectHost {
  backend: Backend;
  /** The projects folder set by the user, else where most projects are ("" if unknown). */
  root(): string;
  /** Why it cannot be done just now, or null. */
  blocked(id: string): Promise<string | null>;
  /** Move the conversation; where it is open, Claude restarts in the project. */
  move(id: string, folder: string, files: string[]): Promise<ChatProjectMade>;
  /** It is a project now: list it and show the conversation. */
  done(id: string, made: ChatProjectMade): void;
}

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
};

const join = (parent: string, name: string) => `${parent.replace(/[\\/]+$/, "")}${parent.includes("\\") ? "\\" : "/"}${name}`;
const leaf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
/** What may be typed as a folder's name. */
const badName = (name: string) => !name || /[<>:"/\\|?*]/.test(name) || /[. ]$/.test(name) || name === "..";

/** Only one at a time. */
let open: Dialog | null = null;

export async function makeProject(host: MakeProjectHost, id: string, title: string): Promise<void> {
  if (open?.open) return;
  const dlg = (open = new Dialog("Make a project", "mp-dialog"));
  const close = () => {
    dlg.clear();
    dlg.close();
  };
  const refuse = (why: string) => {
    dlg.clear();
    dlg.text(why);
    dlg.button("Close", "primary", close);
  };
  dlg.text("Looking at what this chat did…");
  dlg.button("Cancel", "", close);
  let plan: ChatProjectPlan;
  try {
    const why = await host.blocked(id);
    if (why) return refuse(why);
    plan = await host.backend.chatProjectPlan(id, title, host.root());
  } catch (err) {
    return refuse(String(err));
  }
  if (!dlg.open) return;
  dlg.clear();
  dlg.text("This chat moves into a project folder and carries on there. It then counts as a project: listed with the others, on the dashboard, synced and learned from.");

  // ---- where ------------------------------------------------------------------------------

  const places = node("fieldset", "mp-places");
  places.append(node("legend", "", "Folder"));
  let folder = "";
  const nameBox = node("input", "set-input mp-name");
  nameBox.type = "text";
  nameBox.value = plan.name;
  nameBox.spellcheck = false;
  nameBox.autocomplete = "off";
  nameBox.setAttribute("aria-label", "Project name");
  const newPath = node("small", "mp-path");

  const choice = (value: string, head: string, sub: Node | string) => {
    const label = node("label", "mp-choice");
    const radio = node("input");
    radio.type = "radio";
    radio.name = "mp-folder";
    radio.value = value;
    const text = node("span");
    text.append(node("b", "", head), typeof sub === "string" ? node("small", "mp-path", sub) : sub);
    label.append(radio, text);
    radio.addEventListener("change", () => {
      folder = value;
      draw();
    });
    return { label, radio };
  };
  for (const s of plan.suggestions) {
    const note = s.made ? " · made in this chat" : " · this chat worked there";
    const made = choice(s.path, leaf(s.path) + note, s.path);
    places.append(made.label);
  }
  const fresh = choice("", "New folder", newPath);
  const name = node("span", "mp-newname");
  name.append(node("small", "", "Project name"), nameBox);
  fresh.label.lastElementChild!.append(name);
  places.append(fresh.label);
  nameBox.addEventListener("focus", () => {
    if (!fresh.radio.checked) fresh.radio.click();
  });
  nameBox.addEventListener("input", () => draw());

  let picked: ReturnType<typeof choice> | null = null;
  const browse = node("button", "mp-browse", "Choose another folder…");
  browse.type = "button";
  browse.addEventListener("click", async () => {
    const path = await host.backend.pickFolder(plan.parent);
    if (!path || !dlg.open) return;
    picked?.label.remove();
    picked = choice(path, leaf(path), path);
    places.insertBefore(picked.label, browse);
    picked.radio.click();
  });
  places.append(browse);
  dlg.add(places);

  // ---- what comes along -------------------------------------------------------------------

  let take: HTMLInputElement | null = null;
  if (plan.files.length) {
    const count = plan.files.length === 1 ? "1 item" : `${plan.files.length} items`;
    take = dlg.check(`Move what it made in the chat into the project (${count})`, true, () => {});
    const list = node("ul", "mp-files");
    for (const f of plan.files) list.append(node("li", "", f.dir ? `${f.name}/` : f.name));
    dlg.add(list);
    dlg.add(node("small", "mp-hint", "Nothing is overwritten: where a name is taken, both are kept."));
  }
  const problem = node("p", "mp-error");
  problem.setAttribute("role", "alert");
  problem.hidden = true;
  dlg.add(problem);

  dlg.button("Cancel", "", close);
  const go = dlg.button("Make project", "primary", () => void run());

  const target = () => (fresh.radio.checked ? join(plan.parent, nameBox.value.trim()) : folder);
  const draw = () => {
    const typed = nameBox.value.trim();
    newPath.textContent = join(plan.parent, typed || "…");
    go.disabled = fresh.radio.checked && badName(typed);
  };
  // The folder the chat made comes first; with none, a new one.
  const first = places.querySelector<HTMLInputElement>('input[type="radio"]')!;
  first.checked = true;
  folder = first.value;
  draw();
  nameBox.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !go.disabled) go.click();
  });

  async function run(): Promise<void> {
    const where = target();
    const files = take?.checked ? plan.files.map((f) => f.name) : [];
    problem.hidden = true;
    dlg.lock(true);
    go.textContent = "Moving…";
    try {
      const why = await host.blocked(id);
      if (why) throw new Error(why);
      const made = await host.move(id, where, files);
      host.done(id, made);
      const renamed = made.moved.filter((m) => m.renamed);
      if (!made.warnings.length && !renamed.length) return close();
      dlg.lock(false);
      dlg.clear();
      dlg.title("Project made");
      for (const m of renamed) dlg.text(`${leaf(m.from)} was there already, so it is now ${leaf(m.to)}.`);
      for (const w of made.warnings) dlg.text(w);
      dlg.button("Close", "primary", close);
    } catch (err) {
      dlg.lock(false);
      go.textContent = "Make project";
      problem.textContent = err instanceof Error ? err.message : String(err);
      problem.hidden = false;
      draw();
    }
  }
}
