-- How Media Ingest transcribes this channel's speech for agent providers (Codex, Claude Code):
-- `auto` sends nothing (its default: original YouTube captions, else local Parakeet); `codex`
-- asks for its audio model.
create type channel_transcription as enum ('auto', 'codex');
alter table channels add column transcription channel_transcription not null default 'auto';
