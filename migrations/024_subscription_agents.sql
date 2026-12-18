-- Text prompts run on subscription agents (Codex, Claude Code) through Media Ingest instead of
-- API keys. Anthropic and OpenAI prompts move to the same vendor's agent with their model; any
-- other provider moves to Claude Code's `sonnet`. The saved LLM API keys are deleted.
update prompts set
  model = case when provider in ('anthropic', 'openai') then model else 'sonnet' end,
  provider = case when provider = 'openai' then 'codex' else 'claude-code' end
where content_type = 'text' and provider not in ('codex', 'claude-code');

delete from settings
where key in ('openai_api_key', 'openai_base_url', 'anthropic_api_key', 'gemini_api_key', 'openrouter_api_key');
