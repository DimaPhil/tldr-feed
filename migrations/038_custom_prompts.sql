-- Prompts typed for one analysis by hand, by content type; the others come from the settings.
alter table posts
  add column custom_prompts jsonb check (jsonb_typeof(custom_prompts) = 'object');
