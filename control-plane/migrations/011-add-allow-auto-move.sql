-- Per-model consent to automatic rebalancing (M29, #418, ADR-045 Decision 8).
-- When true, the rebalancer may relocate one of this model's ACTIVE instances to another GPU with
-- the existing make-before-break move transaction to relieve memory pressure on a shared device.
-- Independent of `pinned`: pinning forbids eviction, a move keeps the model serving.
-- Default true: existing rows read true (ADD COLUMN ... DEFAULT backfills them). The column only
-- records the operator's consent; it changes nothing until the rebalancer reads it (#421), and a
-- manual move through the move route is unaffected.
ALTER TABLE models ADD COLUMN IF NOT EXISTS allow_auto_move boolean DEFAULT true;
