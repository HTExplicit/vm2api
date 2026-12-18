// e304cb0a9: any finite run of borrowed turns must leave the home pin intact.
// Exercise a bounded grid here. The induction argument lives in SessionPinRestoration.smt2.
#[tokio::test]
async fn borrowed_turns_do_not_replace_the_session_home() {
    for turns in (0..=16).chain([24, 32, 64]) {
        for (home, backup) in [(2, 1), (10, 1), (10, 9)] {
            super::assert_home_restored(turns, home, backup).await;
        }
    }
}

// bdf520a8f: an unmarked 502 is not the synthetic incomplete SIWC stream.
// The provider can explicitly classify the failure; inference must then defer.
#[test]
fn incomplete_siwc_inference_is_exact_and_preserves_explicit_classification() {
    use scheduler_core::health::infer_error_class;
    use scheduler_proto::{ErrorClass, FailureReport};

    let signature = "siwc_upstream_stream_incomplete";
    let mut variants = vec![
        None,
        Some(signature.to_owned()),
        Some(signature.to_uppercase()),
    ];
    for i in 0..signature.len() {
        let mut v = signature.to_owned();
        v.remove(i);
        variants.push(Some(v));
    }
    for status in 500..=599 {
        for value in &variants {
            let mut report = FailureReport {
                http_status: status,
                error_signature: value.clone(),
                error_message: Some(signature.to_owned()),
                ..Default::default()
            };
            let expected = match status {
                502 if value.as_deref() == Some(signature) => ErrorClass::Transport,
                504 => ErrorClass::Timeout,
                529 => ErrorClass::Overloaded529,
                _ => ErrorClass::Server5xx,
            };
            assert_eq!(infer_error_class(&report), expected, "{status} {value:?}");
            for forced in [
                ErrorClass::Transport,
                ErrorClass::AuthError,
                ErrorClass::Server5xx,
                ErrorClass::Overloaded529,
            ] {
                report.error_class = forced;
                assert_eq!(infer_error_class(&report), forced);
            }
        }
    }
}
