-- Schema change made by the v2 build: the project-and-id index used by recent-observation reads.
-- Applied on top of seed-v1.sql when building a version-2 or version-3 database.
CREATE INDEX IF NOT EXISTS observations_project_id_idx ON observations(project_id, id);
