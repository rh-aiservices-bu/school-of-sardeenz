// bench_forwarding_overhead: reproducible measurement of the proxy's added
// forwarding latency for an active model (issue #186; Phase 1 acceptance
// criterion "< 1 ms overhead, p99, excluding network transit").
//
// On loopback, with one reqwest client and no concurrency, this compares
// client -> MockRunner directly with client -> proxy -> MockRunner for both
// protocol families. p50/p99 are taken over the same number of requests per
// arm; their difference is the proxy's added wall-clock latency.
//
// Scope of that number: client -> proxy -> runner is one socket round trip
// more than client -> runner, so the delta includes one extra loopback hop.
// It is therefore an upper bound on the proxy's own processing cost, and it
// still contains the loopback "network transit" the criterion excludes.
//
// This is a benchmark, not a test: `#[ignore]`d, release-only, no assertion
// (a timing assertion would be flaky on a shared CPU). Run it through
// `scripts/bench-proxy-overhead.sh`, which takes the CPU lock and records
// lscpu/date/sha, or directly:
//
//   cd proxy && cargo test --release --test integration bench_proxy_forwarding_overhead \
//       -- --ignored --nocapture
//
// The host is shared, so read the median of the per-round deltas, not one round.

use std::time::{Duration, Instant};

use reqwest::{Client, StatusCode};

use crate::common::{insert_active_model, insert_active_oip_model, MockRunner, TestProxy};

const OPENAI_MODEL: &str = "meta-llama/Llama-3.1-8B-Instruct";
const OIP_MODEL: &str = "iris-sklearn";

/// Requests whose latency is recorded, per arm per round.
const REQUESTS_PER_ARM: usize = 2_000;
/// Requests discarded before recording, per arm per round.
const WARMUP_PER_ARM: usize = 200;
/// Rounds; the reported delta is the median across them, with the range.
const ROUNDS: usize = 5;
/// The Phase 1 bar, in microseconds.
const TARGET_P99_US: f64 = 1_000.0;

/// One protocol family's pair of arms.
struct Case {
    name: &'static str,
    direct_url: String,
    proxy_url: String,
    body: serde_json::Value,
}

#[derive(Clone, Copy)]
struct ArmResult {
    p50_us: f64,
    p99_us: f64,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "benchmark: run in release with --ignored --nocapture"]
async fn bench_proxy_forwarding_overhead() {
    let openai_runner = MockRunner::spawn(OPENAI_MODEL).await;
    let oip_runner = MockRunner::spawn(OIP_MODEL).await;
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    insert_active_model(&proxy.routing_cache, OPENAI_MODEL, openai_runner.addr).await;
    insert_active_oip_model(&proxy.routing_cache, OIP_MODEL, oip_runner.addr).await;

    let client = Client::builder()
        .tcp_nodelay(true)
        .pool_max_idle_per_host(8)
        .build()
        .expect("failed to build benchmark client");

    let cases = [
        Case {
            name: "openai",
            direct_url: format!("http://{}/v1/chat/completions", openai_runner.addr),
            proxy_url: format!("{}/openai/v1/chat/completions", proxy.proxy_url()),
            body: serde_json::json!({
                "model": OPENAI_MODEL,
                "messages": [{"role": "user", "content": "benchmark"}],
                "max_tokens": 8,
            }),
        },
        Case {
            name: "oip",
            direct_url: format!("http://{}/v2/models/{OIP_MODEL}/infer", oip_runner.addr),
            proxy_url: format!("{}/oip/v2/models/{OIP_MODEL}/infer", proxy.proxy_url()),
            body: serde_json::json!({"inputs": []}),
        },
    ];

    println!(
        "# proxy forwarding overhead benchmark: {REQUESTS_PER_ARM} req/arm/round, \
         {WARMUP_PER_ARM} warmup, {ROUNDS} rounds, concurrency 1, release build"
    );

    // Per case: per-round (direct, proxy) results, in round order.
    let mut results: Vec<Vec<(ArmResult, ArmResult)>> =
        (0..cases.len()).map(|_| Vec::with_capacity(ROUNDS)).collect();

    for round in 1..=ROUNDS {
        // Alternate arm order per round so CPU drift affects both arms equally.
        let direct_first = round % 2 == 1;
        for (i, case) in cases.iter().enumerate() {
            let (direct, proxied) = run_round(&client, case, direct_first).await;
            let added_p50 = proxied.p50_us - direct.p50_us;
            let added_p99 = proxied.p99_us - direct.p99_us;
            println!(
                "round {round}/{ROUNDS} {:<6} direct p50={:7.1}us p99={:7.1}us | \
                 proxy p50={:7.1}us p99={:7.1}us | added p50={added_p50:+7.1}us p99={added_p99:+7.1}us",
                case.name, direct.p50_us, direct.p99_us, proxied.p50_us, proxied.p99_us,
            );
            results[i].push((direct, proxied));
        }
    }

    let mut worst_p99 = f64::MIN;
    for (i, case) in cases.iter().enumerate() {
        let direct_p50: Vec<f64> = results[i].iter().map(|r| r.0.p50_us).collect();
        let direct_p99: Vec<f64> = results[i].iter().map(|r| r.0.p99_us).collect();
        let proxy_p50: Vec<f64> = results[i].iter().map(|r| r.1.p50_us).collect();
        let proxy_p99: Vec<f64> = results[i].iter().map(|r| r.1.p99_us).collect();
        let added_p50: Vec<f64> = results[i].iter().map(|r| r.1.p50_us - r.0.p50_us).collect();
        let added_p99: Vec<f64> = results[i].iter().map(|r| r.1.p99_us - r.0.p99_us).collect();

        println!(
            "summary {:<6} direct p50={} p99={} | proxy p50={} p99={} | added p50={} p99={}",
            case.name,
            fmt_range(&direct_p50),
            fmt_range(&direct_p99),
            fmt_range(&proxy_p50),
            fmt_range(&proxy_p99),
            fmt_range(&added_p50),
            fmt_range(&added_p99),
        );
        let (median_p99, _, max_p99) = median_range(&added_p99);
        worst_p99 = worst_p99.max(median_p99.max(max_p99));
        println!(
            "verdict {:<6} p99 added overhead median={median_p99:.1}us target={TARGET_P99_US:.0}us {}",
            case.name,
            if median_p99 < TARGET_P99_US { "PASS" } else { "FAIL" },
        );
    }
    println!(
        "verdict overall worst p99 added overhead over {ROUNDS} rounds={worst_p99:.1}us \
         target={TARGET_P99_US:.0}us {}",
        if worst_p99 < TARGET_P99_US { "PASS" } else { "FAIL" },
    );
}

/// Measure both arms once, warmups included. The arm measured second reuses a
/// connection pool that is already warm either way (each arm has its own pool
/// per host), so order only matters for CPU drift.
async fn run_round(client: &Client, case: &Case, direct_first: bool) -> (ArmResult, ArmResult) {
    let direct = async {
        let mut samples = measure(client, &case.direct_url, &case.body).await;
        ArmResult {
            p50_us: percentile_us(&mut samples, 0.50),
            p99_us: percentile_us(&mut samples, 0.99),
        }
    };
    let proxied = async {
        let mut samples = measure(client, &case.proxy_url, &case.body).await;
        ArmResult {
            p50_us: percentile_us(&mut samples, 0.50),
            p99_us: percentile_us(&mut samples, 0.99),
        }
    };

    if direct_first {
        let d = direct.await;
        let p = proxied.await;
        (d, p)
    } else {
        let p = proxied.await;
        let d = direct.await;
        (d, p)
    }
}

/// Send warmups, then time `REQUESTS_PER_ARM` sequential requests end to end
/// (request written, response body fully read).
async fn measure(client: &Client, url: &str, body: &serde_json::Value) -> Vec<Duration> {
    for _ in 0..WARMUP_PER_ARM {
        send_once(client, url, body).await;
    }
    let mut samples = Vec::with_capacity(REQUESTS_PER_ARM);
    for _ in 0..REQUESTS_PER_ARM {
        samples.push(send_once(client, url, body).await);
    }
    samples
}

async fn send_once(client: &Client, url: &str, body: &serde_json::Value) -> Duration {
    let started = Instant::now();
    let resp = client.post(url).json(body).send().await.expect("request failed");
    let status = resp.status();
    let bytes = resp.bytes().await.expect("response body failed");
    let elapsed = started.elapsed();

    assert_eq!(status, StatusCode::OK, "{url} returned {status}");
    assert!(!bytes.is_empty(), "{url} returned an empty body");
    elapsed
}

/// Nearest-rank percentile in microseconds.
fn percentile_us(samples: &mut [Duration], p: f64) -> f64 {
    samples.sort_unstable();
    let idx = ((p * samples.len() as f64).ceil() as usize).clamp(1, samples.len()) - 1;
    samples[idx].as_secs_f64() * 1e6
}

/// `median [min..max]` in microseconds.
fn fmt_range(values: &[f64]) -> String {
    let (median, min, max) = median_range(values);
    format!("{median:.1}[{min:.1}..{max:.1}]")
}

/// `(median, min, max)` in microseconds.
fn median_range(values: &[f64]) -> (f64, f64, f64) {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let median = if sorted.len() % 2 == 0 {
        (sorted[sorted.len() / 2 - 1] + sorted[sorted.len() / 2]) / 2.0
    } else {
        sorted[sorted.len() / 2]
    };
    (median, sorted[0], sorted[sorted.len() - 1])
}
