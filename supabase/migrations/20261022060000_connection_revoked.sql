-- A disconnected bank connection (docs/bank-sync.md §9 "As built (M3c)"; data-model.md §2
-- connection_status). M3c. disconnect_connection() and eb-disconnect (next migrations) set a
-- connection 'revoked': its bank session is closed and forgotten, its bank accounts, mappings
-- and history stay, and "Reconnect" runs the connect flow again as a re-consent.
--
-- On its own in this file: a value added to an enum cannot be used in the transaction that adds
-- it, and each migration file runs in one.
alter type public.connection_status add value if not exists 'revoked';
