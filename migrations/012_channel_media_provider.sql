-- Media Ingest provider for this channel's media; null follows the global `media_provider`
-- setting. Media prompts no longer choose a provider: `prompts.provider` only matters for text.
alter table channels add column media_provider text;
