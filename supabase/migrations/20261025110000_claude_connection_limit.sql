-- The Claude login roles allow 6 connections (docs/data-model.md §2 roles and §3 "As built (M5)";
-- docs/db-guide.md §8.5; SETUP.md "Add-on 3"). 2026-10-25, found while setting up
-- claude_m1: each of the two MCP servers (every-euro, every-euro-write) is a crystaldba
-- postgres-mcp 0.3.0 process whose psycopg pool is hard-coded at min_size 1, max_size 5, and two
-- connections were seen at start. With connection limit 2 the restricted server took both and the
-- write server failed with "too many connections for role". 6 leaves room for both pools as they
-- start, and still caps a runaway session well below the pooler's limits. Nothing else changes:
-- the grants, RLS and the statement and idle timeouts of claude_reader stay as they are.

alter role claude_m1 connection limit 6;
alter role claude_m2 connection limit 6;
