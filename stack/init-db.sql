-- Runs once, on an empty database. Mirrors production's split: one role owns
-- the tables and runs migrations, another runs the API under row-level security.
-- The passwords are fixed because the database is never published to the host.
CREATE ROLE stack_owner LOGIN PASSWORD 'stack' BYPASSRLS;
CREATE ROLE stack_app LOGIN PASSWORD 'stack';
CREATE DATABASE legacy_made OWNER stack_owner;

\connect legacy_made
ALTER DEFAULT PRIVILEGES FOR ROLE stack_owner
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stack_app;
ALTER DEFAULT PRIVILEGES FOR ROLE stack_owner
  GRANT USAGE, SELECT ON SEQUENCES TO stack_app;
