//! Read-only, one request and one response per line. The server starts us in
//! the conversation directory. Paths and commands are never supplied over IPC.
#![forbid(unsafe_code)]

mod search;

use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, BufRead, Read, Write};

const REQUEST_LIMIT: u64 = 64 * 1024;
const FILE_LIMIT: u64 = 32 * 1024 * 1024;
const REPLY_LIMIT: usize = 8 * 1024 * 1024;

fn is_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

// Only project settled v2 conversations. The server needs the complete file
// for migrations, recovery and any write. Keep unknown metadata intact.
fn project(conv: &mut Value) -> Option<()> {
    if !conv["live"].is_null() {
        return None;
    }
    for message in conv.get_mut("messages")?.as_array_mut()? {
        if !message.is_object()
            || matches!(message["status"].as_str(), Some("running" | "stopping"))
        {
            return None;
        }
        if message["role"] != "assistant" {
            continue;
        }
        if message["parts"].is_null() {
            message["parts"] = json!([]);
        }
        for part in message["parts"].as_array_mut()? {
            let compact = match part["type"].as_str() {
                Some("followup") => continue,
                Some("compact") => true,
                Some(_) => false,
                None => return None,
            };
            part.as_object_mut()?.retain(|key, _| match key.as_str() {
                "type" | "state" => true,
                "trigger" => compact,
                "name" | "summary" => !compact,
                _ => false,
            });
        }
    }
    Some(())
}

fn read(id: &str, request: &Value) -> Option<Value> {
    let file = File::open(format!("{id}.json")).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > FILE_LIMIT {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(FILE_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > FILE_LIMIT {
        return None;
    }
    let terms = match request.get("terms") {
        Some(query) => {
            let words: Vec<String> = serde_json::from_value(query.clone()).ok()?;
            if search::definite_miss(&bytes, &words) {
                return Some(json!({"hit": null}));
            }
            Some(words)
        }
        None => None,
    };
    let mut conv: Value = serde_json::from_slice(&bytes).ok()?;
    drop(bytes);
    if conv["version"] != 2 || conv["id"] != id {
        return None;
    }
    if let Some(terms) = terms {
        let hit = search::search(&conv, &terms)?;
        Some(json!({"hit": hit}))
    } else {
        project(&mut conv)?;
        let mut result = json!({});
        result["light"] = conv;
        Some(result)
    }
}

fn answer(line: &[u8]) -> Option<Vec<u8>> {
    let request: Value = serde_json::from_slice(line).ok()?;
    let id = request["id"].as_str()?;
    if request["v"] != 1 || !is_id(id) {
        return None;
    }
    let mut response = read(id, &request).unwrap_or_else(|| json!({"fallback": true}));
    response["v"] = json!(1);
    response["id"] = json!(id);
    let bytes = serde_json::to_vec(&response).ok()?;
    if bytes.len() > REPLY_LIMIT {
        return serde_json::to_vec(&json!({"v":1, "id":id, "fallback":true})).ok();
    }
    Some(bytes)
}

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        input
            .by_ref()
            .take(REQUEST_LIMIT)
            .read_until(b'\n', &mut line)?;
        if !line.ends_with(b"\n") {
            break;
        }
        let Some(reply) = answer(&line) else { break };
        output.write_all(&reply)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uuid_basenames() {
        assert!(is_id("00000000-0000-0000-0000-000000000000"));
        assert!(!is_id("../00000-0000-0000-0000-000000000000"));
        assert!(!is_id("00000000-0000-0000-0000-00000000000G"));
        assert!(answer(br#"{"v":1,"id":"../outside"}"#).is_none());
    }

    #[test]
    fn recovery_always_reads_the_original() {
        for status in ["running", "stopping"] {
            let mut conv = json!({"messages":[{"status":status}]});
            assert!(project(&mut conv).is_none());
        }
        assert!(project(&mut json!({"messages":[], "live":{}})).is_none());
    }

    #[test]
    fn only_assistant_parts_are_trimmed() {
        let mut conv = json!({"extra":3,"messages":[
            {"role":"user","parts":[{"type":"text","text":"hi"}]},
            {"role":"assistant","parts":[
                {"type":"tool","name":"read","summary":"file","output":"heavy","trigger":1},
                {"type":"followup","text":"yes","extra":true},
                {"type":"compact","state":"ok","trigger":2,"summary":"heavy"}
            ]}
        ]});
        project(&mut conv).unwrap();
        assert_eq!(conv["extra"], 3);
        assert_eq!(conv["messages"][0]["parts"][0]["text"], "hi");
        assert_eq!(
            conv["messages"][1]["parts"],
            json!([
                {"type":"tool","name":"read","summary":"file"},
                {"type":"followup","text":"yes","extra":true},
                {"type":"compact","state":"ok","trigger":2}
            ])
        );
    }
}
