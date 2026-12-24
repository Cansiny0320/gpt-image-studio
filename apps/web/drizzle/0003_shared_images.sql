CREATE TABLE image_objects (
  object_key TEXT PRIMARY KEY NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT
);
CREATE INDEX image_objects_lookup ON image_objects (bytes, sha256);

INSERT INTO image_objects (object_key, bytes)
SELECT DISTINCT object_key, bytes FROM images;

CREATE TABLE image_references (
  request_id TEXT NOT NULL REFERENCES requests(id),
  position INTEGER NOT NULL,
  object_key TEXT NOT NULL REFERENCES image_objects(object_key),
  mime TEXT NOT NULL,
  PRIMARY KEY (request_id, position)
);
