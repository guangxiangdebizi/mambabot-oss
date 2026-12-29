//! Single read-only pass over the places supplied by UploadCleanup. No network or persistent index.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const LEN: usize = 36;
const BLOCK: usize = 256 * 1024;
const MARKDOWN: &str = r"\.md$";

#[derive(Deserialize)]
struct Request {
    places: Vec<Place>,
    ids: HashSet<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    path: PathBuf,
    #[serde(default)]
    leave: Vec<String>,
    only: Option<String>,
}

#[derive(Serialize)]
struct Report<'a> {
    files: Vec<(PathBuf, Vec<&'a str>)>,
    unread: Vec<PathBuf>,
    places: usize,
    protocol: &'static str,
}

// As in idsIn: an impossible byte rules out every 36-byte window covering it. If the
// byte is legal but in the wrong position (or the id matched), allow overlapping ids.
fn scan<'a>(
    mut file: impl Read,
    wanted: &'a HashSet<String>,
    block: &mut [u8],
) -> io::Result<Vec<&'a str>> {
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    let mut kept = 0;
    loop {
        let count = file.read(&mut block[kept..])?;
        if count == 0 {
            return Ok(hits);
        }
        let size = kept + count;
        let mut at = 0;
        'window: while at + LEN <= size {
            for i in (0..LEN).rev() {
                let byte = block[at + i];
                if !matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-') {
                    at += i + 1;
                    continue 'window;
                }
                if (byte == b'-') != matches!(i, 8 | 13 | 18 | 23) {
                    at += 1;
                    continue 'window;
                }
            }
            let id = std::str::from_utf8(&block[at..at + LEN]).expect("ASCII id");
            if let Some(id) = wanted.get(id) {
                if seen.insert(id) {
                    hits.push(id.as_str());
                }
            }
            at += 1;
        }
        kept = size.min(LEN - 1);
        block.copy_within(size - kept..size, 0);
    }
}

struct Reader<'a> {
    ids: &'a HashSet<String>,
    block: Vec<u8>,
    report: Report<'a>,
}

impl Reader<'_> {
    fn failed(&mut self, path: &Path, err: io::Error) {
        // Files atomically replaced or removed during traversal need no reference.
        if err.kind() != io::ErrorKind::NotFound {
            self.report.unread.push(path.to_owned());
        }
    }

    fn file(&mut self, path: &Path) {
        match File::open(path).and_then(|file| scan(file, self.ids, &mut self.block)) {
            Ok(ids) if !ids.is_empty() => self.report.files.push((path.to_owned(), ids)),
            Ok(_) => {}
            Err(err) => self.failed(path, err),
        }
    }

    fn directory(&mut self, path: &Path, leave: &[String], markdown: bool) {
        let entries = match fs::read_dir(path) {
            Ok(entries) => entries,
            Err(err) => return self.failed(path, err),
        };
        let mut sorted = Vec::new();
        for entry in entries {
            match entry {
                Ok(entry) => sorted.push(entry),
                Err(err) => self.failed(path, err),
            }
        }
        sorted.sort_by_cached_key(|e| e.file_name());
        for entry in sorted {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                // A lossy filename cannot safely identify a conversation in the report.
                self.report.unread.push(path.to_owned());
                continue;
            };
            if leave.iter().any(|skip| {
                name == skip || name.strip_prefix(skip).is_some_and(|s| s.starts_with('.'))
            }) {
                continue;
            }
            let full = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() && !markdown => self.directory(&full, &[], false),
                Ok(t) if t.is_file() => {
                    if !markdown || name.to_ascii_lowercase().ends_with(".md") {
                        self.file(&full);
                    }
                }
                Ok(_) => {} // Never follow links discovered in a directory.
                Err(err) => self.failed(&full, err),
            }
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let request: Request = serde_json::from_reader(io::stdin().lock())?;
    let mut reader = Reader {
        ids: &request.ids,
        block: vec![0; BLOCK],
        report: Report {
            files: Vec::new(),
            unread: Vec::new(),
            places: 0,
            protocol: "upload-refs/1",
        },
    };
    for place in request.places {
        // JavaScript handles other regular expressions with its original RegExp semantics.
        let markdown = match place.only.as_deref() {
            None | Some("") => false,
            Some(MARKDOWN) => true,
            _ => return Err("unsupported filter".into()),
        };
        match fs::metadata(&place.path) {
            Ok(m) if m.is_file() => reader.file(&place.path),
            Ok(_) => reader.directory(&place.path, &place.leave, markdown),
            Err(err) => reader.failed(&place.path, err),
        }
        reader.report.places += 1;
    }
    serde_json::to_writer(io::stdout().lock(), &reader.report)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const B: &str = "e0867728-7425-40de-944b-e07fc1f90ae7";

    #[test]
    fn all_splits_and_overlapping_matches_in_first_seen_order() {
        let wanted = HashSet::from([A.to_owned(), B.to_owned()]);
        for split in 0..=LEN {
            // A and B share one digit.
            let text = format!("{}{A}{}", " ".repeat(128 - split), &B[1..]);
            let mut block = [0; 128];
            assert_eq!(scan(text.as_bytes(), &wanted, &mut block).unwrap(), [A, B]);
        }
        let repeated = format!("{B}{A}{B}{A}");
        assert_eq!(
            scan(repeated.as_bytes(), &wanted, &mut [0; LEN]).unwrap(),
            [B, A]
        );
    }

    #[test]
    fn only_lowercase_ids_in_arbitrary_binary() {
        let input = format!("{}{}{}{B}", A.to_uppercase(), &A[..LEN - 1], "中文");
        let ids = HashSet::from([A.to_owned(), A.to_uppercase(), B.to_owned()]);
        let bytes = [b"\xff\0".as_slice(), input.as_bytes()].concat();
        assert_eq!(scan(&bytes[..], &ids, &mut [0; LEN]).unwrap(), [B]);
    }
}
