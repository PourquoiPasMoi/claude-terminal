//! Finding the note that helps, at the moment something goes wrong.
//!
//! A search is a few words or a piece of an error message, seldom the exact
//! words of a note. Notes are ranked by how many of the telling words they
//! have, and where: a lesson's name, its line in the index and its Problem
//! line count for more than its other text.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::memops::{self, flat};

const MAX_HITS: usize = 10;
const LINE: usize = 180;
/// Words that say nothing about what is looked for.
const PLAIN: [&str; 46] = [
    "the", "an", "and", "or", "of", "to", "in", "on", "at", "is", "it", "its", "for", "with", "when", "was", "are", "be", "by", "as", "this", "that", "from", "not", "no", "but", "has", "have", "had", "does", "do", "did", "how",
    "what", "why", "my", "me", "we", "you", "after", "can", "will", "there", "error", "failed", "then",
];

#[derive(Debug)]
pub(crate) struct Hit {
    pub note: String,
    pub title: String,
    pub at: usize,
    pub line: String,
}

/// "freezes", "freezing" and "freeze" are one word.
fn root(word: &str) -> String {
    for end in ["ings", "ing", "ies", "es", "ed", "s", "e"] {
        if let Some(short) = word.strip_suffix(end).filter(|s| s.chars().count() >= 4) {
            return short.to_string();
        }
    }
    word.to_string()
}

fn words(text: &str) -> HashSet<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(root).collect()
}

/// The words of a text that say something, each in one form.
pub(crate) fn telling(text: &str) -> HashSet<String> {
    text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() > 1 && !PLAIN.contains(w)).map(root).collect()
}

/// The ten notes of the memory that fit best, with the line that says so.
pub(crate) fn search(memory: &Path, query: &str) -> Vec<Hit> {
    let about: HashMap<String, String> = memops::index_entries(memory).into_iter().collect();
    let pages = crate::brain::notes(memory)
        .into_iter()
        .filter(|(n, ..)| n != "config.json" && !crate::brain::reserved(n))
        .filter_map(|(note, ..)| Some((note.clone(), crate::pending::accepted(memory, &note).filter(|t| !memops::is_pointer(t))?)))
        .collect();
    rank(pages, &about, query)
}

/// The same among these notes (path and text). `about`: what the index says of them.
pub(crate) fn rank(pages: Vec<(String, String)>, about: &HashMap<String, String>, query: &str) -> Vec<Hit> {
    let phrase = query.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let all: HashSet<String> = phrase.split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() > 1).map(str::to_string).collect();
    let telling: HashSet<String> = all.iter().filter(|w| !PLAIN.contains(&w.as_str())).map(|w| root(w)).collect();
    let asked = if telling.is_empty() { all.iter().map(|w| root(w)).collect() } else { telling };
    if phrase.chars().count() < 2 {
        return Vec::new();
    }
    struct Page {
        note: String,
        text: String,
        body: HashSet<String>,
    }
    let pages: Vec<Page> = pages
        .into_iter()
        .map(|(note, text)| {
            let body = words(&format!("{note}\n{}\n{text}", about.get(&note).map(String::as_str).unwrap_or("")));
            Page { note, text, body }
        })
        .collect();
    // A word that few notes have tells more.
    let weight: HashMap<&str, f64> = asked.iter().map(|w| (w.as_str(), (1.0 + pages.len() as f64 / (1 + pages.iter().filter(|p| p.body.contains(w)).count()) as f64).ln())).collect();
    let sum = |found: &HashSet<String>| weight.iter().filter(|(w, _)| found.contains(**w)).map(|(_, x)| x).sum::<f64>();
    let whole: f64 = weight.values().sum();
    let mut out: Vec<(f64, Hit)> = Vec::new();
    for p in &pages {
        let line_about = about.get(&p.note).map(String::as_str).unwrap_or("");
        let title = crate::braingraph::title_of(&p.note, &p.text);
        let has = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase().contains(&phrase);
        let said = p.text.lines().any(has);
        let named = [p.note.as_str(), &title, line_about].iter().any(|t| has(t));
        let share = if whole > 0.0 { sum(&p.body) / whole } else { 0.0 };
        // Less than a third of what was asked is another subject.
        if !said && !named && share < 0.34 {
            continue;
        }
        // The line that fits best, other than the title; a Problem line before others.
        let problem = |l: &str| l.to_lowercase().trim_start_matches(['-', '*', '#', ' ']).starts_with("problem");
        let mut best = (0.0, 0, "");
        for (n, line) in p.text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty() && !l.starts_with("# ")) {
            let fits = (sum(&words(line)) + if has(line) { whole } else { 0.0 }) * if problem(line) { 1.3 } else { 1.0 };
            if fits > best.0 {
                best = (fits, n + 1, line);
            }
        }
        let problems: String = p.text.lines().filter(|l| problem(l)).collect::<Vec<_>>().join("\n");
        let mut score = sum(&p.body) + 2.0 * sum(&words(&format!("{} {title} {line_about}", p.note))) + 1.5 * sum(&words(&problems)) + best.0;
        score += if named { 2.0 * whole } else { 0.0 };
        if p.note.starts_with("lessons/") {
            score *= 1.25;
        }
        let line = if best.2.is_empty() { line_about } else { best.2 };
        out.push((score, Hit { note: p.note.clone(), title: flat(&title, 90), at: best.1.max(1), line: around(line, &asked) }));
    }
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.note.cmp(&b.1.note)));
    // Far behind the best one is noise.
    let least = out.first().map(|(s, _)| s * 0.3).unwrap_or(0.0);
    out.into_iter().take_while(|(s, _)| *s >= least).take(MAX_HITS).map(|(_, hit)| hit).collect()
}

/// A long line, from a little before the first word that was asked for.
fn around(line: &str, asked: &HashSet<String>) -> String {
    let line = line.trim();
    if line.chars().count() <= LINE {
        return line.to_string();
    }
    let list: Vec<&str> = line.split_whitespace().collect();
    let first = list.iter().position(|w| words(w).iter().any(|w| asked.contains(w))).unwrap_or(0);
    let mut start = first;
    while start > 0 && list[start..first].iter().map(|w| w.chars().count() + 1).sum::<usize>() < LINE / 3 {
        start -= 1;
    }
    format!("{}{}", if start > 0 { "… " } else { "" }, flat(&list[start..].join(" "), LINE))
}

/// The hits as a session reads them.
pub(crate) fn told(hits: &[Hit], with: &str) -> String {
    if hits.is_empty() {
        return "Nothing found. Try fewer or other words, such as the program's name or one telling word of the message.".into();
    }
    let list: Vec<String> = hits.iter().map(|h| format!("{} ({})\n  {}: {}", h.note, h.title, h.at, h.line)).collect();
    format!("{}\n\nRead a note that fits with {with}.", list.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_piece_of_an_error_finds_its_lesson_first() {
        let m = std::env::temp_dir().join(format!("ct-recall-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&m);
        let put = |id: &str, text: &str| memops::write_whole(&m.join(id), text.as_bytes()).unwrap();
        put("INDEX.md", "- [bom](lessons/bom.md) — the config is refused after a script saved it\n- [shop](projects/shop.md) — a shop\n");
        put("lessons/bom.md", "# A mark at the start of the file\n\n**Problem:** the build stops with `expected value at line 1 column 1`.\n\n**Fix:** save without it.\n");
        put("lessons/lag.md", "# Typing is slow\n\n**Problem:** the window freezes while the list grows.\n");
        put("projects/shop.md", &format!("# Shop\n\n- the value of a column in the build of line items\n- it froze once\n{}", "- other words\n".repeat(30)));
        put("lessons/old-lag.md", "# Merged into [lag](lag.md)\n");
        for i in 0..30 {
            put(&format!("projects/many-{i}.md"), "# Many\n\nA build with a column.\n");
        }
        let hits = search(&m, "Error: expected value at line 1 column 1");
        assert_eq!((hits[0].note.as_str(), hits[0].at), ("lessons/bom.md", 3));
        assert!(hits[0].title.starts_with("A mark") && hits[0].line.contains("expected value"));
        // Not the same words: the forms of a word, and the line in the index.
        assert_eq!(search(&m, "window freezing")[0].note, "lessons/lag.md");
        assert_eq!(search(&m, "script config refused")[0].note, "lessons/bom.md");
        assert!(search(&m, "build column").len() == MAX_HITS);
        assert!(search(&m, "merged lag").iter().all(|h| h.note == "lessons/lag.md"));
        assert!(search(&m, "zebra crossing").is_empty() && search(&m, " ").is_empty());
        assert!(told(&hits, "memory_read").contains("lessons/bom.md (A mark") && told(&[], "memory_read").starts_with("Nothing found"));
        let long = format!("{} needle {}", "before ".repeat(60), "after ".repeat(60));
        let cut = around(&long, &HashSet::from([root("needle")]));
        assert!(cut.contains("needle") && cut.chars().count() < LINE + 10);
        let _ = std::fs::remove_dir_all(&m);
    }

    /// Searches in a copy of a real memory: CT_TEST_MEMORY=<copy> CT_TEST_QUERY="a|b" cargo test a_real_search -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_search() {
        let m = std::path::PathBuf::from(std::env::var("CT_TEST_MEMORY").unwrap());
        for query in std::env::var("CT_TEST_QUERY").unwrap().split('|') {
            let begun = std::time::Instant::now();
            let text = told(&search(&m, query), "memory_read");
            println!("=== {query} ({} chars, {} ms)\n{text}\n", text.chars().count(), begun.elapsed().as_millis());
        }
    }
}
