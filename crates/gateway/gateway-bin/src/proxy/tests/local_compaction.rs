use super::super::ws_codec::{
    CODEX_SUMMARY_LINE, WsConnectionReplay, WsTurnKind, decode_ws_response_create_frame,
    ws_extract_request_defaults, ws_frame_body_session_fields,
};
use super::super::ws_session::{remember_ws_turn_replay, resolve_ws_turn_replay};
use gateway_upstream::{CodexResponseOwner, PreviousResponseStore, ResponseMetadata};
use serde_json::{Value, json};

fn kind(body: &Value) -> WsTurnKind {
    WsTurnKind::classify(body.as_object().unwrap())
}

fn summary(n: usize) -> Value {
    json!({"role":"user","content":format!("{CODEX_SUMMARY_LINE}window {n}")})
}

fn metadata() -> ResponseMetadata {
    ResponseMetadata {
        siwc: true,
        api_key_id: "key".into(),
        root_session_id: Some("session".into()),
        codex_owner: Some(CodexResponseOwner {
            node_key: "codex_vm:slot".into(),
            account_id: Some("workspace".into()),
            kernel_account: None,
        }),
        ..Default::default()
    }
}

#[test]
fn summary_requires_the_entire_first_line_in_a_user_message() {
    let (a, b) = CODEX_SUMMARY_LINE.split_at(57);
    let valid = json!({"type":"message","role":"user","content":[
        {"type":"input_image","image_url":"test"},
        {"type":"input_text","text":a},
        {"type":"input_text","text":b},
        {"type":"input_text","text":"new context"}
    ]});
    let body = json!({"input":[{"role":"developer","content":"setup"},valid,{"role":"user","content":"next"}]});
    assert_eq!(kind(&body), WsTurnKind::LocalCompaction);
    let mut warmup = body.clone();
    warmup["generate"] = json!(false);
    assert_eq!(kind(&warmup), WsTurnKind::Warmup);
    for id in [json!("resp_parent"), json!(""), Value::Null] {
        let mut flat = body.clone();
        flat["previous_response_id"] = id.clone();
        assert_eq!(kind(&flat), WsTurnKind::Standard);
        let wrapped = json!({"type":"response.create","previous_response_id":id,"response":body});
        let decoded =
            decode_ws_response_create_frame(&serde_json::to_vec(&wrapped).unwrap()).unwrap();
        assert_eq!(WsTurnKind::classify(&decoded), WsTurnKind::Standard);
    }
    for text in [
        CODEX_SUMMARY_LINE.trim_end().to_owned(),
        format!("quote: {CODEX_SUMMARY_LINE}"),
        format!("{} summary", CODEX_SUMMARY_LINE.trim_end()),
        "please summarize".into(),
    ] {
        assert_eq!(
            kind(&json!({"input":[{"role":"user","content":text}]})),
            WsTurnKind::Standard
        );
    }
    let tools = json!({"type":"additional_tools","role":"developer","tools":[]});
    assert_eq!(
        kind(&json!({"input":[tools,summary(0)]})),
        WsTurnKind::LocalCompaction
    );
    assert_eq!(
        kind(&json!({"input":[summary(0),tools]})),
        WsTurnKind::Standard
    );
    assert_eq!(
        kind(&json!({"input":[{"role":"developer","content":CODEX_SUMMARY_LINE}]})),
        WsTurnKind::Standard
    );
    for unexpected in [
        json!({"type":"additional_tools","role":"user","tools":[]}),
        json!({"type":"additional_tools","role":"developer","tools":[{}]}),
        json!({"type":"additional_tools","role":"developer","tools":null}),
        json!({"type":"message","role":"assistant","content":"old"}),
        json!({"type":"reasoning"}),
        json!({"type":"compaction","encrypted_content":"opaque"}),
        json!({"type":"custom_tool_call","call_id":"f"}),
        json!({"type":"function_call_output","call_id":"f","output":"ok"}),
    ] {
        assert_eq!(
            kind(&json!({"input":[unexpected,summary(0)]})),
            WsTurnKind::Standard
        );
    }
}

#[test]
fn thirty_local_compactions_do_not_accumulate_old_turns_or_pending_calls() {
    let store = PreviousResponseStore::new();
    let mut replay = WsConnectionReplay::new(32, 4096);
    let setup = json!({"model":"example","instructions":"keep","tools":[{"type":"function","name":"stale"}],"tool_choice":"required","prompt_cache_key":"cache"});
    let setup = setup.as_object().unwrap();
    // A long input and a deliberately small cache force a packed snapshot.
    let old = json!([{"role":"user","content":"word ".repeat(460_000)}]);
    let call = json!({"type":"function_call","name":"read","arguments":"{}","call_id":"pending"});
    replay.remember(
        "resp_old",
        old,
        vec![call.clone()],
        ws_frame_body_session_fields(setup),
        ws_extract_request_defaults(setup),
        Some("session".into()),
        false,
        metadata(),
    );
    assert!(replay.expanded_size_hint(&Default::default(), WsTurnKind::Standard) > 2_000_000);
    let resolve = |replay: &WsConnectionReplay, body: &mut Value| {
        let k = kind(body);
        resolve_ws_turn_replay(
            replay,
            &store,
            body.as_object_mut().unwrap(),
            k,
            "key",
            |_| Some("workspace".into()),
        )
        .unwrap()
    };
    let mut next = Value::Null;
    for n in 1..=30 {
        let mut items = vec![
            json!({"type":"additional_tools","role":"developer","tools":[{"type":"custom","name":"new"}]}),
        ];
        items.extend(
            (0..16).map(|i| json!({"role":if i<5 {"developer"}else{"user"},"content":"retained"})),
        );
        items.push(summary(n));
        let mut body = json!({"input":items,"client_metadata":{"turn_id":"turn"}});
        assert_eq!(kind(&body), WsTurnKind::LocalCompaction);
        assert_eq!(
            replay.expanded_size_hint(body.as_object().unwrap(), kind(&body)),
            0
        );
        let resolved = resolve(&replay, &mut body);
        assert_eq!(body["input"], Value::Array(items));
        assert_eq!(body["input"].as_array().unwrap().len(), 18);
        assert_eq!(body["model"], "example");
        assert_eq!(body["instructions"], "keep");
        assert_eq!(body["prompt_cache_key"], "cache");
        for key in ["previous_response_id", "tools", "tool_choice"] {
            assert!(body.get(key).is_none());
        }
        assert!(!resolved.used_prev_store_fallback);
        assert_eq!(resolved.metadata, Some(metadata()));
        // Resolving a frame is read-only. Only a terminal result advances the snapshot.
        assert_eq!(replay.prior_items(), Some(if n == 1 { 2 } else { 19 }));
        let body = body.as_object().unwrap();
        remember_ws_turn_replay(
            &mut replay,
            resolved.used_prev_store_fallback,
            format!("resp_{n}"),
            body["input"].clone(),
            vec![call.clone()],
            ws_frame_body_session_fields(body),
            ws_extract_request_defaults(body),
            resolved.ws_chain_session_id,
            false,
            None,
            resolved.metadata.unwrap(),
        );
        next = body["input"].clone();
    }
    let mut tool =
        json!({"input":[{"type":"function_call_output","call_id":"pending","output":"ok"}]});
    resolve(&replay, &mut tool);
    assert_eq!(tool["input"].as_array().unwrap().len(), 20);
    assert_eq!(tool["input"][17], summary(30));
    assert_eq!(tool["input"][18], call);
    let mut ordinary = json!({"input":"go"});
    resolve(&replay, &mut ordinary);
    assert_eq!(
        &ordinary["input"].as_array().unwrap()[..18],
        next.as_array().unwrap()
    );
    assert_eq!(ordinary["input"].as_array().unwrap().len(), 19);
}

#[test]
fn local_compaction_requires_the_same_owner_but_no_live_parent() {
    let store = PreviousResponseStore::new();
    for global in [false, true] {
        let mut replay = WsConnectionReplay::new(4, 4096);
        let config = json!({"model":"old","instructions":"old"});
        let defaults = ws_extract_request_defaults(config.as_object().unwrap());
        remember_ws_turn_replay(
            &mut replay,
            global,
            "resp_parent",
            json!("old"),
            vec![],
            None,
            defaults,
            Some("session".into()),
            false,
            None,
            metadata(),
        );
        replay.mark_local_interrupt("resp_parent");
        let before = json!({"model":"current","instructions":"","input":[summary(1)]});
        for (key, workspace, success) in [
            ("other", "workspace", false),
            ("key", "changed", false),
            ("key", "workspace", true),
        ] {
            let mut body = before.clone();
            let k = kind(&body);
            let result = resolve_ws_turn_replay(
                &replay,
                &store,
                body.as_object_mut().unwrap(),
                k,
                key,
                |_| Some(workspace.into()),
            );
            assert_eq!(body, before);
            if success {
                let result = result.unwrap();
                assert!(!result.used_prev_store_fallback);
                assert_eq!(result.metadata, Some(metadata()));
            } else {
                assert_eq!(
                    result.unwrap_err()["error"]["code"],
                    "previous_response_not_found"
                );
            }
        }
        let fresh = WsConnectionReplay::new(4, 4096);
        let mut clean = json!({"input":[summary(2)]});
        let k = kind(&clean);
        let result = resolve_ws_turn_replay(
            &fresh,
            &store,
            clean.as_object_mut().unwrap(),
            k,
            "other",
            |_| None,
        )
        .unwrap();
        assert!(result.metadata.is_none() && clean.get("model").is_none());
    }
}
