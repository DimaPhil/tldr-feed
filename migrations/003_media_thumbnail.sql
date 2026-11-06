alter table post_media add column thumbnail_url text;

update post_media
set thumbnail_url = 'https://i.ytimg.com/vi/' || substring(source_uri from '[?&]v=([\w-]+)') || '/mqdefault.jpg'
where source_kind = 'youtube' and source_uri ~ '[?&]v=[\w-]+';
