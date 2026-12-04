//! Memecoin launches on Solana: `GET /memes/new`, `/memes/ohlcv` and `/memes/rotation`, plus the local
//! liquidity history the `memes` sampler writes to `data/memes.sqlite` (spec: docs/plans/meme-launches-spec.md).
//! CoinGecko has no reserve history, so the rotation heatmap only shows what the sampler recorded.
use std::{path::PathBuf, time::Duration};

use futures::future::join_all;
use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;

use crate::{
    cg::Cg,
    sessiondesk::{encode_uri_component, ApiError},
    snapshots::data_dir,
    tape::{read_ohlcv_list, Candle},
};

pub const WINDOWS_H: [i64; 4] = [1, 4, 12, 24];
pub const MIN_RESERVE_USD: u32 = 5_000;
pub const MIN_VOLUME_H24_USD: u32 = 1_000;
/// Memecoin launchpads and their graduation pools. New pools elsewhere (raydium-clmm above all) are mostly
/// spoofs that park a fake token's whole supply as "liquidity" with no volume.
pub const LAUNCHPAD_DEXES: &str = "pumpswap,pump-fun,meteora-dbc,raydium-launchlab,meteora-damm-v2";
pub const DISCOVERY_PAGES: u32 = 5;
pub const TRACK_HOURS: i64 = 48;
pub const KEEP_DAYS: i64 = 7;
/// Columns of 5 minutes (one sampler cycle) up to 48 columns: 5 min for 1h and 4h, 15 min for 12h, 30 min for 24h.
pub const ROTATION_MAX_COLUMNS: i64 = 48;
pub const ROTATION_ROWS: usize = 15;
const MULTI_BATCH: usize = 30;
const HOUR_MS: i64 = 3_600_000;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolRow {
    pub pool: String,
    pub name: String,
    pub symbol: String,
    pub token: String,
    pub dex: String,
    pub created_at: String,
    pub created_ms: i64,
    pub price_usd: Option<f64>,
    pub reserve_usd: Option<f64>,
    pub mc_usd: Option<f64>,
    pub fdv_usd: Option<f64>,
    pub volume_m5: Option<f64>,
    pub volume_h1: Option<f64>,
    pub volume_h24: Option<f64>,
    pub buys_m5: Option<i64>,
    pub sells_m5: Option<i64>,
    pub buys_h1: Option<i64>,
    pub sells_h1: Option<i64>,
    pub change_h1: Option<f64>,
    pub change_h24: Option<f64>,
}

fn num(v: Option<&Value>) -> Option<f64> {
    let v = v?;
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).filter(|x: &f64| x.is_finite())
}

fn parse_ms(iso: &str) -> Option<i64> {
    iso.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond())
}

/// Rows from a megafilter or `/pools/multi` body requested with `include=base_token,dex`.
pub fn parse_pools(body: &Value) -> Vec<PoolRow> {
    let included = body.get("included").and_then(Value::as_array).cloned().unwrap_or_default();
    let token = |id: &str| included.iter().find(|i| i.get("id").and_then(Value::as_str) == Some(id)).and_then(|i| i.get("attributes"));
    let Some(data) = body.get("data").and_then(Value::as_array) else { return Vec::new() };
    data.iter()
        .filter_map(|row| {
            let a = row.get("attributes")?;
            let pool = a.get("address")?.as_str()?.to_string();
            let created_at = a.get("pool_created_at").and_then(Value::as_str).unwrap_or_default().to_string();
            let rel = row.get("relationships");
            let rel_id = |key: &str| rel.and_then(|r| r.pointer(&format!("/{key}/data/id"))).and_then(Value::as_str).unwrap_or_default().to_string();
            let base_id = rel_id("base_token");
            let base = token(&base_id);
            let text = |v: Option<&Value>, key: &str| v.and_then(|t| t.get(key)).and_then(Value::as_str).unwrap_or_default().to_string();
            let name = a.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
            let symbol = match text(base, "symbol") {
                s if s.is_empty() => name.split(" / ").next().unwrap_or_default().to_string(),
                s => s,
            };
            let count = |window: &str, side: &str| a.pointer(&format!("/transactions/{window}/{side}")).and_then(Value::as_i64);
            Some(PoolRow {
                created_ms: parse_ms(&created_at).unwrap_or(0),
                created_at,
                name: match text(base, "name") {
                    s if s.is_empty() => name,
                    s => s,
                },
                symbol,
                token: text(base, "address"),
                dex: rel_id("dex"),
                price_usd: num(a.get("base_token_price_usd")),
                reserve_usd: num(a.get("reserve_in_usd")),
                mc_usd: num(a.get("market_cap_usd")),
                fdv_usd: num(a.get("fdv_usd")),
                volume_m5: num(a.pointer("/volume_usd/m5")),
                volume_h1: num(a.pointer("/volume_usd/h1")),
                volume_h24: num(a.pointer("/volume_usd/h24")),
                buys_m5: count("m5", "buys"),
                sells_m5: count("m5", "sells"),
                buys_h1: count("h1", "buys"),
                sells_h1: count("h1", "sells"),
                change_h1: num(a.pointer("/price_change_percentage/h1")),
                change_h24: num(a.pointer("/price_change_percentage/h24")),
                pool,
            })
        })
        .collect()
}

pub fn valid_hours(raw: &str) -> Option<i64> {
    raw.parse::<i64>().ok().filter(|h| WINDOWS_H.contains(h))
}

fn megafilter_path(hours: i64, page: u32) -> String {
    format!(
        "/onchain/pools/megafilter?networks=solana&dexes={LAUNCHPAD_DEXES}&reserve_in_usd_min={MIN_RESERVE_USD}&h24_volume_usd_min={MIN_VOLUME_H24_USD}&pool_created_hour_max={hours}&sort=h24_volume_usd_desc&include=base_token,dex&page={page}"
    )
}

/// Pools created in the last `hours` with at least `MIN_RESERVE_USD` of reserve, by 24 h volume, one per token.
pub async fn load_new(cg: &Cg, hours: i64, ttl: Duration) -> Result<Vec<PoolRow>, ApiError> {
    let paths: Vec<String> = (1..=DISCOVERY_PAGES).map(|p| megafilter_path(hours, p)).collect();
    let pages = join_all(paths.iter().map(|p| cg.get(p, ttl))).await;
    let mut out: Vec<PoolRow> = Vec::new();
    let mut first_error = None;
    for page in pages {
        match page {
            Ok(body) => {
                // Pages come by 24 h volume, so the first pool kept per token is its main one.
                for row in parse_pools(&body) {
                    if !out.iter().any(|r| r.pool == row.pool || (!row.token.is_empty() && r.token == row.token)) {
                        out.push(row);
                    }
                }
            }
            Err(e) => {
                first_error.get_or_insert(e);
            }
        }
    }
    match (out.is_empty(), first_error) {
        (true, Some(e)) => Err(e.into()),
        _ => Ok(out),
    }
}

pub async fn load_multi(cg: &Cg, pools: &[String], ttl: Duration) -> Vec<PoolRow> {
    let mut out = Vec::new();
    for chunk in pools.chunks(MULTI_BATCH) {
        let path = format!("/onchain/networks/solana/pools/multi/{}?include=base_token,dex", encode_uri_component(&chunk.join(",")));
        if let Ok(body) = cg.get(&path, ttl).await {
            out.extend(parse_pools(&body));
        }
    }
    out
}

// --- Candles ---

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tf {
    M5,
    M15,
    H1,
    H4,
    D1,
}

impl Tf {
    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "5m" => Self::M5,
            "15m" => Self::M15,
            "1h" => Self::H1,
            "4h" => Self::H4,
            "1d" => Self::D1,
            _ => return None,
        })
    }

    fn path(self) -> (&'static str, u32) {
        match self {
            Self::M5 => ("minute", 5),
            Self::M15 => ("minute", 15),
            Self::H1 => ("hour", 1),
            Self::H4 => ("hour", 4),
            Self::D1 => ("day", 1),
        }
    }
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Ohlcv {
    pub pool: String,
    pub symbol: String,
    pub name: String,
    pub candles: Vec<Candle>,
    /// Units that turn a price candle into a market-cap candle; null when CoinGecko gives neither MC nor FDV.
    pub supply: Option<f64>,
    /// "mc" when the supply comes from `market_cap_usd`, "fdv" when it comes from `fdv_usd`.
    pub supply_basis: Option<&'static str>,
}

pub fn supply_of(price: Option<f64>, mc: Option<f64>, fdv: Option<f64>) -> (Option<f64>, Option<&'static str>) {
    let Some(price) = price.filter(|p| *p > 0.0) else { return (None, None) };
    match (mc.filter(|v| *v > 0.0), fdv.filter(|v| *v > 0.0)) {
        (Some(mc), _) => (Some(mc / price), Some("mc")),
        (None, Some(fdv)) => (Some(fdv / price), Some("fdv")),
        _ => (None, None),
    }
}

pub async fn load_ohlcv(cg: &Cg, pool: &str, tf: Tf) -> Result<Ohlcv, ApiError> {
    let (unit, aggregate) = tf.path();
    let candles_path = format!("/onchain/networks/solana/pools/{pool}/ohlcv/{unit}?aggregate={aggregate}&limit=500&currency=usd&token=base");
    let info_path = format!("/onchain/networks/solana/pools/{pool}?include=base_token,dex");
    let ttl = Duration::from_secs(60);
    let (candles, info) = futures::join!(cg.get(&candles_path, ttl), cg.get(&info_path, ttl));
    let candles = candles?;
    let mut candles = read_ohlcv_list(&candles).map_err(|message| ApiError { status: 502, message })?;
    candles.sort_by_key(|c| c.t);
    candles.dedup_by_key(|c| c.t);
    let row = info.ok().and_then(|body| {
        let wrapped = serde_json::json!({ "data": [body.get("data")?], "included": body.get("included").cloned().unwrap_or(Value::Null) });
        parse_pools(&wrapped).into_iter().next()
    });
    let (supply, supply_basis) = row.as_ref().map_or((None, None), |r| supply_of(r.price_usd, r.mc_usd, r.fdv_usd));
    Ok(Ohlcv {
        pool: pool.to_string(),
        symbol: row.as_ref().map(|r| r.symbol.clone()).unwrap_or_default(),
        name: row.as_ref().map(|r| r.name.clone()).unwrap_or_default(),
        candles,
        supply,
        supply_basis,
    })
}

// --- Local history ---

pub fn db_path() -> PathBuf {
    data_dir().join("memes.sqlite")
}

pub fn open_writer(path: &PathBuf) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "busy_timeout", 5000)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS pools (
            pool TEXT PRIMARY KEY, name TEXT NOT NULL, symbol TEXT NOT NULL, token TEXT NOT NULL,
            dex TEXT NOT NULL, created_ms INTEGER NOT NULL, first_seen_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS samples (
            pool TEXT NOT NULL, at_ms INTEGER NOT NULL, reserve_usd REAL, mc_usd REAL, fdv_usd REAL, price_usd REAL,
            volume_m5 REAL, volume_h1 REAL, buys_m5 INTEGER, sells_m5 INTEGER,
            PRIMARY KEY (pool, at_ms)
        );
        CREATE INDEX IF NOT EXISTS samples_at ON samples (at_ms);",
    )?;
    Ok(db)
}

pub fn open_reader(path: &PathBuf) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.pragma_update(None, "busy_timeout", 5000)?;
    Ok(db)
}

pub fn store(db: &mut Connection, rows: &[PoolRow], at_ms: i64) -> rusqlite::Result<usize> {
    let tx = db.transaction()?;
    {
        let mut pool = tx.prepare(
            "INSERT INTO pools (pool, name, symbol, token, dex, created_ms, first_seen_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(pool) DO UPDATE SET name = excluded.name, symbol = excluded.symbol",
        )?;
        let mut sample = tx.prepare(
            "INSERT OR REPLACE INTO samples (pool, at_ms, reserve_usd, mc_usd, fdv_usd, price_usd, volume_m5, volume_h1, buys_m5, sells_m5)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )?;
        for r in rows {
            pool.execute(params![r.pool, r.name, r.symbol, r.token, r.dex, r.created_ms, at_ms])?;
            sample.execute(params![r.pool, at_ms, r.reserve_usd, r.mc_usd, r.fdv_usd, r.price_usd, r.volume_m5, r.volume_h1, r.buys_m5, r.sells_m5])?;
        }
    }
    tx.commit()?;
    Ok(rows.len())
}

pub fn tracked_pools(db: &Connection, now_ms: i64) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare("SELECT pool FROM pools WHERE created_ms >= ?1 ORDER BY created_ms DESC")?;
    let rows = stmt.query_map([now_ms - TRACK_HOURS * HOUR_MS], |r| r.get(0))?;
    rows.collect()
}

pub fn purge(db: &Connection, now_ms: i64) -> rusqlite::Result<usize> {
    let cutoff = now_ms - KEEP_DAYS * 24 * HOUR_MS;
    let gone = db.execute("DELETE FROM samples WHERE at_ms < ?1", [cutoff])?;
    db.execute("DELETE FROM pools WHERE pool NOT IN (SELECT DISTINCT pool FROM samples)", [])?;
    Ok(gone)
}

// --- Rotation ---

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct Cell {
    pub reserve: f64,
    /// Percent change against the previous column; null when that column has no sample.
    pub change: Option<f64>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RotationRow {
    /// Token mint: a token with several pools is one row.
    pub pool: String,
    pub symbol: String,
    pub name: String,
    pub cells: Vec<Option<Cell>>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rotation {
    pub hours: i64,
    pub columns: Vec<i64>,
    pub bucket_ms: i64,
    pub rows: Vec<RotationRow>,
    /// Liquidity of every tracked token per column, not only the rows shown; null when the column has no sample.
    pub total: Vec<Option<f64>>,
    pub samples: i64,
    pub since_ms: Option<i64>,
    pub latest_ms: Option<i64>,
}

pub struct Sample {
    pub pool: String,
    pub at_ms: i64,
    pub reserve: f64,
}

/// Last sample per pool per column, change against the previous column, top rows by reserve in the newest column.
pub fn rotation_rows(samples: &[Sample], names: &dyn Fn(&str) -> (String, String), start_ms: i64, bucket_ms: i64, columns: usize) -> Vec<RotationRow> {
    let mut by_pool: std::collections::BTreeMap<&str, Vec<Option<(i64, f64)>>> = std::collections::BTreeMap::new();
    for s in samples {
        if s.at_ms < start_ms {
            continue;
        }
        let col = ((s.at_ms - start_ms) / bucket_ms) as usize;
        if col >= columns {
            continue;
        }
        let slots = by_pool.entry(s.pool.as_str()).or_insert_with(|| vec![None; columns]);
        if slots[col].is_none_or(|(at, _)| s.at_ms >= at) {
            slots[col] = Some((s.at_ms, s.reserve));
        }
    }
    let mut rows: Vec<(f64, RotationRow)> = by_pool
        .into_iter()
        .map(|(pool, slots)| {
            let cells: Vec<Option<Cell>> = slots
                .iter()
                .enumerate()
                .map(|(i, slot)| {
                    let (_, reserve) = (*slot)?;
                    let prev = if i == 0 { None } else { slots[i - 1].map(|(_, r)| r) };
                    let change = prev.filter(|p| *p > 0.0).map(|p| 100.0 * (reserve - p) / p);
                    Some(Cell { reserve, change })
                })
                .collect();
            let latest = cells.iter().rev().flatten().next().map_or(0.0, |c| c.reserve);
            let (symbol, name) = names(pool);
            (latest, RotationRow { pool: pool.to_string(), symbol, name, cells })
        })
        .collect();
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    rows.into_iter().take(ROTATION_ROWS).map(|(_, r)| r).collect()
}

pub fn rotation_columns(hours: i64) -> i64 {
    (hours * 12).min(ROTATION_MAX_COLUMNS)
}

/// Sum per column of each token's last sample in that column.
pub fn column_totals(samples: &[Sample], start_ms: i64, bucket_ms: i64, columns: usize) -> Vec<Option<f64>> {
    let mut last: std::collections::HashMap<(&str, usize), (i64, f64)> = std::collections::HashMap::new();
    for s in samples {
        if s.at_ms < start_ms {
            continue;
        }
        let col = ((s.at_ms - start_ms) / bucket_ms) as usize;
        if col >= columns {
            continue;
        }
        let slot = last.entry((s.pool.as_str(), col)).or_insert((s.at_ms, s.reserve));
        if s.at_ms >= slot.0 {
            *slot = (s.at_ms, s.reserve);
        }
    }
    let mut total = vec![None; columns];
    for ((_, col), (_, reserve)) in last {
        *total[col].get_or_insert(0.0) += reserve;
    }
    total
}

pub fn load_rotation(path: &PathBuf, hours: i64, now_ms: i64) -> rusqlite::Result<Rotation> {
    let count = rotation_columns(hours);
    let bucket_ms = hours * HOUR_MS / count;
    let end = now_ms - now_ms.rem_euclid(bucket_ms) + bucket_ms;
    let start_ms = end - count * bucket_ms;
    let columns: Vec<i64> = (0..count).map(|i| start_ms + i * bucket_ms).collect();
    let empty = Rotation { hours, columns: columns.clone(), bucket_ms, rows: Vec::new(), total: vec![None; count as usize], samples: 0, since_ms: None, latest_ms: None };
    if !path.exists() {
        return Ok(empty);
    }
    let db = open_reader(path)?;
    let (samples, since_ms, latest_ms): (i64, Option<i64>, Option<i64>) =
        db.query_row("SELECT COUNT(*), MIN(at_ms), MAX(at_ms) FROM samples", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    // One row per token: the reserves of all its pools in the same sampler cycle are added up.
    let mut stmt = db.prepare(
        "SELECT p.token, s.at_ms, SUM(s.reserve_usd) FROM samples s JOIN pools p USING (pool)
         WHERE s.at_ms >= ?1 AND s.reserve_usd IS NOT NULL GROUP BY p.token, s.at_ms",
    )?;
    let rows: Vec<Sample> = stmt
        .query_map([start_ms], |r| Ok(Sample { pool: r.get(0)?, at_ms: r.get(1)?, reserve: r.get(2)? }))?
        .collect::<rusqlite::Result<_>>()?;
    let mut names_stmt = db.prepare("SELECT token, symbol, name FROM pools GROUP BY token")?;
    let names: std::collections::HashMap<String, (String, String)> = names_stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?))))?
        .collect::<rusqlite::Result<_>>()?;
    let lookup = |pool: &str| names.get(pool).cloned().unwrap_or_default();
    Ok(Rotation {
        rows: rotation_rows(&rows, &lookup, start_ms, bucket_ms, count as usize),
        total: column_totals(&rows, start_ms, bucket_ms, count as usize),
        samples,
        since_ms,
        latest_ms,
        ..empty
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body() -> Value {
        json!({
            "data": [{
                "attributes": {
                    "address": "Pool1111111111111111111111111111111111111111",
                    "name": "QCAT / SOL",
                    "pool_created_at": "2026-12-04T19:48:16Z",
                    "reserve_in_usd": "16292.9376",
                    "fdv_usd": "12050.5",
                    "market_cap_usd": null,
                    "base_token_price_usd": "0.0000120505",
                    "volume_usd": { "m5": "10", "h1": "200.5", "h24": "300" },
                    "transactions": { "m5": { "buys": 3, "sells": 1 }, "h1": { "buys": 30, "sells": 12 } },
                    "price_change_percentage": { "h1": "45.59", "h24": "-2" }
                },
                "relationships": {
                    "base_token": { "data": { "id": "solana_Tok", "type": "token" } },
                    "dex": { "data": { "id": "pumpswap", "type": "dex" } }
                }
            }],
            "included": [{ "id": "solana_Tok", "type": "token", "attributes": { "address": "Tok", "name": "Quantum Cat", "symbol": "QCAT" } }]
        })
    }

    #[test]
    fn a_megafilter_row_parses_strings_to_numbers_and_joins_the_token() {
        let rows = parse_pools(&body());
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!((r.symbol.as_str(), r.name.as_str(), r.token.as_str(), r.dex.as_str()), ("QCAT", "Quantum Cat", "Tok", "pumpswap"));
        assert_eq!(r.reserve_usd, Some(16292.9376));
        assert_eq!(r.mc_usd, None);
        assert_eq!((r.buys_h1, r.sells_h1, r.volume_h1), (Some(30), Some(12), Some(200.5)));
        assert_eq!(r.change_h24, Some(-2.0));
        assert!(r.created_ms > 0);
    }

    #[test]
    fn discovery_asks_only_for_launchpad_pools_with_volume() {
        let path = megafilter_path(4, 2);
        assert!(path.contains("dexes=pumpswap,pump-fun,"));
        assert!(path.contains("h24_volume_usd_min=1000"));
        assert!(path.contains("pool_created_hour_max=4"));
        assert!(path.ends_with("page=2"));
    }

    #[test]
    fn supply_prefers_market_cap_then_fdv() {
        assert_eq!(supply_of(Some(2.0), Some(10.0), Some(20.0)), (Some(5.0), Some("mc")));
        assert_eq!(supply_of(Some(2.0), None, Some(20.0)), (Some(10.0), Some("fdv")));
        assert_eq!(supply_of(Some(0.0), Some(10.0), None), (None, None));
        assert_eq!(supply_of(Some(2.0), None, None), (None, None));
    }

    #[test]
    fn only_the_four_windows_and_five_timeframes_are_accepted() {
        assert_eq!(valid_hours("4"), Some(4));
        assert_eq!(valid_hours("2"), None);
        assert_eq!(valid_hours("24;DROP"), None);
        assert!(Tf::parse("15m").is_some());
        assert!(Tf::parse("1m").is_none());
    }

    fn s(pool: &str, at_ms: i64, reserve: f64) -> Sample {
        Sample { pool: pool.into(), at_ms, reserve }
    }

    #[test]
    fn rotation_keeps_the_last_sample_per_column_and_leaves_gaps_empty() {
        let names = |p: &str| (p.to_uppercase(), p.to_string());
        // Columns of 10 ms from 0: [0,10) [10,20) [20,30).
        let rows = rotation_rows(&[s("a", 1, 100.0), s("a", 9, 200.0), s("a", 25, 300.0), s("b", 12, 50.0), s("b", -5, 999.0)], &names, 0, 10, 3);
        let a = rows.iter().find(|r| r.pool == "a").unwrap();
        assert_eq!(a.cells[0], Some(Cell { reserve: 200.0, change: None }));
        assert_eq!(a.cells[1], None);
        assert_eq!(a.cells[2], Some(Cell { reserve: 300.0, change: None }));
        let b = rows.iter().find(|r| r.pool == "b").unwrap();
        assert_eq!(b.cells, vec![None, Some(Cell { reserve: 50.0, change: None }), None]);
        assert_eq!(b.symbol, "B");
    }

    #[test]
    fn rotation_change_is_against_the_previous_column_and_rows_rank_by_latest_reserve() {
        let names = |_: &str| (String::new(), String::new());
        let rows = rotation_rows(&[s("small", 1, 100.0), s("small", 11, 150.0), s("big", 1, 1000.0), s("big", 11, 500.0)], &names, 0, 10, 2);
        assert_eq!(rows[0].pool, "big");
        assert_eq!(rows[0].cells[1].unwrap().change, Some(-50.0));
        assert_eq!(rows[1].cells[1].unwrap().change, Some(50.0));
    }

    #[test]
    fn column_totals_add_every_token_and_keep_its_last_sample_per_column() {
        let total = column_totals(&[s("a", 1, 100.0), s("a", 9, 200.0), s("b", 5, 50.0), s("c", 25, 10.0)], 0, 10, 3);
        assert_eq!(total, vec![Some(250.0), None, Some(10.0)]);
    }

    #[test]
    fn rotation_resolution_is_one_sampler_cycle_up_to_48_columns() {
        assert_eq!([1, 4, 12, 24].map(rotation_columns), [12, 48, 48, 48]);
        assert_eq!([1, 4, 12, 24].map(|h| h * HOUR_MS / rotation_columns(h) / 60_000), [5, 5, 15, 30]);
    }

    #[test]
    fn the_store_round_trips_and_purges_old_samples() {
        let dir = std::env::temp_dir().join(format!("memes-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("memes.sqlite");
        let _ = std::fs::remove_file(&path);
        let mut db = open_writer(&path).unwrap();
        let mut row = parse_pools(&body()).remove(0);
        let now = row.created_ms + HOUR_MS;
        store(&mut db, std::slice::from_ref(&row), now - 2 * KEEP_DAYS * 24 * HOUR_MS).unwrap();
        row.reserve_usd = Some(20_000.0);
        store(&mut db, &[row.clone()], now).unwrap();
        assert_eq!(tracked_pools(&db, now).unwrap(), vec![row.pool.clone()]);
        assert_eq!(purge(&db, now).unwrap(), 1);
        drop(db);
        let rotation = load_rotation(&path, 1, now).unwrap();
        assert_eq!(rotation.samples, 1);
        assert_eq!(rotation.rows.len(), 1);
        assert_eq!(rotation.rows[0].symbol, "QCAT");
        assert_eq!(rotation.total.iter().flatten().copied().collect::<Vec<_>>(), vec![20_000.0]);
        assert_eq!(rotation.rows[0].cells.iter().flatten().next().unwrap().reserve, 20_000.0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
