create table sections (
  id serial primary key,
  name text not null unique,
  position integer not null default 0,
  created_at timestamptz not null default now()
);

alter table channels add column section_id integer references sections (id) on delete set null;
create index channels_section_id_idx on channels (section_id);
