@AGENTS.md

Claude Code specifics: the project skills live in `.claude/skills/` (instance setup, a new CSV
bank adapter, and the four budget-analysis skills); `.claude/settings.json` allowlists the
read-only database server, asks before every call to the write server (docs/db-guide.md §8) and
denies reading the secret files AGENTS.md lists.
