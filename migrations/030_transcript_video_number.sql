-- Multiple videos in one Telegram album each have their own clock.
alter table post_transcript_segments add column video_number integer check (video_number > 0);
