-- DockerHub custom color labels, deployment topology, and software/other image hiding (v1.3.126)

ALTER TABLE dockerhub_images
  ADD COLUMN IF NOT EXISTS topology text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS is_other boolean;

CREATE INDEX IF NOT EXISTS idx_dockerhub_images_is_other ON dockerhub_images(is_other);
