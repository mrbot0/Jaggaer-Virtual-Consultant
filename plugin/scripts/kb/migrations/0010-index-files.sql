-- 10/12/2026 (ciclo 1): data del file vista dall'ultimo reindex, separata da items.updated_at (data dell'ultima modifica del
-- contenuto). Prima il reindex incrementale confrontava la data del file con updated_at e, a contenuto invariato, allineava
-- updated_at alla data del file: dopo una copia del workspace ogni item sembrava modificato oggi (collect, status).
CREATE TABLE IF NOT EXISTS index_files (path TEXT PRIMARY KEY, code TEXT NOT NULL, mtime TEXT NOT NULL);
