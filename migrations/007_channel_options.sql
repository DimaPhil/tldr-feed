-- Source-specific per-channel settings (X: include reposts). Loose JSON on purpose: code reads
-- it through each source's typed toggles, ignoring unknown keys and defaulting missing ones.
alter table channels add column options jsonb not null default '{}';
