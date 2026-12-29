// Mirrors matchConversation in src/search.js. Keep references to the selected
// fields only. Even a very large tool result is joined only if it wins.
use memchr::{memchr2_iter, memmem::find};
use serde_json::{json, Value};

// Rule out a file before JSON parsing using one required literal. Only
// ASCII words and uncased CJK ideographs can take this shortcut. Escaped
// code points, special folds into ASCII and the implicit title need care.
pub fn definite_miss(raw: &[u8], terms: &[String]) -> bool {
    let Some(term) = terms
        .iter()
        .filter(|word| {
            !word.is_empty()
                && !"新对话".contains(word.as_str())
                && (word
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
                    || word.chars().all(|c| ('一'..='\u{9fff}').contains(&c)))
        })
        .max_by_key(|s| s.len())
    else {
        return false;
    };
    let needle = term.as_bytes();
    let found = if term.is_ascii() {
        memchr2_iter(needle[0], needle[0].to_ascii_uppercase(), raw).any(|i| {
            raw.get(i..i + needle.len())
                .is_some_and(|slice| slice.eq_ignore_ascii_case(needle))
        })
    } else {
        find(raw, needle).is_some()
    };
    !(found
        || find(raw, br"\u").is_some()
        || term.contains('k') && find(raw, "K".as_bytes()).is_some()
        || term.contains('i') && find(raw, "İ".as_bytes()).is_some())
}

type Chunk<'a> = [&'a str; 3]; // summary, detail, output, or a single text
type Hit<'a> = (Chunk<'a>, usize); // chunk and query term index

fn text(value: &Value) -> Option<&str> {
    match value {
        Value::Null => Some(""),
        _ => value.as_str(),
    }
}

fn list(value: &Value) -> Option<&[Value]> {
    match value {
        Value::Null => Some(&[]),
        _ => value.as_array().map(Vec::as_slice),
    }
}

fn cover(mut mask: u16, chunk: Chunk, terms: &[String], all: u16) -> u16 {
    for field in chunk {
        if field.is_empty() || mask == all {
            continue;
        }
        let folded = field.to_lowercase();
        for (i, term) in terms.iter().enumerate() {
            if mask & (1 << i) == 0 && folded.contains(term) {
                mask |= 1 << i;
            }
        }
    }
    mask
}

fn scan_message<'a>(msg: &'a Value, terms: &[String], all: u16) -> Option<(u16, Option<Hit<'a>>)> {
    let parts = list(&msg["parts"])?;
    let mut mask = 0;
    let mut first_term = None;
    let mut first_chunk = None;
    let mut add = |chunk: Chunk<'a>| {
        let before = mask;
        mask = cover(mask, chunk, terms, all);
        if before & 1 == 0 && mask & 1 != 0 {
            first_term = Some((chunk, 0));
        }
        // For a partial match, break ties within a tool by query order.
        if before == 0 && mask != 0 {
            first_chunk = Some((chunk, mask.trailing_zeros() as usize));
        }
        mask == all
    };

    // The originals of translated messages and follow-ups precede all sent text.
    for part in parts {
        let owner = match part["type"].as_str() {
            Some("text") => msg,
            Some("followup") => part,
            _ => continue,
        };
        let original = text(&owner["translation"]["original"])?;
        if !original.is_empty() && add([original, "", ""]) {
            return Some((all, first_term));
        }
    }
    for part in parts {
        let chunk = match part["type"].as_str() {
            Some("text" | "followup") => [text(&part["text"])?, "", ""],
            Some("tool") => [
                text(&part["summary"])?,
                text(&part["detail"])?,
                text(&part["output"])?,
            ],
            _ => continue,
        };
        if add(chunk) {
            return Some((all, first_term));
        }
    }
    for attachment in list(&msg["attachments"])? {
        if add([text(&attachment["name"])?, "", ""]) {
            return Some((all, first_term));
        }
    }
    Some((mask, first_chunk))
}

fn excerpt(chunk: Chunk, term: &str) -> Option<String> {
    // ECMAScript whitespace includes the byte order mark and excludes NEL.
    let space = |c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace());
    let mut normalized = String::new();
    for word in chunk
        .iter()
        .flat_map(|s| s.split(space))
        .filter(|s| !s.is_empty())
    {
        if !normalized.is_empty() {
            normalized.push(' ');
        }
        normalized.push_str(word);
    }
    // JS indexes the folded text in UTF-16 units and slices the original.
    // If that splits a surrogate pair only JS can return the exact result.
    let folded = normalized.to_lowercase();
    let index = folded
        .find(term)
        .map(|i| folded[..i].encode_utf16().count());
    let (start, end) = match index {
        Some(i) => (i.saturating_sub(24), i + term.encode_utf16().count() + 52),
        None => (0, 80),
    };
    let mut units = normalized.encode_utf16().skip(start);
    let slice: Vec<_> = units.by_ref().take(end - start).collect();
    let mut result = String::from_utf16(&slice).ok()?;
    if start > 0 {
        result.insert(0, '…');
    }
    if index.is_some() && units.next().is_some() {
        result.push('…');
    }
    Some(result)
}

/// None requests the JS implementation. A JSON null is a definite miss.
pub fn search(conv: &Value, terms: &[String]) -> Option<Value> {
    if !(1..=12).contains(&terms.len()) {
        return None;
    }
    let all = (1u16 << terms.len()) - 1;
    let title = match text(&conv["title"])? {
        "" => "新对话",
        title => title,
    };
    let mut seen = cover(0, [title, "", ""], terms, all);
    let title_matched = seen == all;
    let mut selected = None;
    let mut count = 0;
    for msg in list(&conv["messages"])? {
        let (mask, hit) = scan_message(msg, terms, all)?;
        seen |= mask;
        // Use the first complete message, or the last partial one if the
        // conversation as a whole qualifies and the title alone does not.
        if count == 0 && (mask == all || (mask != 0 && !title_matched)) {
            let id = text(&msg["id"])?;
            selected = Some(((!id.is_empty()).then_some(id), hit?));
        }
        if mask == all {
            count += 1;
        }
    }
    for side in list(&conv["btw"])? {
        let chunk = [text(&side["question"])?, text(&side["answer"])?, ""];
        let mask = cover(0, chunk, terms, all);
        seen |= mask;
        if mask == all {
            if count == 0 {
                selected = Some((None, (chunk, 0)));
            }
            count += 1;
        }
    }
    if seen != all {
        return Some(Value::Null);
    }
    let (id, snippet) = match selected {
        Some((id, (chunk, i))) => (id, Some(excerpt(chunk, &terms[i])?)),
        None => (None, None),
    };
    Some(json!({
        "titleMatched": title_matched,
        "matchCount": if count == 0 && (title_matched || selected.is_some()) { 1 } else { count },
        "matchedMessageId": id,
        "snippet": snippet,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefilter_only_rejects_unambiguous_misses() {
        for (raw, word) in [
            ("HELLO", "hello"),
            ("{}", "对话"),
            ("原话", "原话"),
            ("İ", "i"),
            ("K", "k"),
            (r"\u0041", "a"),
            ("", "ю"),
        ] {
            assert!(!definite_miss(raw.as_bytes(), &[word.into()]));
        }
        assert!(definite_miss(b"hello", &["other".into()]));
        assert!(definite_miss(b"hello", &["中文".into()]));
    }

    #[test]
    fn original_before_sent_and_full_message_before_side_question() {
        let conv = json!({
            "messages": [{"id":"a", "parts":[
                {"type":"text","text":"one"},
                {"type":"followup","translation":{"original":"一\t二"},"text":"two"}
            ],"attachments":[{"name":"report"}]}],
            "btw":[{"question":"一","answer":"two report"}]
        });
        assert_eq!(
            search(&conv, &["一".into(), "two".into(), "report".into()]),
            Some(json!({
                "titleMatched":false, "matchedMessageId":"a", "snippet":"一 二", "matchCount":2
            }))
        );
    }

    #[test]
    fn last_partial_uses_query_order_within_one_tool() {
        let conv = json!({"title":"install","messages":[
            {"id":"a","parts":[{"type":"text","text":"build"}]},
            {"id":"b","parts":[{"type":"tool","summary":"check","detail":"Q".repeat(60),"output":"RESULT"}]}
        ]});
        let terms = ["build", "result", "check", "install"].map(String::from);
        let hit = search(&conv, &terms).unwrap();
        assert_eq!(hit["matchedMessageId"], "b");
        assert_eq!(hit["snippet"], format!("…{} RESULT", "Q".repeat(23)));
    }

    #[test]
    fn utf16_boundaries_and_ecmascript_space() {
        assert_eq!(
            excerpt(["a\u{feff}b\u{85}c", "", ""], "b").unwrap(),
            "a b\u{85}c"
        );
        let cut = format!("😀{}x", "a".repeat(23));
        assert_eq!(excerpt([&cut, "", ""], "x"), None);
    }
}
