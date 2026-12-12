//! Agent state derivation: one pure function over typed inputs, plus table tests.

use codex_live_types::AgentState;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum TurnState {
    #[default]
    Unknown,
    NotStarted,
    Open,
    Finished,
}

/// The most recent state-relevant rollout event, provider-agnostic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LastEvent {
    /// No state-relevant events seen (e.g. only session metadata).
    None,
    /// A tool call / command was issued and its result has not arrived yet.
    ToolRunning,
    /// A tool result came back; the model is up next.
    ToolFinished,
    Reasoning,
    /// A turn started or a model call finished (token_count); waiting on the model.
    AwaitingModel,
    AssistantMessage,
    TurnComplete,
    Aborted,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateInput {
    pub live: bool,
    pub last_event: LastEvent,
    /// Seconds since the newest activity (event timestamp or rollout mtime).
    pub quiet_secs: i64,
    pub idle_after_secs: i64,
}

/// Rules, in order (first match wins):
/// 1. not live, last event `Error` or `Aborted`  -> `Error`
/// 2. not live                                   -> `Done`
/// 3. live, last event `Error`                   -> `Error`
/// 4. live, last event `ToolRunning`             -> `Working` (long commands stay working)
/// 5. live, no open turn, quiet for more than `idle_after_secs` -> `Idle`
/// 6. live, last event `TurnComplete`/`Aborted`  -> `Idle` (waiting for the next turn)
/// 7. live, anything else                        -> `Thinking`
pub fn derive_state(i: StateInput) -> AgentState {
    turn_state(i, TurnState::Unknown)
}

pub fn turn_state(i: StateInput, turn: TurnState) -> AgentState {
    use LastEvent::*;
    match (i.live, i.last_event) {
        (false, Error | Aborted) => AgentState::Error,
        (false, _) => AgentState::Done,
        (true, Error) => AgentState::Error,
        (true, ToolRunning) => AgentState::Working,
        (true, _) if turn != TurnState::Open && i.quiet_secs > i.idle_after_secs => {
            AgentState::Idle
        }
        (true, TurnComplete | Aborted) => AgentState::Idle,
        (true, _) => AgentState::Thinking,
    }
}

/// One short line for the UI. `last_text` is the newest already-redacted log text of the
/// relevant kind (tool command for working, message/error text otherwise).
pub fn current_activity(
    state: AgentState,
    last_event: LastEvent,
    last_text: Option<&str>,
    quiet_secs: i64,
) -> String {
    let text = last_text.filter(|t| !t.is_empty());
    match state {
        AgentState::Working => match text {
            Some(t) => working_line(t),
            None => "running a tool".into(),
        },
        AgentState::Thinking => match last_event {
            LastEvent::Reasoning => "reasoning".into(),
            LastEvent::ToolFinished => "reading tool output".into(),
            LastEvent::AssistantMessage => "writing a reply".into(),
            _ => "waiting on model".into(),
        },
        AgentState::Idle => format!("idle for {}", human_secs(quiet_secs)),
        AgentState::Done => "finished".into(),
        AgentState::Error => match (last_event, text) {
            (LastEvent::Aborted, _) => "turn aborted".into(),
            (_, Some(t)) => format!("error: {}", crate::redact::clean(t)),
            _ => "error".into(),
        },
        AgentState::Unknown => "idle for a while".into(),
    }
}

/// Shell lines keep their redacted command. Other tool labels stay
/// `running {label}` and still pass through [`crate::redact::clean`].
fn working_line(text: &str) -> String {
    let body = text.trim();
    if let Some(rest) = body.strip_prefix("shell:") {
        return crate::redact::clean(&crate::runline::feed_text(rest.trim()));
    }
    if body.starts_with("Ran ") {
        return crate::redact::clean(&crate::runline::feed_text(body));
    }
    format!("running {}", crate::redact::clean(body))
}

fn human_secs(s: i64) -> String {
    let s = s.max(0);
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m", s / 60),
        _ => format!("{}h{}m", s / 3600, (s % 3600) / 60),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentState as S;
    use LastEvent as E;

    const IDLE: i64 = 120;

    #[test]
    fn state_table() {
        #[rustfmt::skip]
        let table: &[(bool, LastEvent, i64, AgentState)] = &[
            // live, last event,         quiet, expected
            (true,  E::ToolRunning,      5,     S::Working),
            (true,  E::ToolRunning,      900,   S::Working),
            (true,  E::Reasoning,        5,     S::Thinking),
            (true,  E::AwaitingModel,    5,     S::Thinking),
            (true,  E::ToolFinished,     5,     S::Thinking),
            (true,  E::AssistantMessage, 5,     S::Thinking),
            (true,  E::None,             5,     S::Thinking),
            (true,  E::Reasoning,        121,   S::Idle),
            (true,  E::AwaitingModel,    120,   S::Thinking),
            (true,  E::AwaitingModel,    3600,  S::Idle),
            (true,  E::TurnComplete,     5,     S::Idle),
            (true,  E::Aborted,          5,     S::Idle),
            (true,  E::Error,            5,     S::Error),
            (true,  E::Error,            900,   S::Error),
            (false, E::TurnComplete,     5,     S::Done),
            (false, E::AwaitingModel,    5,     S::Done),
            (false, E::ToolRunning,      5,     S::Done),
            (false, E::None,             99999, S::Done),
            (false, E::Error,            5,     S::Error),
            (false, E::Aborted,          5,     S::Error),
        ];
        for &(live, last_event, quiet_secs, want) in table {
            let got = derive_state(StateInput {
                live,
                last_event,
                quiet_secs,
                idle_after_secs: IDLE,
            });
            assert_eq!(
                got, want,
                "live={live} last={last_event:?} quiet={quiet_secs}"
            );
        }
    }

    #[test]
    fn activity_lines() {
        assert_eq!(
            current_activity(S::Working, E::ToolRunning, Some("shell: cargo test"), 3),
            "Ran cargo test"
        );
        assert_eq!(
            current_activity(S::Thinking, E::Reasoning, None, 3),
            "reasoning"
        );
        assert_eq!(
            current_activity(S::Idle, E::AwaitingModel, None, 330),
            "idle for 5m"
        );
        assert_eq!(
            current_activity(S::Done, E::TurnComplete, Some("x"), 0),
            "finished"
        );
        assert_eq!(
            current_activity(S::Error, E::Aborted, None, 0),
            "turn aborted"
        );
        assert_eq!(
            current_activity(S::Error, E::Error, Some("stream disconnected"), 0),
            "error: stream disconnected"
        );
    }
}
