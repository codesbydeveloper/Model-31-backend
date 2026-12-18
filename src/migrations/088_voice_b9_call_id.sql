-- Carrier call IDs can be longer than 64 characters.

ALTER TABLE voice_calls
  MODIFY COLUMN id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL;
