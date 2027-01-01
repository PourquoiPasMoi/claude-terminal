//! Putting two versions of a note together without losing a line of either.
//!
//! `three` is the usual three-way merge by lines: what only one side changed
//! is taken from that side. Lines that both added in one place are all kept.
//! What both changed differently is not decided here. Every function gives
//! the same text on both computers, whichever of them does it.

use std::collections::{HashMap, HashSet};

use crate::memops::entry;

/// Notes are short; texts with more pairs of lines than this are not compared.
const MOST: usize = 25_000_000;

/// For each line of `a`, the line of `b` it is the same as (the longest run
/// of common lines, in order).
fn matches(a: &[&str], b: &[&str]) -> Option<Vec<Option<usize>>> {
    let mut out = vec![None; a.len()];
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(x, y)| x == y).count();
    for (i, to) in out.iter_mut().enumerate().take(start) {
        *to = Some(i);
    }
    for i in 0..end {
        out[a.len() - 1 - i] = Some(b.len() - 1 - i);
    }
    let (x, y) = (&a[start..a.len() - end], &b[start..b.len() - end]);
    if x.len().saturating_mul(y.len()) > MOST {
        return None;
    }
    // Lengths of the longest common run from each pair on.
    let width = y.len() + 1;
    let mut best = vec![0u32; (x.len() + 1) * width];
    for i in (0..x.len()).rev() {
        for j in (0..y.len()).rev() {
            best[i * width + j] = if x[i] == y[j] { best[(i + 1) * width + j + 1] + 1 } else { best[(i + 1) * width + j].max(best[i * width + j + 1]) };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < x.len() && j < y.len() {
        if x[i] == y[j] {
            out[start + i] = Some(start + j);
            (i, j) = (i + 1, j + 1);
        } else if best[(i + 1) * width + j] >= best[i * width + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    Some(out)
}

fn text_of(lines: &[&str]) -> String {
    let mut text = lines.join("\n");
    if !text.is_empty() {
        text.push('\n');
    }
    text
}

/// What `a` and `b` became from `base`, in one text. None when both changed
/// the same lines in different ways.
pub(crate) fn three(base: &str, a: &str, b: &str) -> Option<String> {
    if a == b || b == base {
        return Some(a.to_string());
    }
    if a == base {
        return Some(b.to_string());
    }
    let (o, a, b): (Vec<&str>, Vec<&str>, Vec<&str>) = (base.lines().collect(), a.lines().collect(), b.lines().collect());
    let (in_a, in_b) = (matches(&o, &a)?, matches(&o, &b)?);
    let mut out: Vec<&str> = Vec::new();
    let (mut from, mut from_a, mut from_b) = (0, 0, 0);
    for at in 0..=o.len() {
        // The next line that all three have, or the end.
        let (to_a, to_b) = if at == o.len() {
            (a.len(), b.len())
        } else {
            match (in_a[at], in_b[at]) {
                (Some(x), Some(y)) => (x, y),
                _ => continue,
            }
        };
        let (was, x, y) = (&o[from..at], &a[from_a..to_a], &b[from_b..to_b]);
        if x == was {
            out.extend(y);
        } else if y == was || x == y {
            out.extend(x);
        } else if was.iter().all(|l| l.trim().is_empty()) {
            // Both only added: all of it, in an order both computers agree on.
            let (first, second) = if x <= y { (x, y) } else { (y, x) };
            out.extend(woven(first, second)?);
        } else {
            return None;
        }
        if at < o.len() {
            out.push(o[at]);
            (from, from_a, from_b) = (at + 1, to_a + 1, to_b + 1);
        }
    }
    Some(text_of(&out))
}

/// Every line of both, those they have in common once. A line that a text
/// has twice, such as the marks around code, stays twice.
fn woven<'a>(a: &[&'a str], b: &[&'a str]) -> Option<Vec<&'a str>> {
    let (mut out, mut from) = (Vec::new(), 0);
    for (line, to) in a.iter().zip(matches(a, b)?) {
        if let Some(to) = to {
            out.extend_from_slice(&b[from..to]);
            from = to + 1;
        }
        out.push(*line);
    }
    out.extend_from_slice(&b[from..]);
    Some(out)
}

fn heading(line: &str) -> bool {
    let marks = line.bytes().take_while(|b| *b == b'#').count();
    (1..7).contains(&marks) && line[marks..].starts_with(' ')
}

/// Every line of `a`, and those of `b` that `a` does not have, each under
/// the heading it stood under.
pub(crate) fn both(a: &str, b: &str) -> String {
    let known: HashSet<&str> = a.lines().map(str::trim).collect();
    let mut out: Vec<String> = a.lines().map(str::to_string).collect();
    let (mut under, mut groups): (Option<&str>, Vec<(Option<&str>, Vec<&str>)>) = (None, Vec::new());
    let (lines, whole) = (b.lines().collect::<Vec<_>>(), a.lines().collect::<Vec<_>>());
    let mut at = 0;
    while at < lines.len() {
        let line = lines[at];
        at += 1;
        // Code goes with the marks around it, or not at all.
        if line.trim_start().starts_with("```") {
            let end = lines[at..].iter().position(|l| l.trim_start().starts_with("```")).map(|i| at + i + 1).unwrap_or(lines.len());
            let block = &lines[at - 1..end];
            at = end;
            if !whole.windows(block.len()).any(|w| w == block) {
                match groups.last_mut().filter(|(h, _)| *h == under) {
                    Some((_, lines)) => lines.extend(block),
                    None => groups.push((under, block.to_vec())),
                }
            }
            continue;
        }
        if heading(line) {
            // Two titles would make two notes.
            under = if line.starts_with("# ") { None } else { Some(line) };
            continue;
        }
        if line.trim().is_empty() || known.contains(line.trim()) {
            continue;
        }
        match groups.last_mut().filter(|(h, _)| *h == under) {
            Some((_, lines)) => lines.push(line),
            None => groups.push((under, vec![line])),
        }
    }
    for (head, lines) in groups {
        let place = match head {
            None => out.iter().skip(1).position(|l| heading(l)).map(|i| i + 1),
            Some(h) => out.iter().position(|l| l.trim() == h.trim()).map(|at| out[at + 1..].iter().position(|l| heading(l)).map(|i| at + 1 + i).unwrap_or(out.len())),
        };
        let missing = head.is_some() && place.is_none();
        let end = place.unwrap_or(out.len());
        let last = out[..end].iter().rposition(|l| !l.trim().is_empty()).map(|i| i + 1).unwrap_or(0);
        let mut block: Vec<String> = Vec::new();
        if missing {
            block.extend([String::new(), head.unwrap_or("").to_string()]);
        } else if last > 0 && heading(&out[last - 1]) && out[last - 1].starts_with("# ") {
            block.push(String::new());
        }
        block.extend(lines.iter().map(|l| l.to_string()));
        out.splice(last..last, block);
    }
    let lines: Vec<&str> = out.iter().map(String::as_str).collect();
    text_of(&lines)
}

/// Whether `a` has every line of `b`, and as often.
pub(crate) fn holds(a: &str, b: &str) -> bool {
    let mut known: HashMap<&str, usize> = HashMap::new();
    for l in a.lines() {
        *known.entry(l.trim()).or_default() += 1;
    }
    b.lines().map(str::trim).filter(|l| !l.is_empty()).all(|l| known.get_mut(l).filter(|n| **n > 0).map(|n| *n -= 1).is_some())
}

/// The index of two computers as one. It is never merged as a text: each
/// note has one line, taken from the side that changed it (from `newer` when
/// both did, or when it is not known), and other lines are kept from both.
/// `there`: whether a note exists here.
pub(crate) fn index(base: Option<&str>, newer: &str, older: &str, there: impl Fn(&str) -> bool) -> String {
    fn entries(text: &str) -> HashMap<&str, &str> {
        text.lines().filter_map(|l| entry(l).map(|(p, _)| (p, l))).collect()
    }
    let (was, new, old) = (base.map(entries).unwrap_or_default(), entries(newer), entries(older));
    // The line a note gets, or none when it goes.
    let line = |path: &str| -> Option<String> {
        let (w, n, o) = (was.get(path), new.get(path), old.get(path));
        match (n, o) {
            (Some(n), Some(o)) => Some(if w.is_some() && w == Some(n) { o } else { n }.to_string()),
            // One of them has no line: it took it out, or never had it.
            (Some(l), None) | (None, Some(l)) => (w.is_none() || there(path)).then(|| l.to_string()),
            (None, None) => None,
        }
    };
    let mut out: Vec<String> = Vec::new();
    let mut done: HashSet<&str> = HashSet::new();
    let before: HashSet<&str> = base.unwrap_or("").lines().collect();
    let over: HashSet<&str> = older.lines().collect();
    for l in newer.lines() {
        match entry(l) {
            Some((path, _)) => {
                if done.insert(path) {
                    out.extend(line(path));
                }
            }
            // A heading or a remark that the other side took out.
            None if !l.trim().is_empty() && before.contains(l) && !over.contains(l) => {}
            None => out.push(l.to_string()),
        }
    }
    // What only the older one has, under the heading it has there.
    let mut extra = String::new();
    let mine: HashSet<&str> = newer.lines().collect();
    for l in older.lines() {
        match entry(l) {
            Some((path, _)) if !done.contains(path) => {
                done.insert(path);
                if let Some(l) = line(path) {
                    extra.push_str(&format!("{l}\n"));
                }
            }
            None if heading(l) || (!l.trim().is_empty() && !mine.contains(l) && !before.contains(l)) => extra.push_str(&format!("{l}\n")),
            _ => {}
        }
    }
    let lines: Vec<&str> = out.iter().map(String::as_str).collect();
    both(&text_of(&lines), &extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "# X\n\n## Status\n- built\n- tested\n\n## Next\n- ship\n";

    /// Both computers must come to the same text.
    fn same(base: &str, a: &str, b: &str) -> Option<String> {
        let one = three(base, a, b);
        assert_eq!(one, three(base, b, a));
        one
    }

    #[test]
    fn changes_in_different_places_are_both_kept() {
        let a = BASE.replace("- built\n", "- built twice\n");
        let b = BASE.replace("- ship\n", "- ship\n- write the readme\n");
        assert_eq!(same(BASE, &a, &b).unwrap(), "# X\n\n## Status\n- built twice\n- tested\n\n## Next\n- ship\n- write the readme\n");
        // A removal counts as a change too.
        let c = BASE.replace("- tested\n", "");
        assert_eq!(same(BASE, &c, &b).unwrap(), "# X\n\n## Status\n- built\n\n## Next\n- ship\n- write the readme\n");
        assert_eq!(same(BASE, BASE, &b).unwrap(), b);
        assert_eq!(same(BASE, &a, &a).unwrap(), a);
    }

    #[test]
    fn lines_added_in_one_place_are_all_kept_once() {
        let a = BASE.replace("- tested\n", "- tested\n- from a\n- the same\n");
        let b = BASE.replace("- tested\n", "- tested\n- from b\n- the same\n");
        let m = same(BASE, &a, &b).unwrap();
        assert!(m.contains("- from a\n") && m.contains("- from b\n") && m.matches("- the same").count() == 1);
    }

    #[test]
    fn repeated_lines_stay_repeated() {
        let code = |what: &str| BASE.replace("- tested\n", &format!("- tested\n```\n{what}\n```\n"));
        let m = same(BASE, &code("npm i"), &code("cargo b")).unwrap();
        assert!(m.contains("npm i") && m.contains("cargo b") && m.matches("```").count() % 2 == 0, "{m}");
        let m = same(BASE, &code("npm i"), &BASE.replace("- tested\n", "- tested\n- other\n")).unwrap();
        assert!(m.matches("```").count() == 2 && m.contains("- other"), "{m}");
        let m = both(&code("npm i"), &code("cargo b"));
        assert!(m.contains("```\ncargo b\n```") && m.contains("```\nnpm i\n```"), "{m}");
        assert!(both(&m, &code("cargo b")) == m && !holds("a\n", "a\na\n") && holds("a\nb\na\n", "a\na\n"));
    }

    #[test]
    fn one_line_changed_in_two_ways_is_not_decided() {
        let (a, b) = (BASE.replace("- built\n", "- built on A\n"), BASE.replace("- built\n", "- built on B\n"));
        assert_eq!(same(BASE, &a, &b), None);
        // Nor when one changed what the other took out.
        assert_eq!(same(BASE, &a, &BASE.replace("- built\n", "")), None);
    }

    #[test]
    fn a_union_has_every_line_under_its_heading() {
        let m = both(BASE, "# Other title\n\nAn intro.\n\n## Next\n- rest\n- ship\n\n## Links\n- here\n");
        assert_eq!(m, "# X\n\nAn intro.\n\n## Status\n- built\n- tested\n\n## Next\n- ship\n- rest\n\n## Links\n- here\n");
        assert!(holds(&m, BASE) && !holds(BASE, &m));
        assert_eq!(both(&m, BASE), m);
    }

    #[test]
    fn the_index_is_put_together_line_by_line() {
        let base = "# Index\n\n## Projects\n- [a](projects/a.md) — one\n- [b](projects/b.md) — two\n- [gone](projects/gone.md) — old\n\n## Lessons\n";
        let newer = base.replace("— one", "— one, newer").replace("## Lessons\n", "## Lessons\n- [l](lessons/l.md) — here\n");
        let older = base.replace("— two", "— two, changed").replace("- [gone](projects/gone.md) — old\n", "- [c](projects/c.md) — three\n").replace("## Lessons\n", "## Lessons\n- [m](lessons/m.md) — there\n\n## Skills\n- a free line\n");
        let m = index(Some(base), &newer, &older, |p| p != "projects/gone.md");
        assert_eq!(
            m,
            "# Index\n\n## Projects\n- [a](projects/a.md) — one, newer\n- [b](projects/b.md) — two, changed\n- [c](projects/c.md) — three\n\n## Lessons\n- [l](lessons/l.md) — here\n- [m](lessons/m.md) — there\n\n## Skills\n- a free line\n"
        );
        // Nothing known of before: the union, with the newer description.
        let m = index(None, "# I\n\n## Projects\n- [a](projects/a.md) — new\n", "# I\n\n## Projects\n- [a](projects/a.md) — old\n- [z](projects/z.md) — z\n", |_| true);
        assert_eq!(m, "# I\n\n## Projects\n- [a](projects/a.md) — new\n- [z](projects/z.md) — z\n");
        // A note whose file is here keeps its line.
        assert!(index(Some(base), base, &older, |_| true).contains("projects/gone.md"));
    }
}
