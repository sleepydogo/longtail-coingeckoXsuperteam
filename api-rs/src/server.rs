//! HTTP surface: `/health`, `/desk`, `/snapshots`, `/status`, `/backfill`, `/oracle`, and the MacroStrategy
//! routes `/catalog`, `/news`, `/community`, `/tape`, `/weekend` ported from the former Node API, and the
//! memecoin routes `/memes/new`, `/memes/ohlcv`, `/memes/rotation`.
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{Path as UrlPath, Query, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures::future::{BoxFuture, FutureExt, Shared};
use serde_json::{json, Value};

use crate::{
    anchors,
    bulletin,
    cg::{Cg, CgError},
    desk::{build_desk, Desk},
    screener::{self, ScreenerResponse, Universe},
    snapshots::{data_dir, iso, list_snapshots},
    status,
};

type DeskResult = Result<Arc<Desk>, Arc<CgError>>;

struct Pending {
    id: u64,
    fut: Shared<BoxFuture<'static, DeskResult>>,
    expires: Option<Instant>,
}

/// `/weekend` is served stale-while-revalidate: fresh for `WEEKEND_FRESH`, then the last good body is served
/// while one background refresh runs, up to `WEEKEND_STALE`; past that the request waits for a rebuild.
const WEEKEND_FRESH: Duration = Duration::from_secs(60);
const WEEKEND_STALE: Duration = Duration::from_secs(30 * 60);
/// Bounded: `ids` comes from the client, so at most this many id sets are kept (oldest evicted).
const WEEKEND_KEYS: usize = 32;
/// `/screener` is cached 120 s (fresh) and served stale-while-revalidate up to 15 min.
const SCREENER_FRESH: Duration = Duration::from_secs(120);
const SCREENER_STALE: Duration = Duration::from_secs(15 * 60);

pub struct AppState {
    cg: Arc<Cg>,
    pending: Mutex<Option<Pending>>,
    next_id: AtomicU64,
    weekend_cache: Mutex<HashMap<String, (Instant, Value)>>,
    weekend_refreshing: Mutex<HashSet<String>>,
    screener_cache: Mutex<HashMap<&'static str, (Instant, ScreenerResponse)>>,
    screener_refreshing: Mutex<HashSet<&'static str>>,
    screener_build_lock: tokio::sync::Mutex<()>,
}

impl AppState {
    pub fn new(cg: Arc<Cg>) -> Self {
        Self {
            cg,
            pending: Mutex::new(None),
            next_id: AtomicU64::new(1),
            weekend_cache: Mutex::new(HashMap::new()),
            weekend_refreshing: Mutex::new(HashSet::new()),
            screener_cache: Mutex::new(HashMap::new()),
            screener_refreshing: Mutex::new(HashSet::new()),
            screener_build_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// One desk build at a time; a successful desk is reused for 60 s, a failure is not kept.
    pub async fn load_desk(&self) -> DeskResult {
        let (id, fut) = {
            let mut guard = self.pending.lock().unwrap();
            let fresh = guard.as_ref().is_some_and(|p| p.expires.is_none_or(|e| Instant::now() < e));
            if fresh {
                let p = guard.as_ref().unwrap();
                (p.id, p.fut.clone())
            } else {
                let id = self.next_id.fetch_add(1, Ordering::Relaxed);
                let cg = self.cg.clone();
                let fut: Shared<BoxFuture<'static, DeskResult>> =
                    async move { build_desk(&cg).await.map(Arc::new).map_err(Arc::new) }.boxed().shared();
                *guard = Some(Pending { id, fut: fut.clone(), expires: None });
                (id, fut)
            }
        };
        let result = fut.await;
        let mut guard = self.pending.lock().unwrap();
        if guard.as_ref().is_some_and(|p| p.id == id) {
            if result.is_ok() {
                if let Some(p) = guard.as_mut() {
                    p.expires.get_or_insert_with(|| Instant::now() + Duration::from_secs(60));
                }
            } else {
                *guard = None;
            }
        }
        result
    }
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

async fn snapshots() -> Json<serde_json::Value> {
    Json(json!({ "snapshots": list_snapshots() }))
}

async fn desk(State(state): State<Arc<AppState>>) -> Response {
    match state.load_desk().await {
        Ok(desk) => Json(&*desk).into_response(),
        Err(error) => {
            let status = if error.missing_key { 503 } else { error.status.unwrap_or(502) };
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
        }
    }
}

async fn treasury(State(state): State<Arc<AppState>>, UrlPath(id): UrlPath<String>) -> Response {
    match crate::desk::build_timeline(&state.cg, &id).await {
        Some(value) => Json(value).into_response(),
        None => not_found().await,
    }
}

async fn mints(State(state): State<Arc<AppState>>) -> Response {
    match crate::desk::build_mints(&state.cg).await {
        Ok(list) => Json(json!({ "network": "solana", "mints": list })).into_response(),
        Err(error) => {
            let status = if error.missing_key { 503 } else { error.status.unwrap_or(502) };
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
        }
    }
}

/// Anchors with the server-side recomputation of each hash. The browser repeats the same check.
async fn anchors_list() -> Json<serde_json::Value> {
    let list: Vec<_> = anchors::load()
        .into_iter()
        .map(|a| {
            let verification = anchors::verify(&a);
            let mut v = serde_json::to_value(&a).unwrap_or_default();
            v["verification"] = serde_json::to_value(verification).unwrap_or_default();
            v
        })
        .collect();
    Json(json!({ "cluster": "devnet", "anchors": list }))
}

/// Latest bulletin per kind, built from recorded snapshots. `null` until the data exists.
async fn bulletins(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let now = state.cg.now_ms();
    let out = tokio::task::spawn_blocking(move || {
        let mut map = serde_json::Map::new();
        for kind in ["open", "close", "weekend", "live"] {
            let value = bulletin::select(kind, now).map_or(serde_json::Value::Null, |(cur, prev)| bulletin::generate(kind, &cur, prev.as_ref()));
            map.insert(kind.to_string(), value);
        }
        serde_json::Value::Object(map)
    })
    .await
    .unwrap_or_default();
    Json(json!({ "generatedAt": iso(state.cg.now_ts()), "bulletins": out }))
}

/// Raw snapshot file, so anyone can recompute its sha256. Names are validated: no path tricks.
async fn snapshot_file(UrlPath((day, name)): UrlPath<(String, String)>) -> Response {
    let ok_day = day == "sample" || (day.len() == 10 && day.bytes().all(|b| b.is_ascii_digit() || b == b'-'));
    let ok_name = name.ends_with(".json") && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'));
    if !ok_day || !ok_name {
        return not_found().await;
    }
    match std::fs::read(data_dir().join(&day).join(&name)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => not_found().await,
    }
}

/// The recorder's `data/status.json` (documented fields only). 404 until the recorder has written it.
async fn recorder_status() -> Response {
    match tokio::task::spawn_blocking(|| status::read_public(&data_dir())).await {
        Ok(Some(value)) => Json(value).into_response(),
        _ => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no hay estado del recorder." }))).into_response(),
    }
}

/// Generated weekend backfill (`data/backfill/weekends.json`, written by the `backfill` tool), served as is.
async fn backfill() -> Response {
    match std::fs::read(data_dir().join("backfill").join("weekends.json")) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no se generó el backfill. Correr: docker compose run --rm backfill" }))).into_response(),
    }
}

/// The Weekend Oracle state (`data/oracle.json`, written atomically by the `oracle` service), served as is.
async fn oracle_state() -> Response {
    match std::fs::read(data_dir().join(crate::oracle::FILE_NAME)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no hay estado del oráculo." }))).into_response(),
    }
}


// ---------- MacroStrategy routes, ported from the former Node API (`api/src/index.ts`) ----------

type Params = std::collections::HashMap<String, String>;

fn param<'a>(params: &'a Params, key: &str) -> &'a str {
    params.get(key).map_or("", String::as_str)
}

fn api_error(error: crate::sessiondesk::ApiError) -> Response {
    (StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
}

async fn catalog(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    if let Some(raw_q) = params.get("q") {
        return match crate::catalog::search_catalog(&state.cg, raw_q).await {
            Ok(body) => Json(body).into_response(),
            Err(error) => api_error(error),
        };
    }
    match crate::catalog::load_catalog(&state.cg).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn insights_route(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let coin = params.get("coin").map(String::as_str);
    match crate::insights::load_insights(&state.cg, coin).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn load_screener_cached(state: &Arc<AppState>, universe: Universe) -> Result<ScreenerResponse, crate::sessiondesk::ApiError> {
    let key = universe.as_str();
    if !state.cg.is_replay() {
        let cached = {
            let cache = state.screener_cache.lock().unwrap();
            if universe != Universe::All
                && let Some((at, all)) = cache.get("all")
                && at.elapsed() < SCREENER_FRESH
            {
                return Ok(screener::filter_response(all, universe));
            }
            cache.get(key).map(|(at, body)| (at.elapsed(), body.clone()))
        };
        if let Some((age, body)) = cached {
            if age < SCREENER_FRESH {
                return Ok(body);
            }
            if age < SCREENER_STALE {
                if state.screener_refreshing.lock().unwrap().insert(key) {
                    let st = state.clone();
                    tokio::spawn(async move {
                        if let Ok(fresh) = screener::build_screener(&st.cg, universe).await {
                            st.screener_cache.lock().unwrap().insert(key, (Instant::now(), fresh));
                        }
                        st.screener_refreshing.lock().unwrap().remove(key);
                    });
                }
                return Ok(body);
            }
        }
    }

    let _guard = state.screener_build_lock.lock().await;
    if !state.cg.is_replay()
        && let Some((at, body)) = state.screener_cache.lock().unwrap().get(key)
        && at.elapsed() < SCREENER_FRESH
    {
        return Ok(body.clone());
    }
    let built = screener::build_screener(&state.cg, universe).await?;
    if !state.cg.is_replay() {
        state.screener_cache.lock().unwrap().insert(key, (Instant::now(), built.clone()));
    }
    Ok(built)
}

async fn screener_route(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let Some(universe) = Universe::parse(param(&params, "universe")) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Universe must be all, rwa, solana, or majors." }))).into_response();
    };
    match load_screener_cached(&state, universe).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn feed_json(State(state): State<Arc<AppState>>) -> Response {
    let now_ms = state.cg.now_ms();
    let screener = load_screener_cached(&state, Universe::All).await.ok();
    let body = tokio::task::spawn_blocking(move || screener::build_feed(now_ms, screener.as_ref()))
        .await
        .unwrap_or_else(|_| json!({ "version": "1", "setups": [], "bulletins": {} }));
    Json(body).into_response()
}

async fn news(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    Json(crate::news::load_news(&state.cg, param(&params, "coin")).await).into_response()
}

async fn community(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let crypto = param(&params, "kind") == "crypto";
    Json(crate::community::load_community(&state.cg, param(&params, "symbol"), crypto).await).into_response()
}

/// `/memes/new?hours=1|4|12|24`: Solana pools created in that window with real reserve, by 24 h volume.
async fn memes_new(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let Some(hours) = crate::memes::valid_hours(param(&params, "hours")) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "hours is 1, 4, 12, or 24." }))).into_response();
    };
    match crate::memes::load_new(&state.cg, hours, Duration::from_secs(60)).await {
        Ok(rows) => Json(json!({ "hours": hours, "capturedAt": iso(state.cg.now_ts()), "minReserveUsd": crate::memes::MIN_RESERVE_USD, "rows": rows })).into_response(),
        Err(error) => api_error(error),
    }
}

/// `/memes/ohlcv?pool=&tf=5m|15m|1h|4h|1d`: pool candles plus the supply that turns them into market-cap candles.
async fn memes_ohlcv(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let bad = |message: &str| (StatusCode::BAD_REQUEST, Json(json!({ "message": message }))).into_response();
    let Some(tf) = crate::memes::Tf::parse(param(&params, "tf")) else {
        return bad("tf is 5m, 15m, 1h, 4h, or 1d.");
    };
    let pool = param(&params, "pool");
    if !crate::tape::is_base58_address(pool) {
        return bad("That is not a Solana pool address.");
    }
    match crate::memes::load_ohlcv(&state.cg, pool, tf).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

/// `/memes/rotation?hours=1|4|12|24`: liquidity changes per column, read only from the local sampler history.
async fn memes_rotation(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let Some(hours) = crate::memes::valid_hours(param(&params, "hours")) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "hours is 1, 4, 12, or 24." }))).into_response();
    };
    let now_ms = state.cg.now_ms();
    let path = crate::memes::db_path();
    match tokio::task::spawn_blocking(move || crate::memes::load_rotation(&path, hours, now_ms)).await {
        Ok(Ok(body)) => Json(body).into_response(),
        Ok(Err(error)) => {
            eprintln!("memes rotation: {error}");
            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "message": "The liquidity history could not be read." }))).into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": "The liquidity history could not be read." }))).into_response(),
    }
}

async fn tape(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let bad = |message: &str| (StatusCode::BAD_REQUEST, Json(json!({ "message": message }))).into_response();
    let Some(tf) = crate::tape::Timeframe::parse(param(&params, "tf")) else {
        return bad("Timeframe is 1d, 1w, or 1M.");
    };
    let coin = param(&params, "coin");
    let pool = param(&params, "pool");
    if !coin.is_empty() && !crate::news::valid_coin_id(coin) {
        return bad("That coin id is not valid.");
    }
    if coin.is_empty() && !crate::tape::is_base58_address(pool) {
        return bad("No Solana pool on this name.");
    }
    match crate::tape::load_tape(&state.cg, pool, coin, tf, param(&params, "label")).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

/// `ids=a,b`: unique, trimmed, valid coin ids, at most 16 (Node `/desk?ids=`).
fn parse_ids(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in raw.split(',').map(str::trim) {
        if crate::news::valid_coin_id(id) && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out.truncate(16);
    out
}

fn store_weekend(state: &AppState, key: &str, body: &Value) {
    let mut cache = state.weekend_cache.lock().unwrap();
    if !cache.contains_key(key)
        && cache.len() >= WEEKEND_KEYS
        && let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone())
    {
        cache.remove(&oldest);
    }
    cache.insert(key.to_string(), (Instant::now(), body.clone()));
}

async fn weekend(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let ids = parse_ids(param(&params, "ids"));
    let key = ids.join(",");
    let cached = state.weekend_cache.lock().unwrap().get(&key).map(|(at, body)| (at.elapsed(), body.clone()));
    if let Some((age, body)) = cached {
        if age < WEEKEND_FRESH {
            return Json(body).into_response();
        }
        if age < WEEKEND_STALE {
            if state.weekend_refreshing.lock().unwrap().insert(key.clone()) {
                let state = state.clone();
                tokio::spawn(async move {
                    if let Ok(fresh) = crate::sessiondesk::weekend(&state.cg, &ids).await {
                        store_weekend(&state, &key, &fresh);
                    }
                    state.weekend_refreshing.lock().unwrap().remove(&key);
                });
            }
            return Json(body).into_response();
        }
    }
    match crate::sessiondesk::weekend(&state.cg, &ids).await {
        Ok(body) => {
            store_weekend(&state, &key, &body);
            Json(body).into_response()
        }
        Err(error) => api_error(error),
    }
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "message": "No existe esa ruta." }))).into_response()
}

async fn cors(response: Response) -> Response {
    let mut response = response;
    response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    response
}

async fn only_get_head(request: Request, next: Next) -> Response {
    match *request.method() {
        Method::GET | Method::HEAD => next.run(request).await,
        _ => {
            let mut response = (StatusCode::METHOD_NOT_ALLOWED, Json(json!({ "message": "Solo GET o HEAD." }))).into_response();
            response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            response
        }
    }
}

pub fn router(cg: Arc<Cg>) -> Router {
    routes(Arc::new(AppState::new(cg)))
}

/// Live server: same routes, and the default `/weekend` desk is built once at boot so the first visitor
/// after a restart does not wait for the cold CoinGecko fan-out.
pub fn live_router(cg: Arc<Cg>) -> Router {
    let state = Arc::new(AppState::new(cg));
    let warm = state.clone();
    tokio::spawn(async move {
        if let Ok(body) = crate::sessiondesk::weekend(&warm.cg, &[]).await {
            store_weekend(&warm, "", &body);
        }
    });
    routes(state)
}

fn routes(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/snapshots", get(snapshots))
        .route("/status", get(recorder_status))
        .route("/backfill", get(backfill))
        .route("/oracle", get(oracle_state))
        .route("/desk", get(desk))
        .route("/mints", get(mints))
        .route("/treasury/{id}", get(treasury))
        .route("/anchors", get(anchors_list))
        .route("/bulletins", get(bulletins))
        .route("/snapshot/{day}/{name}", get(snapshot_file))
        .route("/catalog", get(catalog))
        .route("/insights", get(insights_route))
        .route("/screener", get(screener_route))
        .route("/feed.json", get(feed_json))
        .route("/news", get(news))
        .route("/community", get(community))
        .route("/tape", get(tape))
        .route("/weekend", get(weekend))
        .route("/memes/new", get(memes_new))
        .route("/memes/ohlcv", get(memes_ohlcv))
        .route("/memes/rotation", get(memes_rotation))
        .fallback(not_found)
        .layer(middleware::from_fn(only_get_head))
        .layer(middleware::map_response(cors))
        .with_state(state)
}

pub async fn shutdown_signal<F: Future<Output = ()>>(extra: F) {
    extra.await
}

#[cfg(test)]
mod phase2_http_tests {
    use super::*;
    use crate::session::et_instant;
    use serde_json::json;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn ok(v: Value) -> Result<Arc<Value>, CgError> {
        Ok(Arc::new(v))
    }

    #[tokio::test]
    async fn phase2_routes_enforce_get_only_sanitization_and_screener_contract() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let start_sec = now_ms / 1000 - 25 * 86_400;
        let mut r = HashMap::new();
        r.insert(
            "/search?query=chainlink".into(),
            ok(json!({"coins": [{"id": "chainlink", "symbol": "link", "name": "Chainlink"}]})),
        );
        r.insert(
            "/insights?coin_id=solana&per_page=10".into(),
            ok(json!([{"title": "SOL growth", "description": "desc", "related_coin_ids": ["solana"], "posted_at": "2026-12-03T12:00:00Z"}])),
        );
        r.insert(
            "/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(),
            ok(json!([])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=80&sparkline=false".into(),
            ok(json!([])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&sparkline=false".into(),
            ok(json!([{"id": "bitcoin", "symbol": "btc", "name": "Bitcoin", "current_price": 106.2, "market_cap": 1.8e12, "total_volume": 40e9, "price_change_percentage_24h": 2.0}])),
        );
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        let day = 86_400;
        let mut ohlc = Vec::with_capacity(20);
        let mut vols = Vec::with_capacity(20);
        for i in 0..14 {
            let b = 100.0 + (i as f64) * 0.25;
            ohlc.push(json!([(start_sec + i as i64 * day) * 1000, b, b + 1.1, b - 0.8, b + 0.2]));
            vols.push(json!([(start_sec + i as i64 * day) * 1000, 1_000.0]));
        }
        ohlc.push(json!([(start_sec + 14 * day) * 1000, 103.5, 104.5, 103.0, 104.2]));
        ohlc.push(json!([(start_sec + 15 * day) * 1000, 104.3, 111.0, 104.0, 110.5]));
        ohlc.push(json!([(start_sec + 16 * day) * 1000, 110.5, 116.0, 107.5, 115.0]));
        ohlc.push(json!([(start_sec + 17 * day) * 1000, 115.0, 117.0, 112.0, 113.0]));
        ohlc.push(json!([(start_sec + 18 * day) * 1000, 113.0, 113.5, 108.0, 108.5]));
        ohlc.push(json!([(start_sec + 19 * day) * 1000, 107.5, 108.0, 99.5, 106.2]));
        for i in 14..19 {
            vols.push(json!([(start_sec + i as i64 * day) * 1000, 1_000.0]));
        }
        vols.push(json!([(start_sec + 19 * day) * 1000, 2_800.0]));
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=180".into(), ok(Value::Array(ohlc)));
        r.insert("/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(json!({"total_volumes": vols})));

        let cg = Arc::new(Cg::replay(r, now_ms, ORIGIN));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router(cg)).await.unwrap() });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        assert_eq!(client.get(format!("{base}/catalog?q=../etc")).send().await.unwrap().status(), 400);
        let search_res = client.get(format!("{base}/catalog?q=chainlink")).send().await.unwrap();
        assert_eq!(search_res.status(), 200);
        let search_json: Value = search_res.json().await.unwrap();
        assert_eq!(search_json["cryptos"][0]["id"], "chainlink");

        assert_eq!(client.get(format!("{base}/insights?coin=../bad")).send().await.unwrap().status(), 400);
        let ins_res = client.get(format!("{base}/insights?coin=solana")).send().await.unwrap();
        assert_eq!(ins_res.status(), 200);
        let ins_json: Value = ins_res.json().await.unwrap();
        assert_eq!(ins_json["insights"][0]["title"], "SOL growth");

        assert_eq!(client.get(format!("{base}/screener?universe=invalid")).send().await.unwrap().status(), 400);
        let scr_res = client.get(format!("{base}/screener?universe=all")).send().await.unwrap();
        assert_eq!(scr_res.status(), 200);
        let scr_json: Value = scr_res.json().await.unwrap();
        assert_eq!(scr_json["rows"][0]["id"], "bitcoin");
        assert!(scr_json["rows"][0]["convictionScore"].as_u64().unwrap() >= 70);

        let feed_res = client.get(format!("{base}/feed.json")).send().await.unwrap();
        assert_eq!(feed_res.status(), 200);
        let feed_json: Value = feed_res.json().await.unwrap();
        assert_eq!(feed_json["setups"][0]["id"], "bitcoin");

        for path in ["/screener", "/insights", "/feed.json", "/catalog"] {
            let post = client.post(format!("{base}{path}")).send().await.unwrap();
            assert_eq!(post.status(), 405, "POST {path} must be 405");
        }

        server.abort();
    }
}
