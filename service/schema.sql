-- The tables GET /v1/results reads. The trial has no way to save results, so its tests fill them.
create table repositories (
  id bigint generated always as identity primary key,
  github_id bigint not null unique,
  name text not null
);

create table runs (
  id bigint generated always as identity primary key,
  repository_id bigint not null references repositories,
  run_id uuid not null,
  tree text not null,
  commit text not null,
  branch text,
  suite text not null,
  os text not null,
  arch text not null,
  language text not null,
  rerun boolean not null,
  completion text not null check (completion in ('complete', 'incomplete', 'interrupted')),
  recorded_at timestamptz not null default now(),
  branch_deleted_at timestamptz,
  unique (repository_id, run_id)
);
create index runs_same_code on runs (repository_id, tree, suite, os, arch, language);

create table tests (
  id bigint generated always as identity primary key,
  repository_id bigint not null references repositories,
  suite text not null,
  name text not null,
  unique (repository_id, suite, name)
);

create table results (
  run_id bigint not null references runs on delete cascade,
  test_id bigint not null references tests,
  outcome text not null check (outcome in ('passed', 'failed')),
  title text,
  milliseconds integer not null,
  primary key (run_id, test_id)
);
