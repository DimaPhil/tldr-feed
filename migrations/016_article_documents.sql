create function valid_video_ms(value jsonb) returns boolean
language sql immutable parallel safe as $$
  select case when jsonb_typeof(value) = 'number' then
    value::numeric between 0 and 2000000000 and trunc(value::numeric) = value::numeric
    else false end
$$;

create function valid_string_array(items jsonb) returns boolean
language sql immutable parallel safe as $$
  select case when jsonb_typeof(items) = 'array' then not exists (
    select from jsonb_array_elements(items) where jsonb_typeof(value) <> 'string'
  ) else false end
$$;

create function valid_article(doc jsonb) returns boolean
language plpgsql immutable parallel safe as $$
declare
  item jsonb;
  figure jsonb;
begin
  if (jsonb_typeof(doc) = 'object'
    and jsonb_typeof(doc->'title') = 'string'
    and doc->>'title' collate "C" ~ U&'[^\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
    and jsonb_typeof(doc->'dek') = 'string'
    and jsonb_typeof(doc->'audience') = 'string'
    and jsonb_typeof(doc->'language') = 'string'
    and valid_string_array(doc->'categories')
    and jsonb_typeof(doc->'takeaways') = 'array'
    and jsonb_typeof(doc->'sections') = 'array' and doc->'sections' <> '[]'
  ) is not true then return false; end if;
  if doc - array['title','dek','audience','language','categories','takeaways','sections'] <> '{}'
    then return false; end if;

  for item in select value from jsonb_array_elements(doc->'takeaways') loop
    if (jsonb_typeof(item) = 'object'
      and jsonb_typeof(item->'label') = 'string' and jsonb_typeof(item->'text') = 'string'
      and valid_video_ms(item->'atMs')
    ) is not true then return false; end if;
    if item - array['label','text','atMs'] <> '{}' then return false; end if;
  end loop;

  for item in select value from jsonb_array_elements(doc->'sections') loop
    if (jsonb_typeof(item) = 'object' and jsonb_typeof(item->'heading') = 'string'
      and valid_video_ms(item->'atMs') and valid_string_array(item->'paragraphs')
    ) is not true then return false; end if;
    if item - array['heading','atMs','paragraphs','figure'] <> '{}' then return false; end if;
    if item ? 'figure' then
      figure := item->'figure';
      if (jsonb_typeof(figure) = 'object' and jsonb_typeof(figure->'frameId') = 'string'
        and figure->>'frameId' ~ '^[0-9a-f]{64}$' and valid_video_ms(figure->'atMs')
        and jsonb_typeof(figure->'caption') = 'string' and jsonb_typeof(figure->'alt') = 'string'
      ) is not true then return false; end if;
      if figure - array['frameId','atMs','caption','alt'] <> '{}' then return false; end if;
    end if;
  end loop;
  return true;
end
$$;

create function valid_transcript_segments(items jsonb) returns boolean
language plpgsql immutable parallel safe as $$
declare
  item jsonb;
begin
  if jsonb_typeof(items) is distinct from 'array' then return false; end if;
  for item in select value from jsonb_array_elements(items) loop
    if (jsonb_typeof(item) = 'object' and valid_video_ms(item->'startMs')
      and valid_video_ms(item->'endMs') and item->'endMs' >= item->'startMs'
      and jsonb_typeof(item->'text') = 'string'
      and (not (item ? 'speaker') or jsonb_typeof(item->'speaker') = 'string')
    ) is not true then return false; end if;
    if item - array['startMs','endMs','text','speaker'] <> '{}' then return false; end if;
  end loop;
  return true;
end
$$;

alter table posts add constraint posts_article_shape check (article is null or valid_article(article));
alter table post_transcripts
  add constraint post_transcripts_segments_shape check (valid_transcript_segments(segments)),
  add constraint post_transcripts_duration check (duration_ms between 0 and 2000000000);
alter table post_frames add constraint post_frames_dimensions
  check (at_ms between 0 and 2000000000 and width > 0 and height > 0);
