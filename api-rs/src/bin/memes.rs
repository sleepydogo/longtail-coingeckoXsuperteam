//! Liquidity sampler for new Solana memecoin pools. Every `MEMES_INTERVAL_SEC` (default 300) it discovers the
//! pools created in the last 24 h (megafilter), re-reads the tracked pools younger than 48 h (`/pools/multi`)
//! and stores one sample per pool in `data/memes.sqlite`. Samples older than 7 days are purged.
use std::{collections::HashSet, time::Duration};

use longtail_api::{
    cg::Cg,
    env,
    memes::{self, PoolRow},
};
use tokio::signal::unix::{signal, SignalKind};

const DEFAULT_INTERVAL_SEC: u64 = 300;
/// Shorter than the interval so every cycle reads fresh data.
const FETCH_TTL: Duration = Duration::from_secs(30);

async fn cycle(cg: &Cg) -> Result<String, String> {
    let now_ms = cg.now_ms();
    let path = memes::db_path();
    let discovered = memes::load_new(cg, 24, FETCH_TTL).await.map_err(|e| e.message)?;
    let seen: HashSet<String> = discovered.iter().map(|r| r.pool.clone()).collect();
    let tracked = {
        let db = memes::open_writer(&path).map_err(|e| e.to_string())?;
        memes::tracked_pools(&db, now_ms).map_err(|e| e.to_string())?
    };
    let missing: Vec<String> = tracked.into_iter().filter(|p| !seen.contains(p)).collect();
    let refreshed = memes::load_multi(cg, &missing, FETCH_TTL).await;
    let rows: Vec<PoolRow> = discovered.into_iter().chain(refreshed).collect();
    let mut db = memes::open_writer(&path).map_err(|e| e.to_string())?;
    let stored = memes::store(&mut db, &rows, now_ms).map_err(|e| e.to_string())?;
    let purged = memes::purge(&db, now_ms).map_err(|e| e.to_string())?;
    Ok(format!("stored={stored} discovered={} refreshed={} purged={purged}", seen.len(), missing.len()))
}

#[tokio::main]
async fn main() {
    let interval = env::var("MEMES_INTERVAL_SEC").and_then(|v| v.parse::<u64>().ok()).filter(|s| *s >= 60).unwrap_or(DEFAULT_INTERVAL_SEC);
    println!("memes sampler every {interval}s -> {}", memes::db_path().display());
    let mut term = signal(SignalKind::terminate()).expect("sigterm handler");
    loop {
        // A fresh client per cycle: the client cache never evicts, and the multi batches change every cycle.
        let cg = Cg::live();
        match cycle(&cg).await {
            Ok(line) => println!("{line}"),
            Err(message) => eprintln!("memes cycle failed: {message}"),
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(interval)) => {},
            _ = tokio::signal::ctrl_c() => break,
            _ = term.recv() => break,
        }
    }
}
