// Common test infrastructure: mock servers, proxy builder, routing helpers.

use std::time::Duration;

/// Poll a synchronous predicate until it is true or `timeout` elapses.
pub async fn poll_until<F: Fn() -> bool>(f: F, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if f() {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub mod mock_control_plane;
pub mod mock_runner;
pub mod proxy_builder;
pub mod routing;

pub use mock_control_plane::MockControlPlaneBuilder;
pub use mock_runner::{MockRunner, RunnerState};
pub use proxy_builder::{spawn_drainable, ShutdownHandle, TestProxy};
pub use routing::{
    insert_active_model, insert_active_model_multi, insert_active_model_with_metadata,
    insert_active_oip_model, insert_model, insert_sleeping_model, insert_sleeping_oip_model,
};
