-- Schema change made by the v3 build: model and dimension tags for stored vectors.
-- Applied on top of step-v2.sql when building a version-3 database. Vector 6 was written by the v3 build, so it is tagged.
ALTER TABLE observations ADD COLUMN embedding_model TEXT;
ALTER TABLE observations ADD COLUMN embedding_dim INTEGER;
UPDATE observations SET embedding_model = 'fixture-model', embedding_dim = 2 WHERE id = 6;
