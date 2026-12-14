-- Bootstrap schemas for self-hosted Postgres (GoTrue + Open Papers)
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS openpapers;

CREATE TABLE IF NOT EXISTS openpapers.research_sessions (
  session_id text NOT NULL CHECK (char_length(session_id) BETWEEN 4 AND 120 AND session_id ~ '^[a-zA-Z0-9_-]+$'),
  user_id uuid NOT NULL,
  topic_id text NOT NULL CHECK (topic_id ~ '^[a-z0-9-]{4,80}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
  paper_count integer NOT NULL DEFAULT 0 CHECK (paper_count >= 0),
  theme_count integer NOT NULL DEFAULT 0 CHECK (theme_count >= 0),
  answers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(answers) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, session_id)
);

CREATE INDEX IF NOT EXISTS research_sessions_user_updated_idx
  ON openpapers.research_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS openpapers.user_daily_usage (
  user_id uuid NOT NULL,
  usage_date date NOT NULL,
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, usage_date)
);
