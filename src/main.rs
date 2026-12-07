mod twitcasting;

use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{
        Html, IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
    routing::get,
};
use futures_util::{Stream, StreamExt};
use tokio::{net::TcpListener, sync::watch};
use tokio_stream::wrappers::WatchStream;
use twitcasting::Live;

type History = watch::Receiver<Vec<Live>>;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    // Tungstenite can log the serialized HTTP handshake at TRACE, including headers.
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .init();
    let auth = twitcasting::authorization().map_err(|reason| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Invalid or missing TwitCasting credentials ({reason})"),
        )
    })?;

    let address = std::env::var("LIVE_NOW_BIND").unwrap_or_else(|_| "127.0.0.1:3000".into());
    let listener = TcpListener::bind(&address).await?;
    let (sender, latest) = watch::channel(Vec::new());
    tokio::spawn(twitcasting::receive_lives(auth, sender));
    tracing::info!(address = %listener.local_addr()?, "HTTP server listening");
    axum::serve(listener, app(latest)).await
}

fn app(latest: History) -> Router {
    Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../static/index.html")) }),
        )
        .route(
            "/vendor/beercss-5.0.3.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    concat!(
                        "/*! Beer CSS 5.0.3\n",
                        include_str!("../static/vendor/beercss/LICENSE"),
                        "*/\n",
                        include_str!("../static/vendor/beercss/beer.scoped.min.css"),
                    ),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../static/style.css"),
                )
            }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../static/app.js"),
                )
            }),
        )
        .route(
            "/robots.txt",
            get(|| async { include_str!("../static/robots.txt") }),
        )
        .route(
            "/sitemap.xml",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
                    include_str!("../static/sitemap.xml"),
                )
            }),
        )
        .route("/api/latest", get(api_latest))
        .route("/api/events", get(api_events))
        .route("/healthz", get(|| async { StatusCode::OK }))
        .with_state(latest)
}

async fn api_latest(State(latest): State<History>) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(latest.borrow().first().cloned()),
    )
}

async fn api_events(
    State(latest): State<History>,
) -> Sse<impl Stream<Item = Result<Event, axum::Error>>> {
    let events = WatchStream::new(latest).flat_map(|history| {
        futures_util::stream::iter([
            Event::default().event("latest").json_data(history.first()),
            Event::default().event("history").json_data(&history),
        ])
    });
    Sse::new(events).keep_alive(KeepAlive::default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sse_sends_initial_state_and_updates() {
        let (sender, latest) = watch::channel(Vec::new());
        let response = api_events(State(latest.clone())).await.into_response();
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/event-stream"
        );
        let mut body = response.into_body().into_data_stream();
        let frame = body.next().await.unwrap().unwrap();
        assert_eq!(frame.as_ref(), b"event: latest\ndata: null\n\n");

        let frame = body.next().await.unwrap().unwrap();
        assert_eq!(frame.as_ref(), b"event: history\ndata: []\n\n");

        let input = include_str!("../tests/fixtures/live_events.anonymized.jsonl");
        for batch in input.lines().skip(1).take(2) {
            twitcasting::handle_text(batch, &sender);
        }
        let frame = body.next().await.unwrap().unwrap();
        let text = std::str::from_utf8(&frame).unwrap();
        let json = text
            .strip_prefix("event: latest\ndata: ")
            .unwrap()
            .trim_end();
        let live: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(live["id"], "900000005");
        assert_eq!(live["created"], 1700000005_u64);
        assert_eq!(live["subtitle"], "サンプルの概要");
        assert_eq!(live["last_owner_comment"], "サンプルの配信者コメント");
        assert_eq!(live["current_view_count"], 12);
        assert_eq!(live["comment_count"], 0);
        assert_eq!(live["tags"][0], "サンプル");
        let history_frame = body.next().await.unwrap().unwrap();
        let history: serde_json::Value = serde_json::from_str(
            std::str::from_utf8(&history_frame)
                .unwrap()
                .strip_prefix("event: history\ndata: ")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(history[0]["id"], "900000005");
        assert_eq!(history[4]["id"], "900000001");
        drop(body);

        let response = api_events(State(latest)).await.into_response();
        let mut reconnected = response.into_body().into_data_stream();
        assert_eq!(frame, reconnected.next().await.unwrap().unwrap());
        assert_eq!(history_frame, reconnected.next().await.unwrap().unwrap());
    }
}
