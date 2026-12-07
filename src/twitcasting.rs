use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::{sync::watch, time};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        Error, Message,
        client::IntoClientRequest,
        http::{HeaderValue, header::AUTHORIZATION},
    },
};

const ENDPOINT: &str = "wss://realtime.twitcasting.tv/lives";
const INITIAL_DELAY: Duration = Duration::from_secs(1);
const HISTORY_LIMIT: usize = 100;
const MAX_DELAY: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Live {
    id: String,
    title: String,
    broadcaster_name: String,
    screen_id: String,
    link: String,
    avatar: Option<String>,
    thumbnail: Option<String>,
    created: u64,
    subtitle: Option<String>,
    last_owner_comment: Option<String>,
    current_view_count: Option<u64>,
    comment_count: Option<u64>,
    tags: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RealtimeMessage {
    Movies { movies: Vec<MovieEvent> },
    Greeting { hello: String },
}

#[derive(Deserialize)]
struct MovieEvent {
    movie: Movie,
    broadcaster: Broadcaster,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
struct Movie {
    id: String,
    title: String,
    link: String,
    is_live: bool,
    is_protected: bool,
    created: u64,
    small_thumbnail: Option<String>,
    subtitle: Option<String>,
    last_owner_comment: Option<String>,
    current_view_count: Option<u64>,
    comment_count: Option<u64>,
}

#[derive(Deserialize)]
struct Broadcaster {
    screen_id: String,
    name: String,
    image: Option<String>,
}

fn public_live(event: MovieEvent) -> Option<(u64, Live)> {
    let MovieEvent {
        movie,
        broadcaster,
        tags,
    } = event;
    let account = broadcaster.screen_id.as_str();
    if !movie.is_live
        || movie.is_protected
        || movie.id.is_empty()
        || !movie.id.bytes().all(|byte| byte.is_ascii_digit())
        || account.is_empty()
        || !account
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
    {
        return None;
    }
    let channel_path = format!("twitcasting.tv/{account}");
    let movie_path = format!("{channel_path}/movie/{}", movie.id);
    let supplied_path = movie
        .link
        .strip_prefix("http://")
        .or_else(|| movie.link.strip_prefix("https://"));
    let path = supplied_path.filter(|&path| path == channel_path || path == movie_path)?;
    Some((
        movie.created,
        Live {
            id: movie.id,
            title: movie.title,
            broadcaster_name: broadcaster.name,
            screen_id: broadcaster.screen_id,
            link: format!("https://{path}"),
            avatar: broadcaster.image.and_then(image_url),
            thumbnail: movie.small_thumbnail.and_then(image_url),
            created: movie.created,
            subtitle: movie.subtitle,
            last_owner_comment: movie.last_owner_comment,
            current_view_count: movie.current_view_count,
            comment_count: movie.comment_count,
            tags,
        },
    ))
}

fn image_url(url: String) -> Option<String> {
    let path = url.strip_prefix("https://")?;
    let (host, _) = path.split_once('/')?;
    (host.ends_with(".twitcasting.tv")
        && host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        && !url.contains(['\\', '\r', '\n', '\t']))
    .then_some(url)
}

pub(crate) fn handle_text(text: &str, history: &watch::Sender<Vec<Live>>) {
    match serde_json::from_str::<RealtimeMessage>(text) {
        Ok(RealtimeMessage::Greeting { hello }) if hello == "Moi!" => {
            tracing::debug!("Realtime API greeting received");
        }
        Ok(RealtimeMessage::Movies { movies }) => {
            let mut incoming: Vec<_> = movies.into_iter().filter_map(public_live).collect();
            if incoming.is_empty() {
                return;
            }
            incoming.sort_by_key(|(created, _)| *created);
            history.send_modify(|history| {
                for (_, live) in incoming {
                    history.retain(|previous| previous.id != live.id);
                    history.insert(0, live);
                }
                history.truncate(HISTORY_LIMIT);
            });
        }
        _ => tracing::debug!("Ignoring an invalid or unknown Realtime API message"),
    }
}

pub fn authorization() -> Result<HeaderValue, &'static str> {
    let id = credential("TWITCASTING_CLIENT_ID")?;
    let secret = credential("TWITCASTING_CLIENT_SECRET")?;
    if id.contains(':') {
        return Err("TWITCASTING_CLIENT_ID must not contain a colon");
    }
    let encoded = STANDARD.encode(format!("{id}:{secret}"));
    let mut header = HeaderValue::from_str(&format!("Basic {encoded}"))
        .expect("base64 produces a valid header value");
    header.set_sensitive(true);
    Ok(header)
}

fn credential(name: &'static str) -> Result<String, &'static str> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or(name)
}

pub async fn receive_lives(auth: HeaderValue, latest: watch::Sender<Vec<Live>>) {
    let mut delay = INITIAL_DELAY;
    loop {
        let mut request = ENDPOINT
            .into_client_request()
            .expect("valid Realtime API endpoint");
        request.headers_mut().insert(AUTHORIZATION, auth.clone());

        match time::timeout(Duration::from_secs(15), connect_async(request)).await {
            Ok(Ok((mut socket, _))) => {
                tracing::info!("Realtime API connected");
                let connected_at = time::Instant::now();
                loop {
                    match socket.next().await {
                        Some(Ok(Message::Text(text))) => handle_text(text.as_str(), &latest),
                        Some(Ok(Message::Ping(_))) => {
                            // Tungstenite queues the pong automatically.
                            if let Err(error) = socket.flush().await {
                                log_websocket_error("send_pong", &error);
                                break;
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let close_code = frame.map(|frame| u16::from(frame.code));
                            tracing::warn!(?close_code, "Realtime API sent a close frame");
                            let _ = socket.flush().await;
                            break;
                        }
                        Some(Err(error)) => {
                            log_websocket_error("receive", &error);
                            break;
                        }
                        Some(Ok(_)) => {}
                        None => {
                            tracing::warn!("Realtime API stream ended");
                            break;
                        }
                    }
                }
                if connected_at.elapsed() >= MAX_DELAY {
                    delay = INITIAL_DELAY;
                }
            }
            Ok(Err(error)) => log_websocket_error("connect", &error),
            Err(_) => tracing::warn!("Realtime API connection timed out"),
        }

        tracing::info!(seconds = delay.as_secs(), "Waiting before reconnecting");
        time::sleep(delay).await;
        delay = (delay * 2).min(MAX_DELAY);
    }
}

fn log_websocket_error(operation: &str, error: &Error) {
    // Log only categories and status codes. Errors can contain headers or message data.
    let category = match error {
        Error::ConnectionClosed | Error::AlreadyClosed => "closed",
        Error::Io(_) => "io",
        Error::Tls(_) => "tls",
        Error::Capacity(_) | Error::WriteBufferFull(_) => "capacity",
        Error::Protocol(_) => "protocol",
        Error::Utf8(_) => "utf8",
        Error::AttackAttempt => "attack_attempt",
        Error::Url(_) => "url",
        Error::Http(_) => "http",
        Error::HttpFormat(_) => "http_format",
    };
    let http_status = match error {
        Error::Http(response) => Some(response.status().as_u16()),
        _ => None,
    };
    tracing::warn!(
        operation,
        category,
        ?http_status,
        "Realtime API WebSocket error"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const FIXTURE: &str = include_str!("../tests/fixtures/live_events.anonymized.jsonl");

    #[test]
    fn websocket_tls_configuration_initializes() {
        // The default tokio-tungstenite connector uses this builder.
        let _config = rustls::ClientConfig::builder()
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
    }

    #[test]
    fn reads_greeting_and_all_batched_events_without_receivers() {
        let (latest, _) = watch::channel(Vec::new());
        let mut lines = FIXTURE.lines();
        handle_text(lines.next().unwrap(), &latest);
        assert!(latest.borrow().is_empty());

        for expected_index in [2, 5, 6, 8, 9] {
            handle_text(lines.next().unwrap(), &latest);
            let rx = latest.subscribe();
            let current = rx.borrow();
            let live = current.first().unwrap();
            assert_eq!(live.id, (900000000 + expected_index).to_string());
            assert_eq!(live.title, format!("サンプル配信 {expected_index}"));
            assert_eq!(live.broadcaster_name, format!("配信者 {expected_index}"));
            assert_eq!(
                live.link,
                format!("https://twitcasting.tv/{}", live.screen_id)
            );
        }
        assert!(lines.next().is_none());
        assert_eq!(latest.borrow().len(), 9);
    }

    #[test]
    fn ignores_unknown_fields_and_selects_newest_public_live() {
        let input = FIXTURE.lines().nth(1).unwrap();
        let mut value: serde_json::Value = serde_json::from_str(input).unwrap();
        value["extra"] = true.into();
        value["movies"][0]["movie"]["extra"] = true.into();
        value["movies"].as_array_mut().unwrap().reverse();
        let (latest, _) = watch::channel(Vec::new());

        handle_text(&value.to_string(), &latest);
        assert_eq!(latest.borrow().first().unwrap().id, "900000002");

        value["movies"][0]["movie"]["is_protected"] = true.into();
        handle_text(&value.to_string(), &latest);
        assert_eq!(latest.borrow().first().unwrap().id, "900000001");

        value["movies"][1]["movie"]["is_live"] = false.into();
        let (latest, _) = watch::channel(Vec::new());
        handle_text(&value.to_string(), &latest);
        assert!(latest.borrow().is_empty());
    }

    #[test]
    fn invalid_unknown_and_empty_messages_preserve_latest() {
        let (latest, _) = watch::channel(Vec::new());
        handle_text(FIXTURE.lines().nth(1).unwrap(), &latest);
        let expected = latest.borrow().clone();
        for message in [
            "{",
            r#"{"other":true}"#,
            r#"{"movies":[]}"#,
            r#"{"hello":"Moi!"}"#,
        ] {
            handle_text(message, &latest);
            assert_eq!(*latest.borrow(), expected);
        }
    }

    #[test]
    fn history_discards_oldest_entries_and_updates_repeated_ids() {
        let input = FIXTURE.lines().nth(1).unwrap();
        let mut batch: serde_json::Value = serde_json::from_str(input).unwrap();
        let template = batch["movies"][0].clone();
        let (history, _) = watch::channel(Vec::new());
        for id in 1..=HISTORY_LIMIT + 1 {
            let mut event = template.clone();
            event["movie"]["id"] = id.to_string().into();
            event["movie"]["created"] = (id as u64).into();
            batch["movies"] = serde_json::json!([event]);
            handle_text(&batch.to_string(), &history);
        }
        {
            let retained = history.borrow();
            assert_eq!(retained.len(), HISTORY_LIMIT);
            assert_eq!(
                retained.first().unwrap().id,
                (HISTORY_LIMIT + 1).to_string()
            );
            assert_eq!(retained.last().unwrap().id, "2");
        }

        batch["movies"][0]["movie"]["id"] = "2".into();
        batch["movies"][0]["movie"]["title"] = "Updated title".into();
        handle_text(&batch.to_string(), &history);
        let retained = history.borrow();
        assert_eq!(retained.len(), HISTORY_LIMIT);
        assert_eq!(retained[0].id, "2");
        assert_eq!(retained[0].title, "Updated title");
        assert_eq!(retained.iter().filter(|live| live.id == "2").count(), 1);
        assert_eq!(retained.last().unwrap().id, "3");
    }

    #[test]
    fn only_accepts_images_from_https_twitcasting_subdomains() {
        let image = "https://imagegw02.twitcasting.tv/demo/avatar.png";
        assert_eq!(image_url(image.into()).as_deref(), Some(image));
        for invalid in [
            "http://imagegw02.twitcasting.tv/demo/avatar.png",
            "https://twitcasting.tv.example.com/demo/avatar.png",
            "https://example.com@imagegw02.twitcasting.tv/demo/avatar.png",
            "https://evil.example\\imagegw02.twitcasting.tv/demo/avatar.png",
        ] {
            assert!(image_url(invalid.into()).is_none(), "{invalid}");
        }
    }
}
