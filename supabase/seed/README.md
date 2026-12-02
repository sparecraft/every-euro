# Seeds

`prod-bootstrap.sql.example` (M1b): the one-off production bootstrap Alice runs with psql
after creating the two logins (SETUP.md "Core setup", setup.ts bootstrap). It takes the two user ids as psql
variables, so it holds no ids, and a re-run changes nothing; `engine/tests/bootstrap.test.ts`
runs it in PGlite. `synthetic.sql` (synthetic data only) is still to come; the tests seed
their own world in `engine/tests/seed.ts`.
