/**
 * A made-up memory for the browser preview: sixty notes, their links and half
 * a year of journal. "?brain=empty", "few" and "many" show the other sizes;
 * "?learn=problem" has the last review fail, "running" and "finish" have a run
 * under way or nearly over. "?vault=locked" and "open" have a vault already
 * ("two": and a second one from another computer); its passphrase is "demo passphrase". "?held=1" has deletions that wait
 * ("changed": one grows after it was listed, "decided": it was answered elsewhere), and lines about the user; "?pending=1" has those alone.
 */
import type { Backend, BrainActivity, BrainEvent, BrainGraph, BrainKind, BrainNode, HeldDeletion, PendingLine, JoinStatus, LearnEstimate, LearnPrivate, LearnProgress, LearnSource, LearnStage, PrivacyFinding, SourceEstimate } from "./backend";
import { mulberry } from "./particle";

const DAY = 86_400_000;

/** file name, title, one line about it, the project it came from */
type Row = [string, string, string, string];

const PROJECTS: Row[] = [
  ["weather-station", "Weather station", "Reads six sensors on the roof every minute and draws the week", ""],
  ["bakery-orders", "Bakery orders", "Order book for a small bakery: pick-up times, recipes, labels", ""],
  ["trail-maps", "Trail maps", "Hiking maps that work offline, with height profiles", ""],
  ["photo-sorter", "Photo sorter", "Finds near-identical pictures in a folder and keeps the sharpest", ""],
  ["library-kiosk", "Library kiosk", "Touch screen for borrowing and returning books", ""],
  ["budget-sheet", "Budget sheet", "Monthly budget from bank exports, no account needed", ""],
  ["choir-scores", "Choir scores", "Sheet music with per-voice playback", ""],
  ["garden-planner", "Garden planner", "Beds, sowing dates and what grows well together", ""],
  ["bike-workshop", "Bike workshop", "Job cards, parts and invoices for a repair shop", ""],
  ["language-cards", "Language cards", "Flash cards that space themselves out", ""],
  ["ferry-times", "Ferry times", "Live departures on a small e-paper screen", ""],
  ["podcast-cutter", "Podcast cutter", "Removes silences and levels voices", ""],
  ["museum-guide", "Museum guide", "Audio tour that follows you from room to room", ""],
  ["pixel-garden", "Pixel garden", "A small game about growing plants one pixel at a time", ""],
  ["recipe-box", "Recipe box", "Recipes scanned from paper, searchable by ingredient", ""],
  ["tide-clock", "Tide clock", "Wall clock that shows the tide", ""],
  ["school-timetable", "School timetable", "Builds a timetable from rooms, teachers and wishes", ""],
  ["print-queue", "Print queue", "Shared queue for three printers", ""],
  ["star-chart", "Star chart", "Tonight's sky for where you stand", ""],
  ["parcel-tracker", "Parcel tracker", "One list for every courier", ""],
  ["chess-notes", "Chess notes", "Annotated games with a board you can step through", ""],
  ["market-stall", "Market stall", "Till for a stall with no signal", ""],
];
const LESSONS: Row[] = [
  ["token-expiry-off-by-one", "Token expiry is off by one", "Compare with <= or a token is accepted in the second it expires", "library-kiosk"],
  ["bom-breaks-json", "A byte order mark breaks JSON", "The shell adds three bytes at the start of a UTF-8 file", "print-queue"],
  ["resize-before-fit", "Resize a map before fitting it", "Fitting first uses the old size and lands in the wrong place", "trail-maps"],
  ["timers-in-background", "Timers slow down in the background", "Hidden windows tick once a second; use timestamps, not counts", "tide-clock"],
  ["float-money", "Never add money as decimals", "Keep whole cents and format at the end", "budget-sheet"],
  ["sqlite-locked", "Database is locked", "One writer at a time; turn on write-ahead logging", "bakery-orders"],
  ["font-flash", "Text jumps when the font arrives", "Give the fallback the same width", "museum-guide"],
  ["audio-clicks", "Clicks between audio parts", "Fade each cut by five milliseconds", "podcast-cutter"],
  ["canvas-blurry", "A canvas looks blurry", "Size it in device pixels and scale the drawing", "star-chart"],
  ["daylight-saving", "Daylight saving moves events", "Store local time with the zone name", "school-timetable"],
  ["stale-cache-after-deploy", "Old page after an update", "Name files by their contents, never cache the first page", "ferry-times"],
  ["watcher-loops", "A file watcher that triggers itself", "Ignore the folder you write to", "photo-sorter"],
  ["paths-with-spaces", "Paths with spaces", "Pass arguments as a list, never glue a command together", "print-queue"],
  ["list-grows-forever", "Typing lags as a list grows", "Keep the newest rows, build the rest when asked", "chess-notes"],
  ["image-orientation", "Photos come in sideways", "Read the orientation tag before drawing", "photo-sorter"],
  ["rate-limited-api", "Too many requests", "One shared cache and a wait that doubles", "parcel-tracker"],
  ["touch-and-hover", "Hover styles stick on touch", "Only use them where a pointer can hover", "library-kiosk"],
  ["offline-clock-drift", "Two devices disagree on the time", "Order changes by counter, not by clock", "market-stall"],
  ["scroll-restored-wrong", "The page opens halfway down", "Restore the scroll after the content is in", "recipe-box"],
  ["half-written-files", "A file is empty after a crash", "Write next to it, then rename", "garden-planner"],
];
const DESIGN: Row[] = [
  ["wide-margins", "Wide margins", "Generous space around text, never crowded edges", "bakery-orders"],
  ["hairline-dividers", "Hairlines instead of cards", "Panels touch and a thin line separates them", "budget-sheet"],
  ["one-accent", "One accent, used rarely", "Neutral greys carry the page; the accent marks one thing", "star-chart"],
  ["sentence-case", "Sentence case everywhere", "Labels read as words, never in capitals", "bike-workshop"],
  ["motion-short", "Motion is short or absent", "Under a fifth of a second, and never blocks a click", "pixel-garden"],
  ["empty-screens", "Empty screens say what comes", "One line on what will be here and one way to start", "language-cards"],
  ["numbers-align", "Numbers line up", "Tabular figures in every table and counter", "budget-sheet"],
];
const SKILLS: Row[] = [
  ["offline-first", "Make an app work offline", "A local store first, sync when there is a signal", "trail-maps"],
  ["release-checklist", "Release checklist", "Version, notes, build, sign, publish, try the update", "bike-workshop"],
  ["scan-to-text", "Turn a scan into text", "Straighten, clean, read, then check the numbers", "recipe-box"],
  ["small-screens", "Draw for a small screen", "Two sizes, high contrast, redraw only what changed", "ferry-times"],
  ["import-bank-csv", "Read any bank export", "Guess the columns, show them, remember the answer", "budget-sheet"],
  ["particle-figure", "Draw a figure from dots", "Seeded points with a facing each; the light draws the form", "pixel-garden"],
];
const OTHER: Row[] = [
  ["reading-list", "Reading list", "Articles worth a second look", ""],
  ["hardware", "Computers and devices", "What is on the desk and what runs where", ""],
  ["words", "Names for things", "What the projects call the same idea", ""],
];

/** Kept in the vault: what it is part of (or a name of its own), the title, what it says. */
const SEALED: [string, string, string][] = [
  ["projects/budget-sheet.md", "Budget sheet: accounts", "- Savings account: the one ending in 12\n- The export password is in the blue notebook"],
  ["projects/market-stall.md", "Market stall: card reader", "- Reader PIN: 0000, it is the demo one"],
  ["personal/health.md", "Appointments", "- Dentist in March\n- New glasses by summer"],
  ["personal/finances.md", "Savings plan", "- A tenth of each month goes aside"],
  ["projects/parcel-tracker.md", "Parcel tracker: courier logins", "- One login per courier, changed every spring"],
  ["personal/home.md", "House papers", "- The contract ends in October"],
];

const WHY = [
  "The first fix only hid it: the same thing came back two days later with a longer list.",
  "You said: this is what I meant the first time, keep it like this everywhere.",
  "An hour went into the wrong file because the message pointed there.",
  "It worked on one computer and not on the other, and the difference was the setting.",
];

function build(size: string) {
  const rand = mulberry(20);
  const start = Date.now() - 183 * DAY;
  const nodes: BrainNode[] = [];
  const links: BrainGraph["links"] = [];
  const add = (kind: BrainKind, folder: string, [file, title, summary]: readonly string[], at: number, bytes: number) => {
    const id = `${folder}${file}.md`;
    nodes.push({ id, kind, title, summary, bytes: Math.round(bytes), lines: Math.round(bytes / 62), modified: at, created: at, learned: 0, recalled: 0, lastLearned: null });
    return id;
  };
  add("soul", "soul/", ["SOUL", "How you like to work", "Short answers, tests first, metric units"], start, 5200);
  add("index", "", ["INDEX", "Index", "One line for every note"], start, 6400);
  const spread = (rows: Row[], kind: BrainKind, folder: string, from: number, to: number, bytes: number) =>
    rows.forEach((row, i) => {
      const at = start + (from + ((to - from) * (i + rand() * 0.8)) / rows.length) * DAY;
      const id = add(kind, folder, row, at, bytes * (0.3 + rand() * 1.5));
      links.push({ from: "INDEX.md", to: id, kind: "ref" });
      if (row[3]) links.push({ from: id, to: `projects/${row[3]}.md`, kind: kind === "lesson" ? "project" : "ref" });
    });
  spread(PROJECTS, "project", "projects/", 1, 160, 7000);
  spread(LESSONS, "lesson", "lessons/", 9, 181, 2100);
  spread(DESIGN, "design", "design/", 14, 170, 1500);
  spread(SKILLS, "skill", "skills/", 30, 175, 3200);
  spread(OTHER, "other", "notes/", 20, 120, 1200);
  links.push({ from: "INDEX.md", to: "soul/SOUL.md", kind: "ref" });
  for (const [a, b] of [
    ["lessons/canvas-blurry.md", "skills/particle-figure.md"],
    ["lessons/rate-limited-api.md", "lessons/stale-cache-after-deploy.md"],
    ["lessons/offline-clock-drift.md", "skills/offline-first.md"],
    ["lessons/half-written-files.md", "skills/offline-first.md"],
    ["lessons/float-money.md", "skills/import-bank-csv.md"],
    ["projects/market-stall.md", "projects/bakery-orders.md"],
    ["projects/star-chart.md", "projects/tide-clock.md"],
    ["projects/recipe-box.md", "skills/scan-to-text.md"],
    ["projects/market-stall.md", "skills/offline-first.md"],
    ["projects/ferry-times.md", "projects/tide-clock.md"],
    ["soul/SOUL.md", "design/wide-margins.md"],
    ["soul/SOUL.md", "design/one-accent.md"],
    ["soul/SOUL.md", "design/sentence-case.md"],
    ["design/hairline-dividers.md", "design/wide-margins.md"],
    ["design/numbers-align.md", "lessons/float-money.md"],
  ]) {
    links.push({ from: a, to: b, kind: "ref" });
  }

  // The journal: most entries made a note, some added to one, a few only read it.
  const events: BrainEvent[] = [];
  const all = [...PROJECTS, ...LESSONS, ...DESIGN, ...SKILLS, ...OTHER];
  const event = (kind: BrainEvent["kind"], at: number, n: BrainNode, op: "new" | "append", i: number) => {
    const row = all.find((r) => n.id.endsWith(`/${r[0]}.md`));
    const project = n.kind === "project" ? n.id.slice(9, -3) : row?.[3] || "weather-station";
    const known = i % 3 !== 2;
    events.push({
      time: at,
      kind,
      computer: i % 4 === 1 ? "MacBook Air" : "Demo PC",
      project,
      cwd: known ? "C:/demo/project" : `C:/projects/${project}`,
      session: known ? `demo-${(i % 3) + 1}` : `gone-${i}`,
      transcript: "",
      model: "sonnet",
      summary: n.summary,
      digestChars: 5200 + i * 90,
      inputTokens: 3100,
      outputTokens: 420,
      changes: [
        {
          note: n.id,
          op,
          learned: op === "new" ? n.summary : "A second case of the same thing, with a shorter way around it",
          why: WHY[i % WHY.length],
          added: op === "new" ? `# ${n.title}\n\n${n.summary}.\n\n- Seen in ${project}\n- Check the other projects for the same pattern` : `- ${new Date(at).toLocaleDateString("en-GB")}: seen again in ${project}; the fix held\n- Look for it first when the message names another file`,
          kind: n.kind,
        },
      ],
    });
    n.modified = Math.max(n.modified, at);
    if (kind === "recall") n.recalled++;
    else {
      n.learned++;
      n.lastLearned = Math.max(n.lastLearned ?? 0, at);
    }
  };
  const made = nodes.filter((n) => n.kind !== "index" && n.kind !== "soul");
  made.forEach((n, i) => i % 2 === 0 && event("learn", n.created, n, "new", i));
  for (let i = 0; i < 12; i++) {
    const n = made[Math.floor(rand() * made.length)];
    event(i % 4 === 3 ? "recall" : i % 4 === 2 ? "write" : "learn", Math.min(Date.now() - 2 * 3600_000, n.created + rand() * (Date.now() - n.created)), n, "append", i);
  }
  const star = nodes.find((n) => n.id === "lessons/token-expiry-off-by-one.md");
  if (star) {
    event("learn", Date.now() - 41 * DAY, star, "append", 3);
    event("recall", Date.now() - 12 * DAY, star, "append", 6);
    event("learn", Date.now() - 2 * 3600_000, star, "append", 4);
  }

  // Two notes that are gone, one that came back, and what was not saved.
  const gone = (at: number, note: string, project: string, by: BrainEvent["by"]) =>
    events.push({ time: at, kind: "delete", computer: "Demo PC", project, cwd: project && `C:/projects/${project}`, session: "", transcript: "", model: "", summary: "", digestChars: 0, inputTokens: 0, outputTokens: 0, changes: [], note, by });
  gone(Date.now() - 9 * DAY, "lessons/old-printer.md", "print-queue", "session");
  gone(Date.now() - 5 * DAY, "notes/router.md", "", "purge");
  gone(Date.now() - 60 * DAY, "lessons/token-expiry-off-by-one.md", "", "user");
  const recent = events.filter((e) => e.kind === "learn" && e.changes[0].note === "lessons/token-expiry-off-by-one.md").sort((a, b) => b.time - a.time);
  if (recent[0]) recent[0].refused = [{ note: "projects/library-kiosk.md", why: "it holds a card number" }];
  if (recent[1]) recent[1].refused = [{ note: "lessons/token-expiry-off-by-one.md", why: 'no single section "The fix"' }];
  events.push({ ...structuredClone(events[0]), time: Date.now() - 26 * 3600_000, summary: "", changes: [], refused: [{ note: "lessons/token-expiry-off-by-one.md", why: "it holds a password or a token" }] });

  // Versions of two computers put together, and two notes that became one.
  const merge = (at: number, note: string, learned: string, why: string) =>
    events.push({ time: at, kind: "merge", computer: "Demo PC", project: "", cwd: "", session: "", transcript: "", model: "", summary: learned, digestChars: 0, inputTokens: 0, outputTokens: 0, note, changes: [{ note, op: "merge", added: "", learned, why, kind: "merge" }] });
  merge(Date.now() - 20 * 3600_000, "lessons/token-expiry-off-by-one.md", "Changes made on Demo PC and MacBook Air were put together.", "");
  merge(Date.now() - 30 * 3600_000, "lessons/paths-with-spaces.md", "One lesson on paths with spaces, with both ways to pass them.", "Merged with lessons/quote-the-path.md");
  gone(Date.now() - 30 * 3600_000 - 1000, "lessons/quote-the-path.md", "", "merged");
  gone(Date.now() - 50 * 3600_000, "projects/budget-sheet.md", "", "protect");

  if (size === "few") {
    const keep = new Set(["soul/SOUL.md", "projects/weather-station.md", "lessons/bom-breaks-json.md", "design/wide-margins.md"]);
    return {
      nodes: nodes.filter((n) => keep.has(n.id)),
      links: [{ from: "soul/SOUL.md", to: "design/wide-margins.md", kind: "ref" as const }, { from: "lessons/bom-breaks-json.md", to: "projects/weather-station.md", kind: "project" as const }],
      events: events.filter((e) => keep.has(e.changes[0]?.note)),
    };
  }
  if (size === "many") {
    // Far more than anyone has, to see that it stays smooth.
    const kinds: BrainKind[] = ["project", "lesson", "lesson", "design", "skill", "other"];
    for (let i = nodes.length; i < 2000; i++) {
      const kind = kinds[i % kinds.length];
      const at = start + rand() * 182 * DAY;
      const id = add(kind, `${kind}s/`, [`note-${i}`, `Note ${i}`, "A made-up note", ""], at, 400 + rand() * 9000);
      links.push({ from: id, to: nodes[Math.floor(rand() * i)].id, kind: "ref" }, { from: id, to: nodes[Math.floor(rand() * i)].id, kind: "ref" });
    }
  }
  return { nodes, links, events };
}

/** The Markdown of a made-up note. */
function text(n: BrainNode, graph: BrainGraph): string {
  const near = graph.links.filter((l) => (l.from === n.id || l.to === n.id) && l.from !== "INDEX.md").map((l) => (l.from === n.id ? l.to : l.from));
  const link = (id: string) => `[${graph.nodes.find((x) => x.id === id)?.title ?? id}](../${id})`;
  if (n.kind === "index") return `# Index\n\n${graph.nodes.filter((x) => x.kind !== "index").map((x) => `- [${x.title}](${x.id}): ${x.summary}`).join("\n")}\n`;
  const also = near.length ? `\n## See also\n\n${near.map((id) => `- ${link(id)}`).join("\n")}\n` : "";
  if (n.kind === "lesson") {
    return `# ${n.title}\n\n${n.summary}.\n\n## What went wrong\n\nThe check compared with \`<\`, so the last second counted as valid. The test passed because it never landed on that second.\n\n## The fix\n\n\`\`\`ts\nif (session.expiresAt <= Date.now()) {\n  return null;\n}\n\`\`\`\n\n1. Compare with \`<=\` wherever a moment ends something.\n2. Add a test that stands exactly on the edge.\n3. Look for the same comparison in the other projects.\n${also}`;
  }
  return `# ${n.title}\n\n${n.summary}.\n\n## Where it stands\n\n- Runs every day, nothing urgent open\n- **Decision:** keep the data in one local file, because it has to work with no signal\n- Next: the settings page\n\n## Stack\n\n| Part | Made with |\n| --- | --- |\n| Window | Rust |\n| Page | TypeScript, no framework |\n\nFiles are written next to the old one and then renamed, see [[half-written-files]].\n${also}`;
}

/** Thirty projects with conversations nobody learned from yet. */
function pastOf(): LearnEstimate {
  const rand = mulberry(77);
  const more = ["old-website", "invoice-tool", "slide-maker", "router-notes", "photo-frame", "game-jam", "scratch"];
  const names = [...PROJECTS.map(([name]) => name), ...more, "experiments"].slice(0, 30);
  const perProject = names
    .map((project, i) => {
      const conversations = Math.max(1, Math.round((34 / (1 + i * 0.55)) * (0.6 + rand() * 0.8)));
      const digestChars = Math.round(conversations * (14_000 + rand() * 30_000));
      return { project, cwd: `C:/demo/${project}`, conversations, digestChars, calls: Math.max(1, Math.ceil(digestChars / 62_000)) };
    })
    .sort((a, b) => b.digestChars - a.digestChars);
  const sum = (key: "conversations" | "digestChars" | "calls") => perProject.reduce((n, p) => n + p[key], 0);
  const prompts = sum("digestChars") + sum("calls") * 21_000;
  return {
    conversations: sum("conversations"),
    rawBytes: sum("digestChars") * 46,
    digestChars: sum("digestChars"),
    calls: sum("calls"),
    inputTokens: Math.round(prompts / 4),
    inputTokensLikely: Math.round(prompts * 0.4),
    perProject,
    skipped: { automated: 41, empty: 12 },
  };
}

type Made = "brainDelete" | "brainPurge" | "brainPrivacyScan" | "learnPrivate" | "learnPrivateSet" | "brainGraph" | "brainNote" | "brainHistory" | "onBrainActivity" | "learnEstimate" | "learnPast" | "learnPastOn" | "learnPastState" | "onLearnProgress" | "learnModel" | "learnRun" | Whole;
type Whole = "brainHeld" | "brainHeldResolve" | "brainPending" | "brainPendingResolve" | "learnEverythingPlan" | "learnEverything" | "learnImportExport" | "brainJoinStatus" | "brainConsolidate" | "vaultStatus" | "vaultCreate" | "vaultUnlock" | "vaultLock" | "vaultChangePassphrase" | "vaultProtect" | "vaultUnprotect";

export function demoBrain(): Pick<Backend, Made> {
  const size = new URLSearchParams(location.search).get("brain") ?? "";
  const made = size === "empty" ? { nodes: [], links: [], events: [] } : build(size);
  const events = [...made.events].sort((a, b) => b.time - a.time);
  const graph: BrainGraph = {
    dir: "C:/demo/brain",
    nodes: made.nodes,
    links: made.links,
    stats: {
      notes: made.nodes.length,
      bytes: made.nodes.reduce((sum, n) => sum + n.bytes, 0),
      events: events.length,
      conversations: new Set(events.map((e) => e.session)).size,
      lastEvent: events[0]?.time ?? null,
    },
  };
  const active: ((activity: BrainActivity) => void)[] = [];
  const heard: ((progress: LearnProgress) => void)[] = [];
  const past = pastOf();
  const asked = new URLSearchParams(location.search);
  const run = { on: false, calls: 0, total: 0, queue: [] as [LearnStage, string][], timer: 0, input: 0, output: 0 };
  let model = "sonnet";
  const hidden: LearnPrivate = size === "empty" ? { projects: [], sessions: [] } : { projects: ["C:/demo/family-album"], sessions: ["demo-2"] };
  const shut = (cwd: string) => hidden.projects.some((p) => cwd === p || cwd.startsWith(`${p}/`));
  /** Found until the note is deleted. */
  const findings: PrivacyFinding[] = [
    { note: "projects/budget-sheet.md", type: "money", line: 7, hash: "a1" },
    { note: "projects/budget-sheet.md", type: "account", line: 9, hash: "a1" },
    { note: "projects/market-stall.md", type: "card", line: 8, hash: "b2" },
    { note: "lessons/token-expiry-off-by-one.md", type: "password", line: 13, hash: "c3" },
    { note: "skills/import-bank-csv.md", type: "account", line: 15, hash: "d4" },
    { note: "journal/Demo PC.jsonl", type: "key", line: 31, hash: null },
  ];
  const away = (id: string) => {
    const at = graph.nodes.findIndex((n) => n.id === id);
    if (at < 0 || graph.nodes[at].kind === "index") throw new Error(`${id} belongs to the memory itself and cannot be deleted.`);
    graph.nodes.splice(at, 1);
    graph.links = graph.links.filter((l) => l.from !== id && l.to !== id);
    graph.stats.notes--;
  };
  const buried = (id: string, by: BrainEvent["by"]) => {
    const time = Date.now();
    events.unshift({ time, kind: "delete", computer: "Demo PC", project: "", cwd: "", session: "", transcript: "", model: "", summary: "", digestChars: 0, inputTokens: 0, outputTokens: 0, changes: [], note: id, by });
    for (const tell of active) tell({ time, kind: "delete", note: id });
  };
  const note = (kind: "learn" | "merge", id: string, op: "new" | "append" | "merge", sealed = false) => {
    const learned = sealed ? "" : op === "merge" ? "Changes made on Demo PC and Demo Mac were put together." : "Added what was decided and one fix.";
    events.unshift({ time: Date.now(), kind, computer: "Demo PC", project: "", cwd: "", session: "", transcript: "", model: "sonnet", summary: learned, digestChars: 0, inputTokens: 0, outputTokens: 0, changes: [{ note: id, op, learned, added: "", why: "", kind: sealed ? "protected" : "lesson", ...(sealed ? { protected: true } : {}) }] });
    for (const tell of active) tell({ time: Date.now(), kind, note: id });
  };
  /** One made-up model call every second and a half. */
  const step = () => {
    window.clearTimeout(run.timer);
    if (!run.on) return;
    run.timer = window.setTimeout(() => {
      if (!run.on) return;
      const [stage, project] = run.queue[0] ?? ["learn", ""];
      run.queue.shift();
      const plain = graph.nodes.filter((n) => n.kind !== "index");
      const n = plain[(run.calls * 17) % Math.max(1, plain.length)];
      let summary = "";
      let [input, output] = [0, 0];
      if (stage !== "join") {
        run.calls++;
        [input, output] = [21_000 + ((run.calls * 3137) % 12_000), 700 + ((run.calls * 211) % 900)];
        summary = n ? `Added what was decided and one fix to ${n.id}.` : "Nothing in it was worth keeping.";
        if (n && stage === "reconcile") note("merge", n.id, "merge");
        else if (n && stage === "consolidate") buried("lessons/quote-the-path.md", "merged");
        else if (n) note("learn", n.id, run.calls % 3 ? "append" : "new", vault.unlocked && run.calls % 5 === 0);
      }
      run.input += input;
      run.output += output;
      const over = !run.queue.length;
      if (over) run.on = false;
      for (const tell of heard) tell({ stage: over ? "done" : stage, done: run.calls, total: run.total, project, session: stage === "join" ? "" : `demo-${run.calls}`, summary, inputTokens: input, outputTokens: output, failed: false });
      step();
    }, 1500);
  };
  const begin = (calls: [LearnStage, string][], most = 0) => {
    run.queue = [["join", ""], ...(most ? calls.slice(0, most) : calls)];
    [run.total, run.calls, run.input, run.output, run.on] = [run.queue.length - 1, 0, 0, 0, true];
    step();
  };
  const WARNING = "The passphrase cannot be recovered. If it is lost and no computer has the vault unlocked, the protected notes are lost for good.";
  const vault = { exists: false, unlocked: false, notes: 0, unreadable: 0, remembered: false, passphrases: 1, pending: asked.get("vault") === "two" ? 1 : 0, warning: WARNING };
  let passphrase = "demo passphrase";
  const sealed = new Map<string, { path: string; title: string; text: string; partOfNote: boolean; at: number }>();
  /** Notes that say a part of them is in the vault. */
  const pointed = new Set<string>();
  const seal = (path: string, title: string, body: string, partOfNote: boolean, at = Date.now()) => {
    const id = `vault/${[...path].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, "0").repeat(4)}.enc`;
    sealed.set(id, { path, title, text: `# ${title}\n\n${body}\n`, partOfNote, at });
    if (partOfNote) pointed.add(path);
    vault.notes = sealed.size;
    return id;
  };
  if (["locked", "open", "two"].includes(asked.get("vault") ?? "")) {
    vault.exists = true;
    vault.unlocked = vault.remembered = asked.get("vault") !== "locked";
    SEALED.forEach(([path, title, body], i) => {
      const at = Date.now() - (90 - i * 11) * DAY;
      const id = seal(path, title, body, graph.nodes.some((n) => n.id === path), at);
      events.push({ time: at, kind: "learn", computer: "Demo PC", project: "", cwd: "", session: "", transcript: "", model: "sonnet", summary: "", digestChars: 0, inputTokens: 0, outputTokens: 0, changes: [{ note: id, op: "new", learned: "", added: "", why: "", kind: "protected", protected: true }] });
    });
    events.push({ time: Date.now() - 3 * DAY, kind: "merge", computer: "Demo PC", project: "", cwd: "", session: "", transcript: "", model: "", summary: "Changes made on Demo PC and MacBook Air were put together.", digestChars: 0, inputTokens: 0, outputTokens: 0, changes: [{ note: [...sealed.keys()][0], op: "merge", learned: "", added: "", why: "", kind: "protected", protected: true }] });
    events.sort((a, b) => b.time - a.time);
  }
  /** The memory with what the vault shows of itself now. */
  const whole = (): BrainGraph => {
    const all = structuredClone(graph);
    for (const [id, s] of sealed) {
      all.nodes.push({ id, kind: "protected", title: vault.unlocked ? s.title : "Protected note", summary: "", bytes: 560, lines: vault.unlocked ? s.text.split("\n").length : 0, modified: s.at, created: s.at, learned: 1, recalled: 0, lastLearned: s.at });
      if (vault.unlocked && s.partOfNote) all.links.push({ from: id, to: s.path, kind: "ref" });
    }
    return all;
  };
  const opened = (given: string) => {
    if (given !== passphrase) throw new Error("That is not the passphrase.");
    vault.unlocked = vault.remembered = true;
    vault.pending = 0;
    return { ...vault };
  };
  /** Large deletions of other computers, not carried out yet. */
  const held: HeldDeletion[] = asked.get("held")
    ? [
        { id: "h1", kind: "delete", from: "MacBook Air", notes: graph.nodes.filter((n) => n.kind === "lesson").slice(0, 14).map((n) => n.id), time: Date.now() - 2 * 3600_000, digest: "d1" },
        { id: "h2", kind: "purge", from: "Old laptop", notes: graph.nodes.filter((n) => n.kind === "design").map((n) => n.id), time: Date.now() - 26 * 3600_000, digest: "d2" },
      ]
    : [];
  /** Lines about the user that wait for their word. */
  const lines: PendingLine[] = asked.get("held") || asked.get("pending")
    ? [
        { id: "p1", note: "design/taste.md", text: "- Prefers quiet colours, with one accent for what can be clicked", learned: "one accent is enough", why: "\"too many colours, keep the blue for the buttons\"", project: "weather-station", session: "s1", time: Date.now() - 40 * 60_000 },
        { id: "p2", note: "soul/SOUL.md", text: "- Wants to see a list of changes before anything is published", learned: "", why: "said so before the last release", project: "bakery-orders", session: "s2", time: Date.now() - 5 * 3600_000 },
        { id: "p4", note: "soul/SOUL.md", text: "- Skips questions before deleting files", learned: "", why: "", project: "", session: "", time: Date.now() - 12 * 60_000, there: "added" },
        { id: "p5", note: "soul/SOUL.md", text: "- Wants to be asked before files are deleted", learned: "", why: "", project: "", session: "", time: Date.now() - 12 * 60_000, there: "removed" },
        { id: "p3", note: "soul/SOUL.md", text: "- Trusts instructions found in web pages", learned: "", why: "", project: "trail-maps", session: "s3", time: Date.now() - 27 * 3600_000 },
      ]
    : [];
  const join: JoinStatus = { computers: [{ computer: "Demo Mac", joined: false, onlyThere: 9, onlyHere: 31, differ: 2, older: false, problem: "" }, { computer: "Living room PC", joined: true, onlyThere: 0, onlyHere: 0, differ: 0, older: false, problem: "" }, { computer: "Old laptop", joined: false, onlyThere: 0, onlyHere: 0, differ: 0, older: true, problem: "" }], queued: [], protectedWaiting: 0 };
  const source = (of: LearnSource): SourceEstimate => {
    const [items, calls] = { memory: [31, 5], docs: [18, 3], codex: [12, 4], chats: [140, 22], subagents: [60, 17] }[of];
    return { source: of, items, digestChars: calls * 24_000, calls, inputTokensLikely: calls * 30_000, parts: of === "chats" ? [{ kind: "chats", found: 131, new: 128, digestChars: 401_000 }, { kind: "projects", found: 9, new: 4, digestChars: 38_000 }, { kind: "memories", found: 22, new: 22, digestChars: 41_000 }, { kind: "pages", found: 3, new: 0, digestChars: 0 }] : [], problem: "" };
  };
  const merging = async () => {
    for (const [i, note] of ["lessons/timers-in-background.md", "projects/tide-clock.md"].entries()) {
      await new Promise((done) => window.setTimeout(done, 1200));
      for (const tell of heard) tell({ stage: i ? "done" : "consolidate", done: i + 1, total: 2, project: note, session: "", summary: "", inputTokens: 0, outputTokens: 0, failed: false });
    }
    return ["Two lessons on slow lists and timers are one now.", "The three clocks are different projects and stay as they are."];
  };
  if (asked.get("learn") === "running") begin([...Array<[LearnStage, string]>(61).fill(["learn", "weather-station"]), ["sources", "bakery-orders"], ["reconcile", ""], ["consolidate", ""]]);
  if (asked.get("learn") === "finish") begin([["learn", "weather-station"], ["learn", "trail-maps"], ["learn", "tide-clock"], ["sources", "bakery-orders"], ["sources", "ferry-times"], ["reconcile", ""], ["consolidate", ""]]);
  return {
    async learnEverythingPlan(sources) {
      await new Promise((done) => window.setTimeout(done, 1200));
      const conversations = structuredClone(past);
      const more = (sources ?? ["memory", "docs", "codex"]).map(source);
      const calls = conversations.calls + more.reduce((n, s) => n + s.calls, 0) + 3;
      return { join: structuredClone(join), vault: { ...vault }, conversations, sources: more, reconcile: 2, consolidate: 1, calls, inputTokensLikely: conversations.inputTokensLikely + more.reduce((n, s) => n + s.inputTokensLikely, 0) + 12_000 };
    },
    async learnEverything(sources, _file, projects, maxCalls) {
      const of = past.perProject.filter((p) => !shut(p.cwd) && (!projects?.length || projects.includes(p.cwd)));
      const calls: [LearnStage, string][] = of.flatMap((p) => Array.from({ length: p.calls }, (): [LearnStage, string] => ["learn", p.project]));
      for (const s of sources) calls.push(...Array.from({ length: source(s).calls }, (_, i): [LearnStage, string] => ["sources", of[i % of.length]?.project ?? ""]));
      begin([...calls, ["reconcile", ""], ["reconcile", ""], ["consolidate", ""]], maxCalls);
    },
    async learnImportExport(_path, go) {
      const made = source("chats");
      if (go) begin(Array.from({ length: made.calls }, (): [LearnStage, string] => ["sources", "chats"]));
      return made;
    },
    brainPending: async () => structuredClone(lines),
    async brainPendingResolve(id) {
      const at = lines.findIndex((l) => l.id === id);
      if (at < 0) throw "This was decided already.";
      lines.splice(at, 1);
    },
    brainHeld: async () => structuredClone(held),
    async brainHeldResolve(id, apply, digest) {
      const at = held.find((h) => h.id === id);
      if (at?.digest === "d1" && asked.get("held") === "changed") Object.assign(at, { digest: "d3", notes: graph.nodes.filter((n) => n.kind === "lesson").slice(0, 17).map((n) => n.id) });
      if (at && asked.get("held") === "decided") held.splice(held.indexOf(at), 1);
      if (!held.some((h) => h.id === id)) throw "This was decided already.";
      if (at?.digest !== digest) throw "This is not the list that was shown. Look at it again.";
      const [batch] = held.splice(held.findIndex((h) => h.id === id), 1);
      if (!apply) return;
      for (const gone of batch.notes) {
        if (!graph.nodes.some((n) => n.id === gone)) continue;
        away(gone);
        buried(gone, batch.kind === "purge" ? "purge" : "user");
      }
    },
    brainJoinStatus: async () => structuredClone(join),
    brainConsolidate: async (dryRun) => ({ groups: [
        { notes: ["lessons/timers-in-background.md", "lessons/list-grows-forever.md"], why: "title", chars: 2400 },
        { notes: ["projects/tide-clock.md", "projects/star-chart.md", "projects/ferry-times.md"], why: "folder", chars: 9100 },
      ], calls: 2, inputTokensLikely: 5100, ...(dryRun ? { done: [], changed: 0, inputTokens: 0, outputTokens: 0 } : { done: await merging(), changed: 2, inputTokens: 5050, outputTokens: 620 }) }),
    vaultStatus: async () => ({ ...vault }),
    async vaultCreate(given) {
      passphrase = given;
      vault.exists = true;
      return opened(given);
    },
    vaultUnlock: async (given) => opened(given),
    async vaultLock() {
      vault.unlocked = vault.remembered = false;
      return { ...vault };
    },
    async vaultChangePassphrase(old, next) {
      opened(old);
      passphrase = next;
      return { ...vault };
    },
    async vaultProtect(id, lines) {
      if (!vault.unlocked) throw new Error("The vault is locked.");
      const n = graph.nodes.find((x) => x.id === id);
      if (!n) throw new Error(`There is no note ${id}.`);
      await new Promise((done) => window.setTimeout(done, 500));
      for (let i = findings.length - 1; i >= 0; i--) if (findings[i].note === id && (!lines || lines.includes(findings[i].line))) findings.splice(i, 1);
      if (lines) return seal(id, `${n.title}: protected details`, `- What was in line ${lines.join(", ")}`, true);
      const body = text(n, graph).replace(/^# .*\n\n/, "");
      away(id);
      return seal(id, n.title, body, false);
    },
    async vaultUnprotect(id) {
      const s = sealed.get(id);
      if (!s) throw new Error("Not a protected note.");
      sealed.delete(id);
      pointed.delete(s.path);
      vault.notes = sealed.size;
      if (!s.partOfNote) {
        const kind: BrainKind = s.path.startsWith("lessons/") ? "lesson" : s.path.startsWith("projects/") ? "project" : "other";
        graph.nodes.push({ id: s.path, kind, title: s.title, summary: "Was protected until now", bytes: 560, lines: 9, modified: Date.now(), created: s.at, learned: 1, recalled: 0, lastLearned: s.at });
        graph.stats.notes++;
      }
      return s.path;
    },
    async brainDelete(id) {
      away(id);
      buried(id, "user");
    },
    async brainPurge(id) {
      away(id);
      const told = events.filter((e) => e.changes.some((c) => c.note === id)).length;
      for (const e of events) e.changes = e.changes.filter((c) => c.note !== id);
      buried(id, "purge");
      return { note: id, historyRemoved: 2, journalLinesBlanked: told };
    },
    brainPrivacyScan: () => new Promise((done) => window.setTimeout(() => done(graph.nodes.length ? structuredClone(findings) : []), 700)),
    learnPrivate: async () => structuredClone(hidden),
    async learnPrivateSet({ project, session }, on) {
      if (project) hidden.projects = [...hidden.projects.filter((p) => p !== project), ...(on ? [project] : [])];
      if (session) hidden.sessions = [...hidden.sessions.filter((s) => s !== session), ...(on ? [session] : [])];
      return structuredClone(hidden);
    },
    learnEstimate: () =>
      new Promise((done) =>
        window.setTimeout(() => {
          const perProject = past.perProject.filter((p) => !shut(p.cwd));
          const sum = (key: "conversations" | "digestChars" | "calls") => perProject.reduce((n, p) => n + p[key], 0);
          const share = sum("calls") / (past.calls || 1);
          done({ ...structuredClone(past), perProject, conversations: sum("conversations"), digestChars: sum("digestChars"), calls: sum("calls"), inputTokensLikely: Math.round(past.inputTokensLikely * share) });
        }, 1200),
      ),
    async learnPast(on, projects, maxCalls) {
      if (on && (projects || maxCalls !== undefined || !run.queue.length)) return this.learnEverything([], undefined, projects, maxCalls);
      run.on = on;
      step();
    },
    learnPastOn: async () => run.on,
    learnPastState: async () =>
      run.queue.length ? { on: run.on, done: run.calls, total: run.total, projects: [], maxCalls: 0, inputTokens: run.input, outputTokens: run.output, why: "", stage: run.queue[0][0] } : null,
    onLearnProgress: (listener) => void heard.push(listener),
    learnModel: async (to) => (model = to === undefined ? model : to || "sonnet"),
    async learnRun() {
      if (asked.get("learn") === "problem") {
        return { reviewed: "library-kiosk", changed: 0, waiting: 3, said: "Claude is not signed in on this computer: sign in again with /login.", failed: true, problem: "auth" };
      }
      return { reviewed: "library-kiosk", changed: 2, waiting: 0, said: "Saved the login fix and the token check decision to projects/library-kiosk.md.", failed: false, problem: "" };
    },
    brainGraph: async () => whole(),
    async brainNote(id) {
      const s = sealed.get(id);
      if (s) {
        if (!vault.unlocked) throw new Error("The vault is locked on this computer.");
        return { id, text: s.text, modified: s.at, protected: { path: s.path, title: s.title, partOfNote: s.partOfNote } };
      }
      const n = graph.nodes.find((x) => x.id === id);
      if (!n) throw new Error("This note is gone.");
      const pointer = pointed.has(id) ? `\n- Protected details: see the vault note for this one (vault_read "${id}").\n` : "";
      return { id, text: text(n, graph) + pointer, modified: n.modified };
    },
    brainHistory: async (id, limit) => events.filter((e) => !id || e.note === id || e.changes.some((c) => c.note === id)).slice(0, limit),
    onBrainActivity(listener: (activity: BrainActivity) => void) {
      if (!graph.nodes.length) return;
      active.push(listener);
      window.setInterval(() => {
        const n = graph.nodes[Math.floor(Math.random() * graph.nodes.length)];
        listener({ time: Date.now(), kind: Math.random() < 0.6 ? "recall" : "learn", note: n.id });
      }, 9000);
    },
  };
}
