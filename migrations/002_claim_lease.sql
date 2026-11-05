-- Running analyses hold a lease renewed by a heartbeat; expired leases are requeued.
alter table posts add column claimed_at timestamptz;
