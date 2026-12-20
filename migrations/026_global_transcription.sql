-- A channel's transcription now overrides the global `transcription` setting; null follows it.
-- `auto` was the column default, so a stored `auto` becomes null: the channel follows the setting
-- (itself `auto` until changed in Admin). An explicit `codex` stays an override.
alter table channels alter column transcription drop default, alter column transcription drop not null;
update channels set transcription = null where transcription = 'auto';
