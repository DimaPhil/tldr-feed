-- Null inherits the global setting. Off explicitly disables fallback for this channel.
create type channel_writer_fallback as enum ('off', 'codex', 'claude-code');
create type channel_transcription_fallback as enum ('off', 'auto');
alter table channels
  add column writer_fallback channel_writer_fallback,
  add column transcription_fallback channel_transcription_fallback;
