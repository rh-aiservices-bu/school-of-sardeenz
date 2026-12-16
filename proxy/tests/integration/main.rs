// Integration tests for the Sardeenz routing proxy.
//
// These tests spin up real HTTP servers (mock runner + mock control plane)
// and a full proxy instance, then exercise end-to-end flows without any
// Redis dependency — the routing map is injected directly into
// `RoutingMapCache`.

mod common;

mod bench_forwarding_overhead;
mod test_active_model;
mod test_body_limit;
mod test_buffered_body_budget;
mod test_circuit_breaker;
mod test_control_plane_tls;
mod test_failure_scenarios;
mod test_forwarding_limits;
mod test_graceful_shutdown;
mod test_health;
mod test_inference_auth;
mod test_model_states;
mod test_models_endpoint;
mod test_oip_surface;
mod test_parked_state_transitions;
mod test_parked_stream_callback;
mod test_parking_leak;
mod test_parking_limits;
mod test_parking_timeout;
mod test_protocol_family_admission;
mod test_request_id;
mod test_schema_tolerance;
mod test_sleeping_model;
mod test_streaming;
mod test_thundering_herd;
mod test_two_replicas;
mod test_unknown_model;
mod test_wake_failure;
mod test_wake_leader_retry;
mod test_wake_response;
mod test_weighted_round_robin;

#[cfg(feature = "redis-integration")]
mod test_redis;
